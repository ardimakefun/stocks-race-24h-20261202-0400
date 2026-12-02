// Deterministic multi-asset xStocks trend bot for agent-fun/bars-replay/v1.

import { runBars, type Bar, type BarsState, type Batch, type BuyInput, type OrderInput, type SellInput } from './vendor/makefun-bars.ts';

interface EmaPair {
  fast: number | null;
  slow: number | null;
  alphaFast: number;
  alphaSlow: number;
}

interface SymbolTracker {
  symbol: string;
  pairs: EmaPair[];
  closes: number[];
  highs: number[];
  lows: number[];
  slowMidHistory: number[];
  bullVotes: number;
  bearVotes: number;
  efficiencyRatio: number;
  sigmaBps: number;
  range120Bps: number;
  lastClose: number;
  entryPrice: number;
  peakPrice: number;
  entrySeq: number;
  cooldownUntil: number;
  waitReset: boolean;
  buyRem: number;
  sellRem: number;
}

const EMA_PAIRS: readonly [number, number][] = [
  [30, 60],
  [60, 180],
  [90, 300],
];

const BASE_ENTER_BPS = 5.0;
const VOL_K_ENTER = 1.0;
const BASE_EXIT_BPS = 8.0;
const VOL_WINDOW = 60;
const MIN_VOL_BPS = 1.5;
const ER_WINDOW = 60;
const ER_HARD_MIN = 0.27;
const ER_SOFT_MIN = 0.33;
const ER_PENALTY_BPS = 30.0;
const RANGE_WINDOW = 120;
const MIN_RANGE_BPS = 80.0;
const SLOW_SLOPE_LAG = 15;

const WARMUP_MIN_BARS = 45;
const MIN_HOLD_BARS = 30;
const COOLDOWN_BARS = 10;
const TRANCHES = 6;

const FLOOR_ARM_BPS = 180.0;
const FLOOR_EXIT_BPS = 80.0;
const TRAIL_ARM_BPS = 240.0;
const TRAIL_DROP_BPS = 100.0;
const EMERGENCY_STOP_BPS = 170.0;
const EMERGENCY_COOLDOWN_BARS = 20;

const MAX_SLIPPAGE_BPS = 200;
const EMERGENCY_SLIPPAGE_BPS = 500;
const PROBE_SLIPPAGE_BPS = 100;
const MAX_SINGLE_IMPACT_BPS = 25n;

const MIN_REQUIRED_TRADES = 20;
const PROBE_START_MS = 23 * 3600 * 1000 + 15 * 60 * 1000;
const STOP_NEW_ENTRY_MS = 23 * 3600 * 1000 + 48 * 60 * 1000;

function createTracker(symbol: string): SymbolTracker {
  return {
    symbol,
    pairs: EMA_PAIRS.map(([fastSpan, slowSpan]) => ({
      fast: null,
      slow: null,
      alphaFast: 2.0 / (fastSpan + 1.0),
      alphaSlow: 2.0 / (slowSpan + 1.0),
    })),
    closes: [],
    highs: [],
    lows: [],
    slowMidHistory: [],
    bullVotes: 0,
    bearVotes: 0,
    efficiencyRatio: 0.0,
    sigmaBps: 5.0,
    range120Bps: 0.0,
    lastClose: 0.0,
    entryPrice: 0.0,
    peakPrice: 0.0,
    entrySeq: -1,
    cooldownUntil: -1,
    waitReset: false,
    buyRem: 0,
    sellRem: 0,
  };
}

function computeVolatilityBps(closes: readonly number[]): number {
  const n = closes.length;
  if (n < 20) return 5.0;
  const start = n > VOL_WINDOW ? n - VOL_WINDOW : 0;
  const count = n - start - 1;
  if (count <= 0) return 5.0;

  let sum = 0.0;
  const rets: number[] = [];
  for (let i = start + 1; i < n; i++) {
    const r = (closes[i]! / closes[i - 1]! - 1.0) * 10000.0;
    rets.push(r);
    sum += r;
  }
  const mean = sum / count;
  let sq = 0.0;
  for (const r of rets) {
    const d = r - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / count);
}

