# Indigo Relay — pump.fun 6h paper-replay bot

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Kiowayyy2109/makefun-pump-replay-20261213/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/Kiowayyy2109/makefun-pump-replay-20261213/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

Deterministic paper-trading bot for the make.fun `pumpfun-replay` template
(`pumpfun-forward-6h`, ranked by net PnL). Entry for
[Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750).

## Strategy

Hybrid trend/momentum + dip-buy, tuned on the dev window with a local replay
simulator (parameter sensitivity checked per quarter of the dev window) and
verified with the kit's `grade-local`:

- **Momentum / completion-rider leg:** coins with a proven real SOL reserve
  (20–45 SOL), a broad buyer base (10–60 unique buyers), price near its peak,
  strong recent net inflow, and no creator sell. Tight 250 bps buy slippage
  refuses fills where the pump already happened during the 2-slot latency.
- **Dip-buy leg:** the same proven-reserve coins after a 10–38% dip from peak,
  only with two consecutive upticks, price above its slow EMA (uptrend
  filter), and buy-dominated recent flow. Smaller stake.
- **Pyramiding:** adds on +6% steps above the last add price, capped at
  1.25 SOL cost per coin.
- **Fast exits:** −8% stop, trailing stop armed at +10% with a 5% trail,
  +70% take-profit, hard 300-slot max hold — pump.fun peaks are brief, so
  position slots recycle into fresh candidates.
- **Guardrail probes:** paced 0.012 SOL round trips on proven coins so the
  minimum bar (round trips ≥ 0.01 SOL on ≥ 20 coins, max drawdown ≤ 50%) is
  met even in a quiet final window.
- **Drawdown guard:** stake halves past 12% drawdown from peak equity; new
  entries stop past 22%.

Fully deterministic: no randomness, no wall-clock decisions. Runs on the
vendored make.fun TypeScript SDK (`vendor/makefun-bot.ts`, byte-identical to
the kit's `sdk/ts/makefun-bot.ts`) with no other dependencies.

## Layout

- `main.ts` — the bot (entrypoint).
- `vendor/makefun-bot.ts` — vendored SDK shim from the competition kit.
- `.makefun/owner.json` — claim file naming the entrant wallet.
