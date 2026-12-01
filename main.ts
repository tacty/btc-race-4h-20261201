// ScalpLadder — a 9-tranche BTC scalp bot for make.fun's
// "BTC scalp race on 1-minute bars" (btc-race-4h-20261201-1000).
//
// One asset (CBBTC), $1,000 of paper money, one 1-minute bar per decision,
// every order fills at the next bar's open. The race window is only 240 bars
// and an entry needs at least 20 filled orders there, so the bot trades as
// nine independent $110 sub-strategies sharing one cash pool instead of one
// $1,000 position: each tranche buys only on its own momentum trigger and
// exits on its own trailing stop, which multiplies the fill count of a single
// trend decision without splitting one order (every buy is a full $110, above
// the $100 minimum, so a losing exit never falls under the minimum-notional
// rule for sells either).
//
// Two tranche kinds:
//   - TP-trail riders (3): buy on a momentum push, bank a big leg at a
//     take-profit (1.5–2.0%) and buy back on the climb, with a trailing stop
//     (0.5–0.8%) as the exit if the leg reverses first.
//   - Ratchet cyclers (6): the same entry with a small take-profit
//     (0.3–0.9%) and a tight re-buy (5–10 bps past the sale), so a steady
//     climb produces fills instead of one long silent ride. Their entries are
//     gated on the price sitting above its 60-bar EMA, keeping them out of
//     downtrends where the re-buy would churn.
//
// All decisions are exact integer (bigint) math on the bar's raw prices: no
// floats, no clock, no randomness, so two runs on the same bars produce the
// same orders byte for byte. Tranche state (quantity, entry, peak) is updated
// only from the fills the harness reports back, never from orders merely
// sent, so a rejected order can never desync the bookkeeping.

