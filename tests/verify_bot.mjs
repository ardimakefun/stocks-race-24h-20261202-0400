import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MAIN_TS = path.resolve(__dirname, '..', 'main.ts');

const UNIVERSE = [
  { symbol: 'NVDAX', mint: 'Xsc9qvGR1efVDFGLrVsmkzv3qi45LTBjeUKSPmx9qEh', price_scale: 7, qty_scale: 8 },
  { symbol: 'QQQX', mint: 'Xs8S1uUs1zvS2p7iwtsG3b6fkhpvmwz4GYU3gWAmWHZ', price_scale: 7, qty_scale: 8 },
  { symbol: 'SPYX', mint: 'XsoCS1TfEyfFhfvj8EtZ528L3CaKBDBRqRapnBbDF2W', price_scale: 7, qty_scale: 8 },
  { symbol: 'TSLAX', mint: 'XsDoVfqeBukxuZHWhdvWHBhgEHjGNst4MLodqsJHzoB', price_scale: 7, qty_scale: 8 },
];

function makeHello(warmupBars = 0) {
  return {
    type: 'hello',
    protocol: 'agent-fun/bars-replay/v1',
    seed: '42',
    symbols: UNIVERSE,
    capital: { quote: 'USDC', quote_scale: 6, quote_units: '1000000000' },
    bar_interval: '1m',
    first_close_ms: 1796097660000,
    caps: { max_open_positions: 10, max_orders_per_bar: 16, max_weight_bps: 5000, shorts: false, leverage: false },
    fees: { fee_bps: 10, slippage_bps: 5, min_notional_quote_units: '1000000' },
    latency_bars: 1,
    ...(warmupBars > 0 ? { warmup_bars: warmupBars } : {}),
  };
}

function valueOf(qty, price) {
  return (qty * price * 1_000_000n) / 10n ** 15n;
}

