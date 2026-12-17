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

- **Main entries** buy only curves that already hold 8–78 SOL of real
  reserves (so the 1%-of-reserve order cap allows a meaningful ticket
  and exits have somewhere to go), with broad one-sided flow over the
  last ~900 slots: at least 9 distinct buyers, buy volume at least
  1.9× sell volume, no single buy dominating, and a price up 7–85%
  (rising, not vertical). Tickets are capped at 0.85 SOL and 20% of
  free cash; at most two main entries per 140 slots.
- **Exits** are mechanical: −16% hard stop, bank at +90%, a trailing
  stop that arms at +28% and fires 15% below the peak, a liquidity
  drain exit if real reserves fall 38% from entry, and time stops.
- **Qualification round trips**: small 0.03 SOL buys on liquid, active
  coins, sold within ~520 slots, banked early until 26 distinct coins
  have round-tripped — comfortably above the 20-coin guardrail even if
  the momentum screen stays quiet. Late in the run the filters relax
  if the count is still short.
- **Equity brake**: below 7.4 SOL of marked equity, main entries stop.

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
