# Solana Hourly Bars: Trend-Exposure Basket

make.fun bounty entry for the Free Solana Hourly Bars Sprint (72h net PnL).

[![make.fun](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![rank](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/yipchiuwong/makefun-solana-bars/rank.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)
[![reward](https://make.fun/badge/u-tidy-panda-57-1115-free-solana-e325f39e/yipchiuwong/makefun-solana-bars/reward.svg)](https://make.fun/bounty/u-tidy-panda-57-1115-free-solana-e325f39e)

## Strategy

`main.ts` is a deterministic, offline bot speaking the
`agent-fun/bars-replay/v1` line protocol directly (no dependencies, no
network, no clock, no randomness). It trades the seven-symbol hourly
universe long-only under the harness caps (25% max weight per symbol,
10bps fee + 5bps slippage, fills at the next bar's open).

- Starts with a half-weight equal basket on bar 0, since the scored
  72-hour window has no warm-up history to learn from.
- Rebalances every 12 bars. Total exposure is set by the market-wide
  trend (mean 12h/24h return across the universe plus breadth of
  positive momentum/trend scores): near-full exposure in an uptrend,
  mostly cash in a slide. That exposure timing, not coin picking, is
  where the margin over the buy-and-hold basket is expected from.
- Keeps a diversified basket with only a mild volatility-normalised
  relative-strength tilt per symbol, capped at 24% each, and ignores
  target changes under 2% of equity so fees do not eat the edge.
- Risk controls: per-position stop at -7% from cost, trailing exit
  after an 8% fall from a position's peak close once in profit, and
  exposure halved for 12 bars after an 8% peak-to-trough equity fall.
  Dust positions never trigger stops.

## Local check

Replayed against the kit's dev window with a local simulator (next-open
fills, 10bps fee + 5bps slippage, flatten at the final close): over
rolling 72-bar windows it beat an equal-weight buy-and-hold basket in
7 of 11 windows with a median margin of about +$143 on $10,000, worst
window about -$355, max drawdown about 6.7%, and at least 19 trades
per window (guardrail: at least 8 trades, drawdown at most 25%).
