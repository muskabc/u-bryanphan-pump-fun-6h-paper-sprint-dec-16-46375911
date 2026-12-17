# Lantern Sprint

A deterministic paper-trading bot for make.fun's `pumpfun-replay/v2`
harness (Pump.fun 6H Paper Sprint, Dec 16). Paper money only; it places
no real trades, reads no secrets, and uses no network, clock, or RNG —
every decision is a pure function of the batches the harness sends, so
the two grading executions produce identical action logs.

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/muskabc/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/muskabc/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

## Strategy

With 2-slot latency and ~1.25% curve fees each way, chasing momentum
loses: by the time a buy fills, the move is over. This bot trades
rarely and small.

- **Graduation-watch entries**: curves already holding 55–70 SOL of
  real reserves (most of the way to the ~85 SOL completion) whose
  reserves are still arriving fast (≥10 SOL per ~600 slots), with at
  least 8 distinct recent buyers, sells in the minority, and price up
  2–90% over ~900 slots. Tickets are capped at 0.35 SOL and 20% of
  free cash, one entry per mint.
- **Exits** are mechanical: −12% hard stop, bank at +25%, a trailing
  stop that arms at +18% and fires 10% below the peak, a liquidity
  drain exit if real reserves fall 38% from entry, and time stops.
- **Qualification round trips**: small 0.02 SOL buys on liquid, active
  coins, sold within ~450 slots, until 26 distinct coins have
  round-tripped — comfortably above the 20-coin guardrail. Late in
  the run the filters relax if the count is still short.
- **Equity brake**: below 6.2 SOL of marked equity, main entries stop.

## Layout

- `main.ts` — the strategy (entrypoint, run as `node main.ts`).
- `vendor/makefun-bot.ts` — the kit's official bot shim, vendored
  unchanged as its header instructs.
- `LICENSE` — MIT.

## Run

The harness drives the bot over stdin/stdout (`agent-fun/replay/v2`):

```sh
node main.ts
```

Local grading with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```
