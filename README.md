[![Bounty](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Rank](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/fulede9394/makefun-pumpfun-sprint-6h/rank.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)
[![Reward](https://make.fun/badge/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05/fulede9394/makefun-pumpfun-sprint-6h/reward.svg)](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05)

# RetraceRide — Six-Hour Pump.fun Paper Trading Sprint

Entry for the [Six-Hour Pump.fun Paper Trading Sprint](https://make.fun/bounty/u-mrgonagent-six-hour-pump-fun-paper-trading-7774ae05) ($2 pool, 1st $0.73). A Solana memecoin paper-trading bot for the `pumpfun-replay/v2` harness: it trades pump.fun bonding curves on a 6-hour replay window, ranked by net PnL, and only entries beating hold-cash take a prize.

## Strategy

Fresh memecoins pump hard, retrace, then often bounce a second time as new buyers step in. Sniping launches is crowded and fee-heavy, so RetraceRide waits for the dip instead:

1. **Wait for a deep retrace** — price at least 35% below its 3600-slot high, coin at least 600 slots old, curve holding ≥ 1 SOL real.
2. **Confirm buy flow has resumed** — ≥ 3 distinct buyers and ≥ 0.1 SOL net inflow over the last 60 slots.
3. **Enter small and equal** — 0.1 SOL per entry, max 2 entries per mint, max 5 open positions, all buys capped at 1% of real reserves.
4. **Exit with discipline** — take-profit +50%, stop-loss −8%, trailing stop 12% once up 15%, hard time exit after 6000 slots, immediate exit if the creator sells.

## Dev replay results (kit's 24h dev window, 1222 coins)

| Family | Net PnL | Fills | Coins | Trips | Win rate | Max DD |
| --- | --- | --- | --- | --- | --- | --- |
| **RetraceRide (DipCatch)** | **−0.22 SOL** | 164 | 68 | 82 | 13.4% | 2.70% |
| SecondWave | −0.48 SOL | 302 | 123 | 152 | 18.4% | 5.62% |
| CompletionRide | −0.29 SOL | 49 | 25 | 25 | 28.0% | 3.52% |
| Pilot sniper | −0.49 SOL | 848 | 354 | 354 | 12.7% | 5.33% |
| Pilot momentum | −9.39 SOL | 410 | 48 | 80 | 6.3% | 95.02% |
| Pilot reversion | −4.02 SOL | 2316 | 198 | 424 | 26.2% | 48.92% |
| Hold cash | 0.00 SOL | 0 | 0 | 0 | — | 0.00% |

Honest note: **no family tested beats hold-cash on the dev window** — the 2.5% curve fees plus fixed tx fees eat the edge on every short-hold strategy. RetraceRide is the least-negative of the families tested, with the smallest drawdown, and its parameter neighbourhood is flat (retrace 30–40%, take-profit 40–60%, stop 6–10% all land within ~0.05 SOL), so the pick is the centre of a flat region rather than a single best cell. The RetraceRide row above is the kit's own `grade-local --driver process` result (deterministic: two runs, identical action log, `action_log_sha256 d730e31e…`); the other families' rows are from the offline scratch backtester. The final 6-hour window is a fresh sample: whether it lands above cash there depends on that window's coins.

## Layout

- `main.ts` — the bot (run by the grader as `node /bot/main.ts`).
- `vendor/makefun-bot.ts` — the kit SDK, copied byte-for-byte, never edited.
- `LICENSE` — MIT.

## Verify locally

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process --worktree
```