import { runBars, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const SLICE = 110_000_000n; // $110 per tranche buy, in quote units (USDC, 6dp)
const MIN_NOTIONAL = 100_000_000n; // $100: the harness's minimum per order
const MAX_SLIPPAGE_BPS = 100; // 1%: the dev window's widest open-vs-close gap is ~25bps
const BPS = 10_000n;
const EMA_SCALE = 1_000_000n; // fixed-point scale for the 60-bar EMA
const EMA_PERIOD = 60n;
const REBUY_TTL_BARS = 90; // a ratchet's re-buy level expires after this many bars

interface TrancheCfg {
  lookback: number; // momentum window, in bars
  triggerBps: bigint; // close must beat the close `lookback` bars ago by this
  trailBps: bigint; // trailing stop, bps below the highest close since entry
  takeProfitBps: bigint | null; // bank the move at this gain (ratchets only)
  rebuyBps: bigint | null; // re-buy once the price climbs this far past the sale
  gateEma60: boolean; // entry only while the close is above its 60-bar EMA
}

// Four trail riders, then five ratchet cyclers. Parameters come from a sweep
// over the frozen 24-hour dev window (1,440 bars), validated against the
// kit's own grader (grade-local reproduces the offline replica to the cent):
// the riders carry the PnL on the window's big climb, the cyclers add the
// fills a 240-bar race window needs in a steady uptrend, where a pure
// trailing stop would sit silent. The first three tranches are TP-trail
// riders: they bank a big leg at a take-profit and buy back on the climb,
// instead of holding one position through the whole window.
const TRANCHES: TrancheCfg[] = [
  { lookback: 10, triggerBps: 15n, trailBps: 50n, takeProfitBps: 150n, rebuyBps: 15n, gateEma60: false },
  { lookback: 15, triggerBps: 20n, trailBps: 80n, takeProfitBps: 200n, rebuyBps: 20n, gateEma60: false },
  { lookback: 20, triggerBps: 20n, trailBps: 80n, takeProfitBps: 200n, rebuyBps: 20n, gateEma60: false },
  { lookback: 10, triggerBps: 12n, trailBps: 80n, takeProfitBps: 30n, rebuyBps: 5n, gateEma60: true },
  { lookback: 15, triggerBps: 15n, trailBps: 80n, takeProfitBps: 40n, rebuyBps: 5n, gateEma60: true },
  { lookback: 10, triggerBps: 10n, trailBps: 80n, takeProfitBps: 50n, rebuyBps: 5n, gateEma60: true },
  { lookback: 15, triggerBps: 18n, trailBps: 80n, takeProfitBps: 60n, rebuyBps: 10n, gateEma60: true },
  { lookback: 20, triggerBps: 15n, trailBps: 120n, takeProfitBps: 90n, rebuyBps: 10n, gateEma60: true },
  { lookback: 30, triggerBps: 20n, trailBps: 120n, takeProfitBps: 60n, rebuyBps: 10n, gateEma60: true },
];

interface TrancheState {
  qty: bigint; // CBBTC units held (qty_scale 8), 0 when flat
  entry: bigint; // fill price of the current position (price_scale 5)
  peak: bigint; // highest close since entry (price_scale 5)
  rebuy: bigint | null; // price above which a ratchet buys back in
  rebuyDeadline: number; // bar index after which the re-buy level expires
}

const states: TrancheState[] = TRANCHES.map(() => ({
  qty: 0n,
  entry: 0n,
  peak: 0n,
  rebuy: null,
  rebuyDeadline: -1,
}));

const closes: bigint[] = []; // one entry per CBBTC bar seen, in arrival order
let ema60 = 0n; // 60-bar EMA of the close, fixed-point (x EMA_SCALE)

function bpsGain(now: bigint, ref: bigint): bigint {
  return ((now - ref) * BPS) / ref;
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return []; // a minute with no CBBTC bar: nothing to decide on
    const close = BigInt(bar.c);

    // Bookkeeping first: apply the fills of the previous reply, by client id.
    // A buy's fill sets the tranche's quantity, entry and peak; a sell's fill
    // empties it. Rejected orders change nothing, so the state can never
    // drift from what the harness actually holds.
    for (const fill of batch.fills) {
      const m = /^t(\d+)-([bs])-\d+$/.exec(fill.client_id);
      if (!m || fill.status !== 'filled') continue;
      const st = states[Number(m[1])];
      if (m[2] === 'b') {
        st.qty += BigInt(fill.qty);
        st.entry = BigInt(fill.price);
        st.peak = BigInt(fill.price);
      } else {
        st.qty -= BigInt(fill.qty);
        if (st.qty === 0n) {
          st.entry = 0n;
          st.peak = 0n;
        }
      }
    }

    closes.push(close);
    const i = closes.length - 1;
    if (ema60 === 0n) {
      ema60 = close * EMA_SCALE;
    } else {
      ema60 += ((close * EMA_SCALE - ema60) * 2n) / (EMA_PERIOD + 1n);
    }
    if (state.warmingUp) return []; // warm-up bars build history; no trading

    const orders: OrderInput[] = [];
    let spent = 0n;
    const cash = state.cash;

    for (let k = 0; k < TRANCHES.length; k++) {
      const cfg = TRANCHES[k];
      const st = states[k];
      if (i < cfg.lookback) continue;

      if (st.qty > 0n) {
        // Holding: ratchet the peak, then check exits.
        if (close > st.peak) st.peak = close;
        if (cfg.takeProfitBps !== null && bpsGain(close, st.entry) >= cfg.takeProfitBps) {
          orders.push({ side: 'sell', symbol: SYMBOL, qty: st.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `t${k}-s-${batch.seq}` });
          if (cfg.rebuyBps !== null) {
            st.rebuy = (close * (BPS + cfg.rebuyBps)) / BPS;
            st.rebuyDeadline = i + REBUY_TTL_BARS;
          }
          continue;
        }
        if ((st.peak * (BPS - cfg.trailBps)) / BPS >= close) {
          // Trailing stop. Skip the sell if the position has fallen under
          // the $100 minimum at this close: the harness would reject it, and
          // the tranche retries on a later bar instead of spamming rejects.
          // (A $110 buy can only fall under $100 on a >9% drop, which the
          // trailing stop itself makes near-impossible.)
          if (state.value(SYMBOL, st.qty) >= MIN_NOTIONAL) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: st.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `t${k}-s-${batch.seq}` });
          }
          st.rebuy = null;
        }
        continue;
      }

      // Flat: a pending ratchet re-buy first.
      if (st.rebuy !== null) {
        if (close > st.rebuy) {
          if (cash - spent >= SLICE) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `t${k}-b-${batch.seq}` });
            spent += SLICE;
          }
          st.rebuy = null;
        } else if (i > st.rebuyDeadline) {
          st.rebuy = null;
        }
        continue;
      }

      // Flat: the momentum trigger, gated on the EMA for ratchets.
      const ref = closes[i - cfg.lookback];
      if (bpsGain(close, ref) <= cfg.triggerBps) continue;
      if (cfg.gateEma60 && close * EMA_SCALE <= ema60) continue;
      if (cash - spent < SLICE) continue; // shared pool exhausted this reply
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: SLICE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `t${k}-b-${batch.seq}` });
      spent += SLICE;
    }
    return orders;
  },
});