function runBotSync(messages) {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
  const res = spawnSync(process.execPath, [MAIN_TS], { input, encoding: 'utf8' });
  assert.equal(res.status, 0, `bot exited ${res.status}: ${res.stderr}`);
  return res.stdout.trim().split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

function makeBatchMessages(seriesBySymbol, { warmupBars = 0, gapBySymbol = new Map(), depth = '900000000000' } = {}) {
  const hello = makeHello(warmupBars);
  const len = seriesBySymbol.NVDAX.length;
  const msgs = [hello];
  for (let seq = 0; seq < len; seq++) {
    const t = hello.first_close_ms + seq * 60_000;
    const bars = [];
    for (const s of UNIVERSE) {
      const gaps = gapBySymbol.get(s.symbol);
      if (gaps && gaps.has(seq)) continue;
      const p = String(seriesBySymbol[s.symbol][seq]);
      bars.push({ symbol: s.symbol, t, o: p, h: p, l: p, c: p, v: null, o_depth: [depth], c_depth: [depth] });
    }
    msgs.push({
      type: 'batch',
      seq,
      t,
      bars,
      fills: [],
      account: { cash_quote_units: '1000000000', positions: [], equity_quote_units: '1000000000' },
    });
  }
  msgs.push({ type: 'done', seq: len, reason: 'end_of_data', account: msgs[msgs.length - 1].account });
  return msgs;
}

async function runLockstep(seriesBySymbol, { warmupBars = 0, gapBySymbol = new Map(), depthBySeq = null } = {}) {
  const hello = makeHello(warmupBars);
  const len = seriesBySymbol.NVDAX.length;
  const child = spawn(process.execPath, [MAIN_TS], { stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const iter = lines[Symbol.asyncIterator]();

  let cash = 1_000_000_000n;
  const pos = new Map();
  let pending = [];
  const history = [];
  let filledCount = 0;
  let rejectedCount = 0;

  child.stdin.write(JSON.stringify(hello) + '\n');
  for (let seq = 0; seq < len; seq++) {
    const t = hello.first_close_ms + seq * 60_000;
    const fills = [];
    const barMap = new Map();
    const dStr = depthBySeq ? String(depthBySeq(seq)) : '900000000000';
    const dBig = BigInt(dStr);
    const bars = [];

    for (const s of UNIVERSE) {
      const gaps = gapBySymbol.get(s.symbol);
      if (gaps && gaps.has(seq)) continue;
      const p = BigInt(seriesBySymbol[s.symbol][seq]);
      const bar = { symbol: s.symbol, t, o: String(p), h: String(p), l: String(p), c: String(p), v: null, o_depth: [dStr], c_depth: [dStr] };
      bars.push(bar);
      barMap.set(s.symbol, p);
    }

    for (const o of pending) {
      const p = barMap.get(o.symbol);
      if (p === undefined) {
        rejectedCount++;
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: o.side, status: 'rejected', reason: 'no_bar', decided_bar: seq - 1, fill_bar: t, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
        continue;
      }
      if (o.side === 'buy') {
        const amt = BigInt(o.notional_quote_units);
        const spend = (amt * 9990n) / 10000n;
        const fillPrice = (p * 10005n * (dBig + spend)) / (10000n * dBig);
        const fillQty = (spend * 10n ** 15n) / (fillPrice * 10n ** 6n);
        cash -= amt;
        const cur = pos.get(o.symbol) ?? { qty: 0n, cost: 0n };
        pos.set(o.symbol, { qty: cur.qty + fillQty, cost: cur.cost + amt });
        filledCount++;
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'buy', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: t, price: String(fillPrice), qty: String(fillQty), notional_quote_units: String(amt), fee_quote_units: String(amt - spend) });
      } else {
        const sellQty = BigInt(o.qty);
        const cur = pos.get(o.symbol);
        if (!cur || sellQty > cur.qty) {
          rejectedCount++;
          fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'sell', status: 'rejected', reason: 'insufficient_position', decided_bar: seq - 1, fill_bar: t, price: '0', qty: '0', notional_quote_units: '0', fee_quote_units: '0' });
          continue;
        }
        const openVal = valueOf(sellQty, p);
        const fillPrice = (p * 9995n * dBig) / (10000n * (dBig + openVal));
        const gross = valueOf(sellQty, fillPrice);
        const proceeds = (gross * 9990n) / 10000n;
        cash += proceeds;
        if (sellQty === cur.qty) pos.delete(o.symbol);
        else pos.set(o.symbol, { qty: cur.qty - sellQty, cost: (cur.cost * (cur.qty - sellQty)) / cur.qty });
        filledCount++;
        fills.push({ client_id: o.client_id, symbol: o.symbol, side: 'sell', status: 'filled', reason: null, decided_bar: seq - 1, fill_bar: t, price: String(fillPrice), qty: String(sellQty), notional_quote_units: String(proceeds), fee_quote_units: String(gross - proceeds) });
      }
    }

    let equity = cash;
    const positions = [];
    for (const s of UNIVERSE) {
      const cur = pos.get(s.symbol);
      const p = barMap.get(s.symbol);
      if (cur && p !== undefined) {
        equity += valueOf(cur.qty, p);
        positions.push({ symbol: s.symbol, qty: String(cur.qty), cost_quote_units: String(cur.cost) });
      }
    }

    const batch = {
      type: 'batch',
      seq,
      t,
      bars,
      fills,
      account: { cash_quote_units: String(cash), positions, equity_quote_units: String(equity) },
    };
    child.stdin.write(JSON.stringify(batch) + '\n');
    const next = await iter.next();
    assert.equal(next.done, false);
    const reply = JSON.parse(next.value);
    pending = reply.orders;
    history.push({ seq, cash, equity, orders: reply.orders });
  }

  child.stdin.write(JSON.stringify({ type: 'done', seq: len, reason: 'end_of_data', account: { cash_quote_units: String(cash), positions: [], equity_quote_units: String(cash) } }) + '\n');
  child.stdin.end();
  const code = await new Promise((resolve) => child.on('close', resolve));
  assert.equal(code, 0);
  return { history, filledCount, rejectedCount };
}