function computeEfficiencyRatio(closes: readonly number[]): number {
  const n = closes.length;
  if (n < ER_WINDOW + 1) return 0.0;
  const start = n - (ER_WINDOW + 1);
  let path = 0.0;
  for (let i = start + 1; i < n; i++) {
    const diff = closes[i]! - closes[i - 1]!;
    path += diff < 0.0 ? -diff : diff;
  }
  if (path <= 0.0) return 0.0;
  const net = closes[n - 1]! - closes[start]!;
  return (net < 0.0 ? -net : net) / path;
}

function computeRangeBps(highs: readonly number[], lows: readonly number[]): number {
  const n = highs.length;
  if (n === 0) return 0.0;
  const start = n > RANGE_WINDOW ? n - RANGE_WINDOW : 0;
  let hi = highs[start]!;
  let lo = lows[start]!;
  for (let i = start + 1; i < n; i++) {
    if (highs[i]! > hi) hi = highs[i]!;
    if (lows[i]! < lo) lo = lows[i]!;
  }
  return lo > 0.0 ? (hi / lo - 1.0) * 10000.0 : 0.0;
}

class MultiStockTrendBot {
  readonly trackers = new Map<string, SymbolTracker>();
  scoredStartMs: number | null = null;
  filledTrades = 0;
  probeSymbol: string | null = null;

  constructor(state: BarsState) {
    for (const s of state.hello.symbols) {
      this.trackers.set(s.symbol, createTracker(s.symbol));
    }
  }

  private updateSymbol(bar: Bar): void {
    const t = this.trackers.get(bar.symbol);
    if (t === undefined) return;

    const c = Number(bar.c);
    t.lastClose = c;
    t.closes.push(c);
    t.highs.push(Number(bar.h));
    t.lows.push(Number(bar.l));
    if (t.closes.length > RANGE_WINDOW + 10) {
      const drop = t.closes.length - (RANGE_WINDOW + 10);
      t.closes.splice(0, drop);
      t.highs.splice(0, drop);
      t.lows.splice(0, drop);
    }

    t.sigmaBps = computeVolatilityBps(t.closes);
    t.efficiencyRatio = computeEfficiencyRatio(t.closes);
    t.range120Bps = computeRangeBps(t.highs, t.lows);

    const erGap = t.efficiencyRatio < ER_SOFT_MIN ? ER_SOFT_MIN - t.efficiencyRatio : 0.0;
    const enterBand = BASE_ENTER_BPS + VOL_K_ENTER * t.sigmaBps + ER_PENALTY_BPS * (erGap / ER_SOFT_MIN);

    let bull = 0;
    let bear = 0;
    for (const pair of t.pairs) {
      pair.fast = pair.fast === null ? c : pair.fast + pair.alphaFast * (c - pair.fast);
      pair.slow = pair.slow === null ? c : pair.slow + pair.alphaSlow * (c - pair.slow);
      const diffBps = (pair.fast / pair.slow - 1.0) * 10000.0;
      if (diffBps >= enterBand) bull++;
      if (diffBps <= -BASE_EXIT_BPS) bear++;
    }
    t.bullVotes = bull;
    t.bearVotes = bear;

    const midSlow = t.pairs[1]!.slow!;
    t.slowMidHistory.push(midSlow);
    if (t.slowMidHistory.length > SLOW_SLOPE_LAG + 5) {
      t.slowMidHistory.shift();
    }
    if (t.waitReset && bull < 2) {
      t.waitReset = false;
    }
  }

  private buyOrder(symbol: string, notional: bigint, maxSlippageBps = MAX_SLIPPAGE_BPS): BuyInput {
    return {
      side: 'buy',
      symbol,
      notional_quote_units: notional,
      max_slippage_bps: maxSlippageBps,
    };
  }

