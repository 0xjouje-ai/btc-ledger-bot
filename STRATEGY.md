# STRATEGY.md — how the bot decides

## The game

The bot starts with 1 BTC of paper money and trades ETH, SOL and RAY,
each quoted in BTC, on 15-minute candles. Every trade pays a 0.3% fee and
fills at the *next* candle's open, so a signal has to survive at least one
candle to pay. The score is `final BTC × (1 − worst drawdown)`, so a bot
that makes BTC but gives a lot back loses to a steadier one. The final
window (288 steps, 2026-12-11–14) is recorded *after* entries close, so
nothing here is fitted to it — the rules below were chosen for robustness
across bull, bear and choppy versions of the practice window, not for the
best practice score.

## The rules, in short

Per asset, the bot keeps the history of closes and compares two moving
averages:

- **Fast average:** the last 16 closes (4 hours).
- **Slow average:** the last 48 closes (12 hours).

**Entry (buy 20% of total holdings).** All of these must hold:

1. The fast average is above the slow average.
2. The latest close is above the slow average.
3. The bot holds no position in that asset and has no order waiting to fill.
4. The cooldown after the last exit for that asset has expired.
5. The drawdown brake (below) is not active.
6. The step is before step 276 of 288 (no new entries in the last 12 steps).

Each asset is independent, so the bot can hold up to three positions of
20% each (60% invested, 40% in BTC). It never pyramids: one entry per
asset, then it waits.

**Exits.** There is exactly one exit: the **drawdown brake**. Moving-average
cross exits were tested and rejected — on 15-minute candles the fast
average whipsaws across the slow one, and each exit-plus-re-entry round
trip costs 0.6% in fees plus a candle of fill lag. Backtests showed
cross-exits scoring *worse* than holding through the chop, on both the
practice window and a mirrored (bear) version of it.

**Drawdown brake.** The bot mirrors the ledger's balances from its own
decisions (see below) and tracks estimated total holdings against their
peak. If holdings fall more than **2%** below the peak, it sells every
position (100% of each, as each asset's line arrives) and pauses new
entries for **12 steps (3 hours)**. The brake is what keeps the worst
drawdown shallow when the market turns against the positions.

**End of window.** Positions still held are sold by the ledger at their
latest close with the fee, so there is no need to exit early; the only
end-of-window rule is the no-entry cutoff above.

## Bookkeeping the bot does itself

The harness never tells the bot its balance, so the bot mirrors the
ledger exactly:

- A buy's spend is `floor(estimated holdings × 20 / 100)`. It is only sent
  when the spend fits the mirrored BTC balance minus other buys still
  waiting to fill (otherwise the ledger would reject it).
- An order decided on a line fills at the *next* candle's open. When the
  asset's next line arrives exactly one step later, the fill is applied at
  that line's open (buy: `qty = floor(spend × 0.997 × 10^12 / open)`;
  sell: `proceeds = floor(value(qty, open) × 0.997)`). If the next line is
  later, the order never filled and nothing changes.
- Total holdings = BTC balance + every position at its latest close.

All comparisons are exact integer (`BigInt`) arithmetic — moving averages
are compared cross-multiplied, never divided — so there is no floating
point anywhere.

## Determinism

No randomness, no clock, no network, no environment input. The same
candles always produce the same 864 decisions, verified by running the bot
twice on the practice data and diffing the outputs.

## Measured behaviour (practice window, 2026-12-01–04)

Local grading with the kit (`grade-local --driver process`):

- **Score 1,038,061,932,375 pBTC (1.0381 BTC)** — final 1.0538 BTC,
  worst drawdown 1.50%, 3 trades (one 20% entry per asset, no exits).
- The momentum baseline scores 0.6209 BTC on the same window
  (final 0.7880 BTC, 21.20% drawdown, 440 trades).

Stress checks with the same rules (replayed with an exact-arithmetic
simulator of the kit's ledger):

- **Mirrored window** (every 15-minute return negated — a bear market):
  score 0.9600 BTC, final 0.9831 BTC, drawdown 2.35%, 6 trades
  (3 entries, 3 brake exits). A buy-and-hold of the same assets scores
  0.8220 there.
- **Strong bear** (returns negated at twice the magnitude): 0.956 BTC,
  vs 0.680 for buy-and-hold.
- **Block-bootstrap resamples** of the practice window (10 seeds, 3h
  blocks): median 0.94–0.97, minimum 0.89.
- **Pure noise** (1-candle blocks): 0.93–0.97.

The parameters sit on a flat plateau (fast/slow 8/32 through 24/72,
brake 1.5–2.5%, buy 20–25% all score within ~0.01 of each other), so the
result does not depend on a finely tuned number.
