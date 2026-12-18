// Solana hourly bars strategy: cross-sectional momentum with a breadth-based
// exposure dial, hard per-symbol caps, and position/portfolio stop rules.
// Deterministic and offline: no clock, no randomness, no network, no env reads.
// Speaks agent-fun/bars-replay/v1 directly (one JSON line in, one reply out).
// Orders decided on bar k fill at bar k+1 open (1-bar latency), fee 10bps +
// slippage 5bps, long only, max 25% weight per symbol. Final window is 72
// hourly bars with no warm-up assumed, so the bot must act from bar 0 and
// cannot wait for long lookbacks: every signal uses whatever history exists.

import { createInterface } from 'node:readline';

type Bar = { symbol: string; t: number; o: string; h: string; l: string; c: string };
type Pos = { symbol: string; qty: string; cost_quote_units: string };
type Hello = {
  symbols: { symbol: string; price_scale: number; qty_scale: number }[];
  capital: { quote_scale: number; quote_units: string };
  caps: { max_orders_per_bar: number; max_weight_bps: number };
  fees: { min_notional_quote_units: string };
  warmup_bars?: number;
};
type Batch = {
  seq: number;
  bars: Bar[];
  account: { cash_quote_units: string; equity_quote_units: string; positions: Pos[] };
};
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

// --- strategy parameters (round numbers, not fitted to the dev window) ---
const MAX_W = 0.24; // per-symbol target cap, under the 25% harness cap
const REBAL_EVERY = 12; // bars between rebalances: hourly rotation chases noise
const MIN_TRADE_FRAC = 0.02; // ignore target deltas below 2% of equity (fees)
const STOP_LOSS = -0.07; // exit a position down 7% from its cost basis
const TRAIL_STOP = -0.08; // exit after an 8% fall from the position's peak close
const PORT_DD_CUT = 0.08; // halve exposure after an 8% peak-to-trough equity fall
const SLIP_BPS = 300; // generous bound: hourly moves can exceed tight limits

let hello: Hello | null = null;
const closes = new Map<string, number[]>(); // raw close integers as floats; scale cancels in returns
const scales = new Map<string, { p: number; q: number }>();
const peakClose = new Map<string, number>(); // highest close seen while holding
let peakEquity = 0;
let defensiveUntil = -1;
let orderSeq = 0;
let tradesPlanned = 0;

function ret(hist: number[], lookback: number): number {
  if (hist.length < 2) return 0;
  const n = Math.min(lookback, hist.length - 1);
  const then = hist[hist.length - 1 - n]!;
  return then > 0 ? hist[hist.length - 1]! / then - 1 : 0;
}

function ema(hist: number[], span: number): number {
  if (hist.length === 0) return 0;
  const k = 2 / (span + 1);
  let e = hist[0]!;
  for (let i = 1; i < hist.length; i++) e += k * (hist[i]! - e);
  return e;
}

// Momentum/trend score from several horizons so no single lookback dominates.
// Volatility-normalised so a wild memecoin does not win on noise alone.
function score(hist: number[]): number {
  if (hist.length < 3) return 0;
  const mom = 0.45 * ret(hist, 6) + 0.35 * ret(hist, 12) + 0.2 * ret(hist, 24);
  const fast = ema(hist, 6);
  const slow = ema(hist, 18);
  const trend = slow > 0 ? fast / slow - 1 : 0;
  let vol = 0;
  const n = Math.min(24, hist.length - 1);
  for (let i = hist.length - n; i < hist.length; i++) {
    const r = hist[i]! / hist[i - 1]! - 1;
    vol += r * r;
  }
  vol = Math.sqrt(vol / Math.max(1, n));
  const raw = mom + 1.5 * trend;
  return raw / (0.01 + vol * 4);
}