test('deterministic replay with warmup and per-symbol bar gaps', () => {
  const n = 200;
  const series = {
    NVDAX: Array.from({ length: n }, (_, i) => (i < 50 ? 1_550_000_000 : 1_550_000_000 + (i - 50) * 1_200_000)),
    QQQX: Array.from({ length: n }, () => 6_650_000_000),
    SPYX: Array.from({ length: n }, () => 7_400_000_000),
    TSLAX: Array.from({ length: n }, (_, i) => (i < 60 ? 4_150_000_000 : 4_150_000_000 + (i - 60) * 900_000)),
  };
  const gaps = new Map([['NVDAX', new Set([5, 80])], ['TSLAX', new Set([120])]]);
  const msgs = makeBatchMessages(series, { warmupBars: 15, gapBySymbol: gaps });
  const r1 = runBotSync(msgs);
  const r2 = runBotSync(msgs);
  assert.deepEqual(r1, r2);
  assert.equal(r1.length, n);
  for (let i = 0; i < 15; i++) assert.equal(r1[i].orders.length, 0);
  assert.equal(r1[80].orders.some((o) => o.symbol === 'NVDAX'), false);
  assert.equal(r1[120].orders.some((o) => o.symbol === 'TSLAX'), false);
});

test('staged entry respects 50% max weight and emergency stop-loss resets trend', async () => {
  const n = 220;
  const series = {
    NVDAX: Array.from({ length: n }, (_, i) => {
      if (i < 50) return 1_550_000_000;
      if (i <= 74) return 1_550_000_000 + (i - 50) * 1_200_000;
      return Math.round((1_550_000_000 + 24 * 1_200_000) * 0.94);
    }),
    QQQX: Array.from({ length: n }, () => 6_650_000_000),
    SPYX: Array.from({ length: n }, () => 7_400_000_000),
    TSLAX: Array.from({ length: n }, () => 4_150_000_000),
  };
  const { history, filledCount, rejectedCount } = await runLockstep(series);
  assert.equal(rejectedCount, 0);
  assert.ok(filledCount >= 2);
  const firstBuy = history.find((h) => h.orders.some((o) => o.side === 'buy' && o.symbol === 'NVDAX'));
  assert.ok(firstBuy, 'expected staged entry on NVDAX');
  // Single-asset max weight is 50%, staged across 6 bars (~83 USDC first slice).
  assert.ok(BigInt(firstBuy.orders[0].notional_quote_units) <= 100_000_000n);
  const stopSell = history.find((h) => h.seq > firstBuy.seq && h.orders.some((o) => o.side === 'sell' && o.max_slippage_bps === 500));
  assert.ok(stopSell, 'expected emergency stop-loss sell');
  assert.ok(stopSell.seq - firstBuy.seq < 30, 'emergency stop must trigger even during MIN_HOLD_BARS=30');
  const buysAfterStop = history.filter((h) => h.seq > stopSell.seq && h.orders.some((o) => o.side === 'buy'));
  assert.equal(buysAfterStop.length, 0);
});

test('trailing peak profit lock arms above +240 bps and exits on 100 bps pullback', async () => {
  const n = 220;
  const series = {
    NVDAX: Array.from({ length: n }, (_, i) => {
      if (i < 50) return 1_550_000_000;
      if (i <= 115) return 1_550_000_000 + (i - 50) * 1_500_000; // climbs +6.3%
      return Math.round((1_550_000_000 + 65 * 1_500_000) * 0.985); // pulls back 150 bps (> 100 bps trail)
    }),
    QQQX: Array.from({ length: n }, () => 6_650_000_000),
    SPYX: Array.from({ length: n }, () => 7_400_000_000),
    TSLAX: Array.from({ length: n }, () => 4_150_000_000),
  };
  const { history, rejectedCount } = await runLockstep(series);
  assert.equal(rejectedCount, 0);
  const firstBuy = history.find((h) => h.orders.some((o) => o.side === 'buy' && o.symbol === 'NVDAX'));
  assert.ok(firstBuy);
  const trailSell = history.find((h) => h.seq > firstBuy.seq && h.orders.some((o) => o.side === 'sell' && o.max_slippage_bps === 200));
  assert.ok(trailSell, 'expected trailing profit lock sell after peak pullback');
});

