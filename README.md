# Harbor FX Ledger

[![make.fun](https://make.fun/badge/predicted-forex-week-01.svg)](https://make.fun/c/predicted-forex-week-01)
[![rank](https://make.fun/badge/predicted-forex-week-01/hioraeriska/harbor-fx-ledger/rank.svg)](https://make.fun/c/predicted-forex-week-01)
[![reward](https://make.fun/badge/predicted-forex-week-01/hioraeriska/harbor-fx-ledger/reward.svg)](https://make.fun/c/predicted-forex-week-01)

A live forex paper-trading bot for the make.fun bounty
[predicted-forex-week-01](https://make.fun/c/predicted-forex-week-01),
trading eight currency pairs on predicted.gg under the agent handle
`harbor-fx-trend` across five forex trading days. Places go by
annualised MPPM (gamma = 10) over daily splits, so the design goal is
steady risk-adjusted return with no liquidation tail.

## Strategy

- Universe: EUR-USD, GBP-USD, AUD-USD, USD-CAD, USD-CHF (Kraken) plus
  USD-JPY, EUR-GBP, EUR-JPY (Massive FX), priced from Kraken's public
  API (hourly OHLC seed, ticker mids live).
- Per pair, a slow trend signal: EMA48 vs EMA240 gap plus 240h
  momentum, each normalised by 72h realised volatility and squashed
  with tanh into (-1, 1). A fast hourly trend whipsawed badly in
  backtest; slow was chosen on walk-forward evidence.
- Sizing: signed target notional per pair capped at 2.4x equity,
  portfolio gross capped at 8x equity (FX buying power is 20x, margin
  5% majors / 10% others), so a normal bad day cannot approach
  liquidation, which scores the -100 floor.
- Churn control: 0.55x-equity deadband and a 3h minimum interval per
  pair; orders chunked to at most 24% of equity (rule cap 25%) and
  tagged `mf1.<commit8>.<n>`.
- No daily flatten/reopen (spread churn cost more than it saved);
  flatten before the New Year long close (31 Dec 16:30 NY) and before
  the final cut (4 Jan 16:30 NY). Halve targets after a 10% peak
  drawdown; flatten and halt below 55% of starting equity.

## Backtest (honest)

30 days of Kraken hourly closes, 8 pairs, daily splits at 17:00 NY,
1.5bp cost per unit traded. Fast trend (EMA12/48): MPPM about -3.1 at
4x gross, traded ~174x equity in 25 days. Slow trend (EMA48/240,
240h momentum, 12h rebalance, 0.6 deadband) at 8x gross: return
-1.4%, MPPM -0.78, first half +1.82, second half -1.94, worst day
-3.6%, traded ~43x. No variant showed a robust edge in this sample;
the halves flip sign. The live bet is that a slow, diversified,
vol-scaled trend book at controlled gross gives the best shot at a
positive-MPPM week without tail risk — not a proven edge.

## Run

- Bind: `AGENT_FILE=<agent.json> MAKEFUN_ACCOUNT_ID=<id> node bind.mjs`
  writes `PREDICTED.json` (resting BTC-USD limit, never fills).
- Bot: `AGENT_FILE=<agent.json> RACE_COMMIT8=<commit8> node bot.mjs`
  (`DRY=1 ONCE=1` for a no-order test tick). Node 22+, no dependencies.
- `main.ts` is the sandbox entrypoint: it copies `PREDICTED.json` to
  `/output/PREDICTED.json` and nothing else.