function decide(batch: Batch): Order[] {
  const orders: Order[] = [];
  if (!hello) return orders;
  const warmup = hello.warmup_bars ?? 0;
  if (batch.seq < warmup) return orders;

  const equity = Number(BigInt(batch.account.equity_quote_units)) / 1e6;
  const cash = Number(BigInt(batch.account.cash_quote_units)) / 1e6;
  if (!(equity > 0)) return orders;
  peakEquity = Math.max(peakEquity, equity);
  const drawdown = peakEquity > 0 ? 1 - equity / peakEquity : 0;
  if (drawdown > PORT_DD_CUT) defensiveUntil = Math.max(defensiveUntil, batch.seq + 12);

  const symbols = hello.symbols.map((s) => s.symbol).filter((s) => (closes.get(s)?.length ?? 0) > 0);
  if (symbols.length === 0) return orders;

  // Current position values in USDC.
  const held = new Map<string, { qty: bigint; value: number; cost: number }>();
  for (const p of batch.account.positions) {
    const hist = closes.get(p.symbol);
    const sc = scales.get(p.symbol);
    if (!hist?.length || !sc) continue;
    const qty = BigInt(p.qty);
    const value =
      (Number(qty) * hist[hist.length - 1]! * 10 ** hello.capital.quote_scale) /
      10 ** (sc.q + sc.p) /
      1e6;
    held.set(p.symbol, { qty, value, cost: Number(BigInt(p.cost_quote_units)) / 1e6 });
  }

  // Stop rules run every bar, ahead of any rebalance.
  const stopped = new Set<string>();
  for (const [sym, pos] of held) {
    const hist = closes.get(sym)!;
    const last = hist[hist.length - 1]!;
    peakClose.set(sym, Math.max(peakClose.get(sym) ?? last, last));
    const pnl = pos.cost > 0 ? pos.value / pos.cost - 1 : 0;
    const fromPeak = last / (peakClose.get(sym) ?? last) - 1;
    // Dust positions (rounding leftovers) must not trigger stops every bar:
    // a rejected dust sell would otherwise block every later rebalance.
    const material = pos.qty > 0n && pos.value > Math.max(5, 0.002 * equity);
    if (material && (pnl <= STOP_LOSS || (pnl > 0.01 && fromPeak <= TRAIL_STOP))) {
      orders.push({
        side: 'sell',
        client_id: `o${++orderSeq}`,
        symbol: sym,
        qty: pos.qty.toString(),
        max_slippage_bps: SLIP_BPS,
      });
      stopped.add(sym);
      peakClose.delete(sym);
    }
  }
  if (orders.length > 0) {
    tradesPlanned += orders.length;
    return orders.slice(0, hello.caps.max_orders_per_bar);
  }

  const barInWindow = batch.seq - warmup;
  const isRebalance = barInWindow === 0 || barInWindow % REBAL_EVERY === 0;
  if (!isRebalance) return orders;

  // Target weights.
  const targets = new Map<string, number>();
  if (barInWindow === 0) {
    // No information yet: hold a half-weight equal basket so an opening rally
    // is not missed entirely, keeping half in cash until trend confirms.
    const w = Math.min(MAX_W, 0.5 / symbols.length);
    for (const s of symbols) targets.set(s, w);
  } else {
    // Keep the diversified basket (that is what buy-and-hold holds) and let
    // the market-wide trend set total exposure: near-full in an uptrend so a
    // rally is captured, mostly cash in a slide, which is where the margin
    // over buy-and-hold comes from. A mild relative-strength tilt only.
    const scored = symbols.map((s) => ({ s, sc: score(closes.get(s)!) }));
    const breadth = scored.filter((x) => x.sc > 0).length / symbols.length;
    const indexSignal =
      symbols.reduce(
        (acc, s) => acc + 0.6 * ret(closes.get(s)!, 12) + 0.4 * ret(closes.get(s)!, 24),
        0,
      ) / symbols.length;
    let exposure = 0.55 + 10 * indexSignal + 0.3 * (breadth - 0.5);
    exposure = Math.max(0.1, Math.min(1.0, exposure));
    if (batch.seq <= defensiveUntil) exposure *= 0.5;
    const raw = scored.map((x) => Math.max(0.5, Math.min(1.5, 1 + 0.5 * x.sc)));
    const rawSum = raw.reduce((a, b) => a + b, 0);
    scored.forEach((x, i) => {
      targets.set(x.s, Math.min(MAX_W, (exposure * raw[i]!) / rawSum));
    });
  }

  // Sells first (they cannot fund same-reply buys, but trimming early keeps
  // weight room for the next rebalance), then buys within available cash.
  const minNotional = Number(BigInt(hello.fees.min_notional_quote_units)) / 1e6;
  for (const sym of symbols) {
    const pos = held.get(sym);
    if (!pos || stopped.has(sym)) continue;
    const targetValue = (targets.get(sym) ?? 0) * equity;
    const excess = pos.value - targetValue;
    if (excess > Math.max(minNotional, MIN_TRADE_FRAC * equity)) {
      const frac = Math.min(1, excess / pos.value);
      // Sell the whole quantity when nearly all of it goes, leaving no dust.
      const qty = frac > 0.98 ? pos.qty : (pos.qty * BigInt(Math.round(frac * 1e6))) / 1000000n;
      if (qty > 0n) {
        orders.push({
          side: 'sell',
          client_id: `o${++orderSeq}`,
          symbol: sym,
          qty: qty.toString(),
          max_slippage_bps: SLIP_BPS,
        });
        if (frac > 0.98) peakClose.delete(sym);
      }
    }
  }
  let cashLeft = cash;
  const buys = symbols
    .map((sym) => ({
      sym,
      need: (targets.get(sym) ?? 0) * equity - (held.get(sym)?.value ?? 0),
    }))
    .filter((b) => b.need > Math.max(minNotional, MIN_TRADE_FRAC * equity))
    .sort((a, b) => b.need - a.need);
  for (const b of buys) {
    const spend = Math.min(b.need, cashLeft * 0.995);
    if (spend <= minNotional) continue;
    orders.push({
      side: 'buy',
      client_id: `o${++orderSeq}`,
      symbol: b.sym,
      notional_quote_units: String(Math.floor(spend * 1e6)),
      max_slippage_bps: SLIP_BPS,
    });
    cashLeft -= spend;
  }

  tradesPlanned += orders.length;
  return orders.slice(0, hello.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.type === 'hello') {
    hello = msg as Hello;
    for (const s of hello.symbols) {
      scales.set(s.symbol, { p: s.price_scale, q: s.qty_scale });
      closes.set(s.symbol, []);
    }
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const b of batch.bars) {
      if (!closes.has(b.symbol)) closes.set(b.symbol, []);
      closes.get(b.symbol)!.push(Number(BigInt(b.c)));
    }
    const orders = decide(batch);
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  } else if (msg.type === 'done') {
    rl.close();
    process.stdin.destroy();
    break;
  }
}
