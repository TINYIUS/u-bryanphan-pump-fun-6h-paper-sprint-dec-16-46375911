# Pump.fun 6H Paper Sprint Bot (Dec 16)

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/TINYIUS/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/rank.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/TINYIUS/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911/reward.svg)](https://make.fun/c/u-bryanphan-pump-fun-6h-paper-sprint-dec-16-46375911)

A deterministic paper-trading bot for make.fun's `pumpfun-replay` template
(`agent-fun/replay/v2`): 10 SOL paper capital over a live 6-hour Pump.fun
bonding-curve replay, ranked by net PnL. Paper money only.

## Strategy

- **Entries** only on young curves (15s–25min old, 3–65 SOL real reserve)
  showing broad demand: at least 6 distinct buyers and 1.2 SOL of buy flow
  in the last 60s, buy/sell ratio at least 1.8, no single buyer over 45% of
  flow, creator selling under 25% of buy flow, price rising over 45s and not
  rolling over in the last 15s, and not already up more than 3.2x since
  first seen. Candidates are ranked by flow breadth, pressure, ratio and
  momentum; at most 2 buys per batch.
- **Sizing**: urgency-tiered tickets (0.12 / 0.18 / 0.25 SOL by signal
  score), always capped at 0.85% of the coin's real reserve to stay inside
  the 1% order cap; halved after a 25% drawdown, entries stop at 42%.
- **Exits**: -16% hard stop-loss, +55% sell half, +160% sell all, trailing
  stop armed at +35% with 26% giveback, 12-minute dead-money and 25-minute
  time exits. Sells are chunked under the reserve cap. Max 5 positions,
  max 2 entries per mint, 10-minute cooldown after an exit.
- **Guardrails**: filters loosen late in the window if fewer than 20
  distinct round trips are banked; no entries in the last 20 minutes and
  everything flattens in the last 4 minutes.
- **Determinism**: decisions use only event timestamps and slots, with
  mint-address tie-breaks, so both grading executions agree byte for byte.

## Run

`main.ts` runs on Node 22.18+ with no dependencies, speaking
newline-delimited JSON on stdin/stdout (hello, batch, reply echoing seq,
done).