  private sellOrder(symbol: string, qty: bigint, maxSlippageBps = MAX_SLIPPAGE_BPS): SellInput {
    return {
      side: 'sell',
      symbol,
      qty,
      max_slippage_bps: maxSlippageBps,
    };
  }

  private capByImpact(state: BarsState, symbol: string, desired: bigint): bigint {
    const impact = state.impactBps(symbol, desired);
    if (impact === null || impact <= MAX_SINGLE_IMPACT_BPS) return desired;
    const depth = state.depthAt(symbol);
    if (depth === null || depth.length === 0) return desired;
    // Conservative cap: keep trade impact under MAX_SINGLE_IMPACT_BPS on shallowest hop.
    const minDepth = depth.reduce((a, b) => (a < b ? a : b));
    const capped = (minDepth * MAX_SINGLE_IMPACT_BPS) / 10_000n;
    return capped < desired ? capped : desired;
  }

  private nextBuySlice(state: BarsState, symbol: string, cashLeft: bigint, tranchesLeft: number, minNotional: bigint): bigint {
    const room = state.weightRoom(symbol);
    const cap = cashLeft < room ? cashLeft : room;
    if (cap < minNotional) return 0n;
    const raw = tranchesLeft <= 1 ? cap : cap / BigInt(tranchesLeft);
    const bounded = this.capByImpact(state, symbol, raw);
    if (bounded >= minNotional) return bounded;
    const fallback = this.capByImpact(state, symbol, cap);
    return fallback >= minNotional ? fallback : 0n;
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) {
      if (f.status === 'filled') this.filledTrades++;
    }

    const present = new Set<string>();
    for (const bar of batch.bars) {
      this.updateSymbol(bar);
      present.add(bar.symbol);
    }

    if (state.warmingUp) return [];
    if (this.scoredStartMs === null) this.scoredStartMs = batch.t;

    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const maxOrders = caps.max_orders_per_bar;
    const orders: OrderInput[] = [];
    const soldThisBar = new Set<string>();
    let cashLeft = state.cash;
    let openPositions = state.positions.size;

    // 1. Close any late-session guardrail probe held from previous bar.
    if (this.probeSymbol !== null) {
      const sym = this.probeSymbol;
      this.probeSymbol = null;
      const heldProbe = state.positions.get(sym);
      if (heldProbe !== undefined && present.has(sym) && orders.length < maxOrders) {
        orders.push(this.sellOrder(sym, heldProbe.qty, PROBE_SLIPPAGE_BPS));
        soldThisBar.add(sym);
      }
    }

