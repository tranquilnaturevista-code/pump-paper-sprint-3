# Pump.fun Paper Sprint — Stillwater Ledger

[![Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Rank](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/tranquilnaturevista-code/pump-paper-sprint-3/rank.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)
[![Reward](https://make.fun/badge/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c/tranquilnaturevista-code/pump-paper-sprint-3/reward.svg)](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c)

Entry for the [make.fun bounty "Pump.fun Paper Sprint: Free Entry, Six Hours, Top 10 Paid"](https://make.fun/bounty/u-azazex-pump-fun-paper-sprint-free-entry-six-5e97103c) ($2 pot, top 10 paid; free to enter; closes 14 Dec 2026 01:10 WIB).

## What it does

`main.ts` is a deterministic paper-trading bot for the house pump.fun replay
harness (`agent-fun/replay/v2`, template `pumpfun-replay`). It trades 10 SOL
of paper money on replayed bonding-curve events (CreateEvent / TradeEvent /
CompleteEvent) over a 6-hour window, ranked by Net PnL, aiming to clear the
guardrails: a round trip of at least 0.01 SOL on at least 20 different coins,
max drawdown at most 50%, and Net PnL above 0 SOL to be prize-eligible.

## Strategy

Most bots in this arena finish negative, and round-trip fees run about 2.5%
of stake, so the first job is not to bleed: trade rarely, trade small, and
spend the 20-coin guardrail like a budget.

- **Core tier (0.12 SOL):** only gradual, well-attended risers — at least 12
  slots old, 5–30% above the creation price, within 2% of a high made in the
  last 50 slots, up at least 8% over the last 25 slots, at least 1 SOL of
  buys in the last 100 slots outpacing sells 3:1, at least 10 distinct
  buyers, and at least 5 SOL of real reserve.
- **Probe tier (0.011 SOL):** a looser fresh-high screen at minimum size,
  only while fewer than 22 coins have been bought and fewer than 2 positions
  are committed — guardrail coverage bought cheaply, never crowding out core.
- **Mechanical exits:** +18% take profit, −7% stop loss, 5% trailing stop
  once +10% ahead, abandon after 50 slots if still below −2%, hard 300-slot
  maximum hold.
- One entry per coin ever; open-position and per-batch order caps are read
  from the hello message.

## Determinism

No clock, no environment, no randomness, no network. Every decision is a pure
function of the delivered hello/batch stream, iterated in insertion order, so
the two graded executions produce byte-identical action logs. Diagnostics go
to stderr only; stdout carries replies alone.

## Run it

The grader runs it as `node /bot/main.ts` (Node 22, TypeScript stripped
natively, no build, no install; the SDK shim is vendored in
`vendor/makefun-bot.ts`). Local check against the kit's dev window:

```sh
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

Paper money only; no real funds are traded.
