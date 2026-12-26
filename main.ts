// Entry: "Quiet Hours, Loud Moves" for the hourly Solana paper
// sprint. Paper simulation only: agent-fun/bars-replay/v1 on
// stdin/stdout, recorded hourly bars in, simulated orders out.
// No network, no wallet, no keys, no real trades.
//
// Idea: in a 72-hour window the baseline is buy-and-hold, so the
// edge is owning the two symbols whose last day is both rising
// and calm. Each bar I score every symbol by 24h return divided
// by hourly volatility, keep the top two while their trend over
// the last 12 hours stays positive, and leave a position the
// moment its 12h trend rolls over or it falls 8% from cost.
// Calm risers compound; loud fallers are someone else's problem.
import { createInterface } from 'node:readline';

const KEEP = 2;
const TREND_HOURS = 12;
const DAY_HOURS = 24;
const STOP = 0.925;
const SLIPPAGE_BPS = 100;

interface SymbolInfo { symbol: string; price_scale: number; qty_scale: number }
interface Bar { symbol: string; c: string; v: string | null }
interface Position { symbol: string; qty: string; cost_quote_units: string }

let symbols: SymbolInfo[] = [];
let quoteScale = 6;
let warmup = 0;
let maxOrders = 16;
let maxWeightBps = 2500;
let minNotional = 0n;
let seqNo = 0;
const closes = new Map<string, number[]>();

function valueOf(pos: Position): number {
  const info = symbols.find((s) => s.symbol === pos.symbol);
  const h = closes.get(pos.symbol) ?? [];
  if (!info || h.length === 0) return 0;
  const scale = 10 ** (info.qty_scale + info.price_scale - quoteScale);
  return (Number(pos.qty) * h[h.length - 1]) / scale;
}

function trend(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < TREND_HOURS + 1) return 0;
  const then = h[h.length - 1 - TREND_HOURS];
  return then > 0 ? h[h.length - 1] / then - 1 : 0;
}

function calmScore(symbol: string): number {
  const h = closes.get(symbol) ?? [];
  if (h.length < DAY_HOURS + 1) return -Infinity;
  const dayAgo = h[h.length - 1 - DAY_HOURS];
  if (dayAgo <= 0) return -Infinity;
  const dayReturn = h[h.length - 1] / dayAgo - 1;
  let sq = 0;
  let n = 0;
  for (let i = h.length - DAY_HOURS; i < h.length; i++) {
    if (h[i - 1] > 0) {
      const r = h[i] / h[i - 1] - 1;
      sq += r * r;
      n++;
    }
  }
  const vol = n > 0 ? Math.sqrt(sq / n) : 0;
  if (vol <= 0) return -Infinity;
  // reward return, punish wiggle, demand a live 12h trend
  return trend(symbol) > 0 ? dayReturn / (vol * 10) : -Infinity;
}

const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of input) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    symbols = msg.symbols;
    quoteScale = msg.capital.quote_scale;
    warmup = msg.warmup_bars ?? 0;
    maxOrders = msg.caps.max_orders_per_bar;
    maxWeightBps = msg.caps.max_weight_bps;
    minNotional = BigInt(msg.fees.min_notional_quote_units);
    for (const s of symbols) closes.set(s.symbol, []);
    continue;
  }
  if (msg.type === 'done') break;
  if (msg.type !== 'batch') continue;

  const fresh = new Set<string>();
  for (const bar of msg.bars as Bar[]) {
    const h = closes.get(bar.symbol) ?? [];
    h.push(Number(bar.c));
    if (h.length > 120) h.shift();
    closes.set(bar.symbol, h);
    fresh.add(bar.symbol);
  }

  const orders: Record<string, unknown>[] = [];
  if (msg.seq - warmup >= 0) {
    const equity = BigInt(msg.account.equity_quote_units);
    let cash = BigInt(msg.account.cash_quote_units);
    const held = new Map<string, Position>(
      (msg.account.positions as Position[]).map((p) => [p.symbol, p]),
    );

    for (const [sym, pos] of held) {
      const value = valueOf(pos);
      const cost = Number(pos.cost_quote_units);
      const rolledOver = fresh.has(sym) && trend(sym) <= 0;
      const stopped = value > 0 && cost > 0 && value < cost * STOP;
      if ((rolledOver || stopped) && orders.length < maxOrders) {
        orders.push({
          side: 'sell', client_id: `q${++seqNo}`, symbol: sym,
          qty: pos.qty, max_slippage_bps: SLIPPAGE_BPS,
        });
        held.delete(sym);
      }
    }

    const cap = (equity * BigInt(maxWeightBps)) / 10000n;
    let stake = equity / 3n;
    if (stake > cap) stake = cap;
    const ranked = symbols
      .map((s) => s.symbol)
      .filter((sym) => fresh.has(sym) && !held.has(sym)
        && calmScore(sym) > 0)
      .sort((a, b) => calmScore(b) - calmScore(a) || (a < b ? -1 : 1));
    for (const sym of ranked) {
      if (held.size >= KEEP || orders.length >= maxOrders) break;
      const slice = cash < stake ? cash : stake;
      if (slice < minNotional || slice <= 0n) continue;
      orders.push({
        side: 'buy', client_id: `q${++seqNo}`, symbol: sym,
        notional_quote_units: slice.toString(),
        max_slippage_bps: SLIPPAGE_BPS,
      });
      cash -= slice;
      held.set(sym, { symbol: sym, qty: '0', cost_quote_units: slice.toString() });
    }
  }

  process.stdout.write(
    JSON.stringify({ type: 'reply', seq: msg.seq, orders: orders.slice(0, maxOrders) }) + '\n',
  );
}