    // 2. Manage exits for held positions present in this batch.
    for (const { symbol } of state.hello.symbols) {
      const held = state.positions.get(symbol);
      const t = this.trackers.get(symbol);
      if (held === undefined) {
        if (t !== undefined) {
          t.sellRem = 0;
          if (t.buyRem === 0) t.entrySeq = -1;
        }
        continue;
      }
      if (t === undefined || !present.has(symbol) || soldThisBar.has(symbol) || orders.length >= maxOrders) continue;

      if (t.lastClose > t.peakPrice) t.peakPrice = t.lastClose;
      const markVal = state.value(symbol, held.qty);
      const costPnlBps = held.cost > 0n ? ((Number(markVal) - Number(held.cost)) * 10000.0) / Number(held.cost) : 0.0;

      // Emergency stop-loss clears staging immediately.
      if (costPnlBps <= -EMERGENCY_STOP_BPS) {
        t.buyRem = 0;
        t.sellRem = 0;
        t.cooldownUntil = state.seq + EMERGENCY_COOLDOWN_BARS;
        t.waitReset = true;
        orders.push(this.sellOrder(symbol, held.qty, EMERGENCY_SLIPPAGE_BPS));
        soldThisBar.add(symbol);
        continue;
      }

      // Continue staged exit across consecutive bars.
      if (t.sellRem > 0) {
        const k = BigInt(t.sellRem);
        t.sellRem--;
        const sq = k === 1n ? held.qty : held.qty / k;
        const remQ = held.qty - sq;
        if (
          sq > 0n &&
          (sq === held.qty || (state.value(symbol, sq) >= minNotional && state.value(symbol, remQ) >= minNotional))
        ) {
          orders.push(this.sellOrder(symbol, sq));
        } else {
          t.sellRem = 0;
          orders.push(this.sellOrder(symbol, held.qty));
        }
        soldThisBar.add(symbol);
        continue;
      }

      const peakGainBps = t.entryPrice > 0.0 ? ((t.peakPrice - t.entryPrice) * 10000.0) / t.entryPrice : 0.0;
      const dropPeakBps = t.peakPrice > 0.0 ? ((t.peakPrice - t.lastClose) * 10000.0) / t.peakPrice : 0.0;
      const gainEntryBps = t.entryPrice > 0.0 ? ((t.lastClose - t.entryPrice) * 10000.0) / t.entryPrice : 0.0;
      const midFast = t.pairs[1]!.fast;
      const heldBars = t.entrySeq >= 0 ? state.seq - t.entrySeq : 0;

      const trendExit = heldBars >= MIN_HOLD_BARS && t.bearVotes >= 2 && midFast !== null && t.lastClose < midFast;
      const trailExit = peakGainBps >= TRAIL_ARM_BPS && dropPeakBps >= TRAIL_DROP_BPS;
      const floorExit = peakGainBps >= FLOOR_ARM_BPS && gainEntryBps <= FLOOR_EXIT_BPS;

      if (trendExit || trailExit || floorExit) {
        t.buyRem = 0;
        t.cooldownUntil = state.seq + COOLDOWN_BARS;
        const sq = TRANCHES > 1 ? held.qty / BigInt(TRANCHES) : held.qty;
        const remQ = held.qty - sq;
        if (
          TRANCHES > 1 &&
          sq > 0n &&
          state.value(symbol, sq) >= minNotional &&
          state.value(symbol, remQ) >= minNotional
        ) {
          t.sellRem = TRANCHES - 1;
          orders.push(this.sellOrder(symbol, sq));
        } else {
          orders.push(this.sellOrder(symbol, held.qty));
        }
        soldThisBar.add(symbol);
      }
    }

    // 3. Continue staged entries for held positions not sold on this bar.
    for (const { symbol } of state.hello.symbols) {
      if (orders.length >= maxOrders || cashLeft < minNotional) break;
      const held = state.positions.get(symbol);
      const t = this.trackers.get(symbol);
      if (t === undefined || held === undefined) {
        if (t !== undefined && held === undefined) t.buyRem = 0;
        continue;
      }
      if (t.buyRem <= 0 || !present.has(symbol) || soldThisBar.has(symbol)) continue;

      const k = t.buyRem;
      t.buyRem--;
      const amt = this.nextBuySlice(state, symbol, cashLeft, k, minNotional);
      if (amt >= minNotional) {
        orders.push(this.buyOrder(symbol, amt));
        cashLeft -= amt;
      } else {
        t.buyRem = 0;
      }
    }

    const elapsedMs = batch.t - this.scoredStartMs;

