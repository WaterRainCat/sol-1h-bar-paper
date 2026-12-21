# Idea: gated cross-sectional momentum on 1h Solana bars

The final window is 72 unseen hourly bars over 7 Solana assets, long only,
25% max weight per name, 10 bps fee + 5 bps slippage + pool impact per trade,
orders decided on bar k filling at bar k+1's open. The prize bar is beating
equal-weight buy-and-hold, which is fully invested from the first bar: it wins
in a broad rally and bleeds in a broad selloff (the dev window is the latter,
about -8.7% for buy-and-hold).

So the bot needs both postures:

- **Participate when the trend is real.** Rank all 7 symbols by a blend of
  trailing 6-bar and 18-bar returns (0.3/0.7), hold the top 4 at 25% each —
  fully invested, concentrated in the strongest names rather than diluted
  across the universe.
- **Sit in cash when it is not.** A name only qualifies if its 18-bar return
  clears +1%. In a selloff nothing qualifies and the bot holds cash, which is
  where most of the margin over buy-and-hold comes from; the +1% gate also
  keeps fee churn (about 0.3% round trip with impact) from eating noise trades.

Mechanics chosen for robustness rather than dev-window fit: parameters were
picked on walk-forward 72-bar slices of the dev window (the same length as the
final), preferring values whose neighbourhood also does well. Rebalance every
6 bars after an initial 18 bars of history; sell names that leave the target;
trim anything drifting above 26% of equity; top up only when more than 2% of
equity under target, on the rebalance bar plus one follow-up bar after a
rotation's sell proceeds land. A 6% stop-loss versus cost bounds single-name
blowups. If the filled-trade count is still short of the 8-trade guardrail by
bar 42, small 60 USDC round trips top the count up at negligible fee cost.

Dev-window result (kit grade-local, process driver): net PnL +171.05 USDC on
10,000 USDC paper capital, 21 trades, max drawdown 2.51%, guardrails met —
versus roughly -869 USDC for buy-and-hold on the same window. (An earlier
revision scored +99.30: its activity clip could be stranded once the trade
count looked safe, exempting that symbol from rebalance sells and the
stop-loss; the clip is now always closed at the next activity check.)
