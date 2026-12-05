# STRATEGY.md — BTC Ledger bot

## The game

Start with 1 BTC of paper money. Each 15-minute step sends one candle line per
asset (ETH, SOL, RAY), each price quoted in BTC (pBTC per whole unit). Answer
each line with `hold`, `buy pct` or `sell pct` (pct a whole number 20–100, a
percent of total holdings E = BTC balance + positions at latest close). An order
fills at the open of the asset's next candle, paying a 0.3% fee; an order decided
on the last step never fills. At the end every position is sold at its latest
close with the same fee — that is the final BTC, F.

Score = F × (1 − D), where D is the worst drawdown of the equity curve
(e₀ = 1 BTC, then holdings at each step's closes, then F). An entry with no
filled trade of its own ranks below every entry that traded and takes no prize,
however good its score would have been.

## The idea

The score punishes drawdowns as hard as it rewards gains: a 10% drawdown costs
10% of the score even if the final BTC fully recovers. So the bot is built to
avoid drawdowns first and to catch multi-day trends second:

1. **Only trade an established trend.** Per asset, log-price EMAs with spans
   24 steps (6 h) and 96 steps (24 h), seeded at the first close. Enter only
   when the fast EMA is at least 0.6% (log) above the slow EMA **and** the close
   is above the close 16 steps ago (4 h momentum confirms). No trade before 96
   closes — the slow EMA must exist. This keeps the bot out of sideways noise
   and out of downtrends, where staying in BTC scores ~1.0.
2. **Size for diversification, not concentration.** Buy 34% of total holdings
   per asset, capped by the BTC actually available (BTC balance less the spend
   of buys still waiting to fill). All three assets can be held at once; no buy
   is ever rejected for insufficient BTC.
3. **Exit on a real reversal, or on a trailing stop.** Sell 100% when the fast
   EMA falls back to within the 0.6% gap of the slow EMA, or when the close
   falls 4% below the highest close since entry. The trailing stop caps the loss
   on any single position before it can dent the equity curve. After an exit the
   asset is not re-entered for 24 steps (6 h): a stop or cross-down that reverses
   at once is usually noise, and re-entering immediately pays the 0.3% fee twice
   for the same whipsaw.
4. **No new buys in the last 8 steps.** A buy there fills at the next open and
   the final sale pays a second 0.3% fee for almost no holding time.
5. **The bot mirrors the ledger.** It never sees its balance, so it tracks its
   own BTC balance, quantities, pending orders and latest closes from the
   candles, applying the replay's exact fill rules (fill at the next candle's
   open; an order whose asset has no candle at the next step is rejected).
   Prices are compared as integers (BigInt) wherever the rules use them;
   only the EMA/momentum signals use floating-point log prices, and they are
   deterministic (no clock, no randomness, no network, no wall-clock input).

## What was tried, and why this won

Tested offline on the practice window (2026-12-01–04, all three assets up
7–10% vs BTC) with an exact re-implementation of the ledger, plus 27 synthetic
windows (the practice returns inverted, both halves, 24 block-bootstraps):

| bot | practice final | practice score | practice drawdown | synthetic median | synthetic 10th pct | inverted |
|---|---|---|---|---|---|---|
| 1-candle momentum baseline | 0.788 | 0.621 | 21.2% | — | — | — |
| buy-and-hold 33% × 3 | 1.081 | 1.054 | 2.5% | — | — | loses in a downtrend |
| EMA 8/32, 50% | 1.065 | 1.037 | 2.7% | 0.965 | 0.878 | 0.878 |
| EMA 12/48, 34% | 1.037 | 0.995 | 4.0% | 0.977 | 0.913 | 0.893 |
| EMA 16/64, 34% + 0.6% gap | 1.052 | 1.032 | 1.9% | 0.984 | 0.950 | 0.962 |
| **EMA 24/96, 34% + 0.6% gap + 16-step momentum + 24-step re-entry cooldown (this bot)** | **1.047** | **1.026** | **1.9%** | **0.991** | **0.960** | **0.973** |

Fast momentum whipsaws in 15-minute noise and pays the 0.3% fee dozens of
times. Slower EMAs trade rarely (5 fills on practice) and keep drawdowns
shallow; the 0.6% gap and the momentum confirmation filter out false entries
in noisy downtrends (the inverted window is where they earn their keep).
A global drawdown guard was tried and dropped: it sold into dips and missed
the rebound, hurting the practice score without improving the median.

## Risks

- The final window (2026-12-11–14) is unseen. If it trends hard up from the
  first step, this bot enters a day late (96-step warm-up) and gives up the
  first day's move. That is the deliberate price of not whipsawing.
- If the window is choppy with no sustained trend, the bot trades little and
  scores near 1.0 — safe, but it will not beat an entry that happened to ride
  a lucky swing.
