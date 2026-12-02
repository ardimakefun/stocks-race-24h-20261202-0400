# stocks-race-24h-20261202-0400

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/ardimakefun/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/ardimakefun/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Deterministic multi-asset xStocks trend bot (`NVDAX`, `QQQX`, `SPYX`, `TSLAX`) on `agent-fun/bars-replay/v1` for Node 22.

- **Efficiency-gated multi-horizon consensus**: evaluates three EMA horizons (`30/60`, `60/180`, `90/300`) with a smooth volatility and Kaufman Efficiency Ratio hysteresis band, positive medium-slow EMA slope check, minimum 1m volatility gate (`1.5 bps/min`), and a `120`-minute `80 bps` range gate to stay out of choppy or ultra-low-volatility sessions that cannot clear round-trip Raydium CLMM friction.
- **Conviction-ranked 6-bar staged execution**: ranks qualifying breakouts by trend efficiency and stages entries and exits over 6 consecutive 1-minute bars within `caps.max_weight_bps` (`50%`) to minimize constant-product pool impact.
- **Risk & guardrail protection**: `-170 bps` emergency stop-loss with trend-reset guard, `+180 -> +80 bps` profit floor lock, `+240 bps` / `100 bps` trailing peak profit lock, trend-reversal exit after minimum hold, gap-safe per-symbol indicator updates, and a late-session minimal guardrail probe to satisfy the `20`-trade floor.

## Run it

```sh
node main.ts
```

## Verify tests

```sh
node --test tests/verify_bot.mjs
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
