# Second-Wave Reclaim — Pump.fun 6H Paper Sprint (Dec 15)

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Nghyuu/pumpfun-dec15-entry-1/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Nghyuu/pumpfun-dec15-entry-1/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the `pumpfun-replay/v2` harness. It
reads the hello/batch/done NDJSON stream on stdin and answers each batch
with one reply line echoing the batch seq, carrying its orders for that
slot. The only clock it uses is `block_time`/`slot` from the events — no
wall clock, no randomness — so two runs over the same stream produce
byte-identical orders.

## Strategy

Two fenced sleeves:

- **Main sleeve (max 3 positions).** Only seasoned bonding curves: real
  SOL reserve between 12 and 60 SOL, coin age 15 minutes to 2 hours
  (coins first seen mid-life must be observed for 10 minutes). Entry
  requires a shakeout — price at least 18% below its recent (1h) high —
  followed by a 3–8% reclaim off the trough while price is still at
  least 5% below the high, on a quiet, seller-dominated tape (15-minute
  sell volume at least buy volume, total volume under 0.7× reserve).
  Size is ~0.98% of real reserve, capped at 0.65 SOL (inside the 100 bps
  max-order cap). Exits: +20% take-profit, −11% stop-loss, a trailing
  stop (armed at +8%, exits on a 7% giveback from peak), a 45-minute
  stale stop if the trade has not made 2%, and a 90-minute hard hold cap.
- **Scalp sleeve (max 2 positions).** Exists only to satisfy the
  guardrail of a ≥0.01 SOL round trip on ≥20 distinct coins per 6h
  cycle. It trades 0.0115 SOL on active, liquid curves (reserve ≥8 SOL,
  not in freefall) with ±2% / 90-second exits, opening trades
  pace-awarely so the 20 coins are covered by roughly mid-cycle. It
  never blocks a main-sleeve entry: a coin the scalp sleeve touched
  stays eligible for the main sleeve.

Everything self-flattens in the last 5 minutes of each 6h cycle, and no
new main entries open in the last 20 minutes.

## Dev-window backtest (local simulator)

`tools/sim.ts` replays the kit dev dataset (24h) with constant-product
fills two slots after each decision, 95+30 bps curve fees and
base+priority tx fees per order (failed-tx randomness not modelled):

- Net PnL: **−0.074 SOL** over 24h (main sleeve −0.035, scalp −0.039)
- Round-trip coins per 6h slice: 20 / 20 / 20 / 21 (guardrail met)
- Closed trades: 84 (13 wins, 71 losses — most are tiny scalps)
- Max drawdown: 1.0%
- 6h slice PnL (SOL): −0.0098 / −0.0058 / −0.0292 / −0.0293
- At 2× fees: −0.182 SOL, drawdown 1.8%, guardrail still met

Honestly: the dev window was unkind to the reclaim entries — the main
sleeve lost money there even after tightening the pullback/reclaim shape
from the first draft (which lost more). The bot's edge, if any, is
discipline: small drawdown, guardrail always covered, and convex
+20%/−11% main trades rather than churn.

## Files

- `main.ts` — entrypoint; wires the strategy to the harness with the
  tuned parameter set.
- `strategy.ts` — the strategy itself.
- `vendor/makefun-bot.ts` — the kit SDK shim, vendored as-is.
- `tools/sim.ts` — local replay simulator for the kit dev dataset:
  `node tools/sim.ts <kit>/dataset/events [--fee-mult 2] [--params '{...}']`

## License

MIT — see `LICENSE`.