test('late-session guardrail guarantees >= 20 filled trades in a pure bear market', async () => {
  const n = 1440;
  const series = {
    NVDAX: Array.from({ length: n }, (_, i) => 1_600_000_000 - i * 80_000),
    QQQX: Array.from({ length: n }, (_, i) => 6_650_000_000 - i * 40_000),
    SPYX: Array.from({ length: n }, (_, i) => 7_400_000_000 - i * 20_000),
    TSLAX: Array.from({ length: n }, (_, i) => 4_200_000_000 - i * 60_000),
  };
  const { history, filledCount, rejectedCount } = await runLockstep(series);
  assert.equal(rejectedCount, 0);
  assert.ok(filledCount >= 20, `expected >= 20 filled trades for race guardrail, got ${filledCount}`);
  const finalPosCheck = history[history.length - 1];
  assert.ok(finalPosCheck.equity > 995_000_000n, 'guardrail probes must cost negligible fees');
});

test('shallow pool depth caps order notional under MAX_SINGLE_IMPACT_BPS', async () => {
  const n = 160;
  const series = {
    NVDAX: Array.from({ length: n }, (_, i) => (i < 45 ? 1_550_000_000 : 1_550_000_000 + (i - 45) * 1_600_000)),
    QQQX: Array.from({ length: n }, () => 6_650_000_000),
    SPYX: Array.from({ length: n }, () => 7_400_000_000),
    TSLAX: Array.from({ length: n }, () => 4_150_000_000),
  };
  // Shallow 10,000 USDC depth caps single-order impact at 25 bps -> <= 25 USDC per slice.
  const { history, rejectedCount } = await runLockstep(series, { depthBySeq: () => '10000000000' });
  assert.equal(rejectedCount, 0);
  const buys = history.flatMap((h) => h.orders.filter((o) => o.side === 'buy'));
  assert.ok(buys.length > 0);
  for (const b of buys) {
    assert.ok(BigInt(b.notional_quote_units) <= 25_000_000n, `buy ${b.notional_quote_units} exceeded impact cap`);
  }
});

test('profit floor locks gain at +80 bps after peaking at +180..220 bps', async () => {
  const n = 220;
  // Climb +2.1% from entry around 1_585_000_000 -> ~1_618_000_000 (+208 bps < 240 trail arm), then retrace to +70 bps above entry.
  const series = {
    NVDAX: Array.from({ length: n }, (_, i) => {
      if (i < 50) return 1_550_000_000;
      if (i <= 95) return 1_550_000_000 + (i - 50) * 1_500_000; // reaches 1_617_500_000
      return 1_595_000_000; // retraces to ~+60 bps from entry while still above slow EMAs
    }),
    QQQX: Array.from({ length: n }, () => 6_650_000_000),
    SPYX: Array.from({ length: n }, () => 7_400_000_000),
    TSLAX: Array.from({ length: n }, () => 4_150_000_000),
  };
  const { history, rejectedCount } = await runLockstep(series);
  assert.equal(rejectedCount, 0);
  const firstBuy = history.find((h) => h.orders.some((o) => o.side === 'buy' && o.symbol === 'NVDAX'));
  assert.ok(firstBuy, 'expected initial buy');
  const floorSell = history.find((h) => h.seq > 95 && h.orders.some((o) => o.side === 'sell' && o.symbol === 'NVDAX'));
  assert.ok(floorSell, 'expected profit floor exit before trailing arm 240 bps');
});
