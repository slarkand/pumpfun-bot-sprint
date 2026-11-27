# Pump.fun Bot Sprint — Seasoned Breakout Bot

[![make.fun · u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![rank](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/slarkand/pumpfun-bot-sprint/rank.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)
[![reward](https://make.fun/badge/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed/slarkand/pumpfun-bot-sprint/reward.svg)](https://make.fun/bounty/u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed?utm_source=github&utm_medium=readme&utm_campaign=u-riidzhsn-pump-fun-bot-sprint-make-bot-and-win-cb203fed)

A paper-trading bot for pump.fun bonding curves, built for the
[make.fun](https://make.fun) Pump.fun Bot Sprint. It trades on the
`agent-fun/replay/v2` harness: one reply per batch, deterministic, no clock,
no environment, no randomness.

## Strategy: seasoned breakout

Most fresh pump.fun curves are noise. This bot only enters a curve that has
already survived its first minute and gathered a real crowd:

1. **Maturity filter** — curve age ≥ ~80 s, ≥ 30 trades, ≥ 2 SOL of real
   reserves. Fresh curves are skipped outright.
2. **Buy-pressure signal** — inside a ~200 s flow window: buys ≥ 62% of SOL
   volume, ≥ 6 distinct buyers, price up ≥ 4% since the window opened and
   sitting within 4% of the window high.
3. **Staged entry** — a small first stake (0.10 SOL, clipped to 90% of the
   harness per-mint size cap), then one pyramid add only if the price runs
   ≥ 10% above entry while buying stays dominant.
4. **Disciplined whole-position exits** — stop-loss at −12%, trailing stop
   (arms at +15%, exits 10 points below the peak), take-profit at +120%,
   a hard ~40-minute time limit, and a crowd-flip exit when selling
   overwhelms buying while the trade is not yet in profit.

At most 5 open positions, at most 2 fresh entries per batch, every buy
≥ 0.015 SOL so each round trip counts toward the 20-coin guardrail.

## Files

- `main.ts` — wiring only: hands the harness stream to the strategy.
- `strategy.ts` — the strategy: per-mint flow tape, entry/pyramid/exit
  decisions, sizing against the harness caps and free cash.
- `vendor/makefun-bot.ts` — the kit's wire shim, copied unchanged.

## Run

```sh
node main.ts   # Node 22.18+ runs the TypeScript as-is
```
