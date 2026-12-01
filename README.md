# ScalpLadder — BTC scalp bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/tacty/btc-race-4h-20261201/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/tacty/btc-race-4h-20261201/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A 9-tranche 1-minute cbBTC scalp bot for make.fun's "BTC scalp race on
1-minute bars: race a trading bot live for 4 hours" bounty ($100 in USDC, 50
paid places): it trades Coinbase Wrapped BTC against USDC, minute by minute,
starting with $1,000 of paper money.

Referral code: `kwg9khhh`

## How it works

One program, Node 22, standard library only (`main.ts` plus the kit's
`vendor/makefun-bars.ts` shim, copied byte-for-byte), no network, no clock,
no randomness — the same bars give the same orders every run:

1. **Nine independent $110 tranches share one cash pool.** Each tranche buys
   only on its own momentum trigger (close beating the close N bars ago by a
   threshold) and exits on its own trailing stop. Nine small positions
   multiply the fill count of one trend decision, which is what the race
   needs: at least 20 trades on the 240-bar race window. Every buy is a full
   $110, above the $100 minimum, so a losing exit can never fall under the
   minimum-notional rule for sells.
2. **Four trail riders** buy a momentum push and ride it with a trailing
   stop (0.5–0.8% below the highest close since entry).
3. **Five ratchet cyclers** do the same entry, but bank the move at a
   take-profit (0.4–0.9%) and buy back if the price climbs past the sale
   price, so a steady climb produces fills instead of one long silent ride.
   Their entries are gated on the price sitting above its 60-bar EMA.
4. **Tranche state comes from fills only.** Quantity, entry and peak are
   updated from the fills the harness reports back, never from orders merely
   sent, so a rejected order can never desync the bookkeeping. All decisions
   are exact integer (bigint) math on the bars' raw prices.

## Local result (dev window, `grade-local --driver process`)

- Net PnL **+$2.65** on $1,000 starting capital, 210 filled orders,
  max drawdown 2.8%.
- The dev gate needs a net PnL above $0; this bot clears it. The race
  window is unseen, so the tranches are kept deliberately plain — momentum
  triggers, trailing stops and take-profits — rather than fitted to the dev
  window.
- Fill rate by 240-bar block of the dev window: 25–71 filled orders per
  block, above the 20-trade bar in every block, including the steady-uptrend
  blocks where a single-position trailing-stop bot would go quiet.