    // 4. Late-session guardrail: ensure at least 20 filled trades even in flat/bear regimes.
    if (
      this.filledTrades < MIN_REQUIRED_TRADES &&
      elapsedMs >= PROBE_START_MS &&
      elapsedMs < STOP_NEW_ENTRY_MS &&
      orders.length === 0
    ) {
      const probeNotional = minNotional * 2n > 2_000_000n ? minNotional * 2n : 2_000_000n;
      if (cashLeft >= probeNotional && openPositions < caps.max_open_positions) {
        for (const { symbol } of state.hello.symbols) {
          if (!present.has(symbol) || state.positions.has(symbol)) continue;
          if (state.weightRoom(symbol) >= probeNotional) {
            this.probeSymbol = symbol;
            orders.push(this.buyOrder(symbol, probeNotional, PROBE_SLIPPAGE_BPS));
            return orders;
          }
        }
      }
      // If cash is nearly exhausted in held positions, trim a minimal slice to fund probes.
      const trimTarget = minNotional * 3n;
      for (const { symbol } of state.hello.symbols) {
        const held = state.positions.get(symbol);
        if (held === undefined || !present.has(symbol)) continue;
        const posVal = state.value(symbol, held.qty);
        if (posVal > trimTarget * 2n) {
          const trimQty = (held.qty * trimTarget) / posVal;
          const remQty = held.qty - trimQty;
          if (
            trimQty > 0n &&
            state.value(symbol, trimQty) >= minNotional &&
            state.value(symbol, remQty) >= minNotional
          ) {
            orders.push(this.sellOrder(symbol, trimQty, PROBE_SLIPPAGE_BPS));
            return orders;
          }
        }
      }
    }

    if (state.seq < WARMUP_MIN_BARS || elapsedMs >= STOP_NEW_ENTRY_MS) {
      return orders;
    }
    if (cashLeft < minNotional || orders.length >= maxOrders || openPositions >= caps.max_open_positions) {
      return orders;
    }

    // 5. Evaluate new entries across unheld symbols, ranked by efficiency-weighted momentum.
    const candidates: { score: number; symbol: string }[] = [];
    for (const { symbol } of state.hello.symbols) {
      if (!present.has(symbol) || state.positions.has(symbol)) continue;
      const t = this.trackers.get(symbol);
      if (t === undefined || state.seq < t.cooldownUntil || t.waitReset) continue;

      const fast0 = t.pairs[0]!.fast;
      const slow0 = t.pairs[0]!.slow;
      if (fast0 === null || slow0 === null || t.lastClose <= fast0) continue;
      if (t.efficiencyRatio < ER_HARD_MIN) continue;
      const requiredVotes = t.efficiencyRatio >= ER_SOFT_MIN ? 2 : 3;
      if (t.bullVotes < requiredVotes) continue;
      if (t.range120Bps < MIN_RANGE_BPS || t.sigmaBps < MIN_VOL_BPS) continue;

      if (t.slowMidHistory.length >= SLOW_SLOPE_LAG + 1) {
        const nowSlope = t.slowMidHistory[t.slowMidHistory.length - 1]!;
        const prevSlope = t.slowMidHistory[t.slowMidHistory.length - 1 - SLOW_SLOPE_LAG]!;
        if (nowSlope <= prevSlope) continue;
      }

      const spreadBps = (fast0 / slow0 - 1.0) * 10000.0;
      candidates.push({ score: t.efficiencyRatio * spreadBps, symbol });
    }

    candidates.sort((a, b) => b.score - a.score);
    for (const { symbol } of candidates) {
      if (orders.length >= maxOrders || cashLeft < minNotional || openPositions >= caps.max_open_positions) break;
      const t = this.trackers.get(symbol)!;
      const firstAmt = this.nextBuySlice(state, symbol, cashLeft, TRANCHES, minNotional);
      if (firstAmt < minNotional) continue;

      t.entryPrice = t.lastClose;
      t.peakPrice = t.lastClose;
      t.entrySeq = state.seq;
      const room = state.weightRoom(symbol);
      const cap = cashLeft < room ? cashLeft : room;
      if (TRANCHES > 1 && firstAmt < cap) {
        t.buyRem = TRANCHES - 1;
      }
      orders.push(this.buyOrder(symbol, firstAmt));
      cashLeft -= firstAmt;
      openPositions++;
    }

    return orders;
  }
}

let bot: MultiStockTrendBot | null = null;

await runBars({
  onHello(state) {
    bot = new MultiStockTrendBot(state);
  },
  onBatch(state, batch) {
    return bot!.onBatch(state, batch);
  },
});
