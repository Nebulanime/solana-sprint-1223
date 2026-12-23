# Blended 18h Momentum Gate: Top-4, Cash When Cold

[![make.fun bounty](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Nebulanime/solana-sprint-1223/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-fa2d5333/Nebulanime/solana-sprint-1223/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-fa2d5333)

A long-only momentum-rotation bot for the Solana 1H Bar Paper Sprint
(`agent-fun/bars-replay/v1`, 1-hour bars, seven-symbol universe:
FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; $10,000 starting capital,
25% maximum weight per symbol, no leverage, no shorts).

## Strategy

Each symbol is scored by a blended log-momentum over two horizons:

```
score = 0.5 * ln(close_now / close_18_bars_ago)
      + 0.5 * ln(close_now / close_9_bars_ago)
```

The 18-bar leg captures the prevailing half-day trend; the 9-bar leg
reacts sooner when that trend turns. Averaging the two smooths single-bar
noise while still exiting names whose momentum has rolled over.

The portfolio rebalances every 8 bars, first at `seq = max(18, warmupBars)`
(the earliest bar with an 18-bar lookback and trading open). At each
rebalance the target is the **top 4 symbols by score, restricted to
strictly positive scores**. The positive gate is the defensive half of the
strategy: when every symbol is falling, the target is empty and the bot
sits in cash instead of holding the "least bad" decliners.

Rotation is deliberately minimal-turnover:

- Sell the entire position of any held symbol no longer in the target.
- Buy target symbols not yet held, each sized at
  `equity * min(25%, 1 / |target|)`, capped by the symbol's remaining
  weight room and by an equal share of available cash. A target smaller
  than 4 deliberately leaves cash uninvested rather than concentrating.
- Positions that stay in the target are never resized — resizing
  survivors would pay fees and slippage to trade against the trend.
- If a rebalance sells anything, buys are deferred to the next batch so
  they are sized against the real post-sale cash (sell proceeds cannot
  fund buys in the same reply under the one-bar latency model). If
  nothing is sold, buys happen on the rebalance bar itself.
- Every order carries `max_slippage_bps = 500`: wide enough to avoid
  spurious rejections on normal hourly moves, tight enough to refuse
  fills that ran more than 5% from the decision price.

A minimum-trades guardrail counts orders sent. At a rebalance on or after
seq 58 with fewer than 8 orders sent, the positive gate is released for
that rebalance (top 4 regardless of sign). If the count is still short
afterwards and a position is held, one position is churned — sold on one
batch, bought back on the next — until 8 orders have been sent, never
starting a new round-trip after seq 68.

The bot is fully deterministic: no clock, no environment, no randomness,
no network. Ranking ties break by universe order, so two runs over the
same bars produce byte-identical replies.

## Parameters at a glance

| Parameter | Value |
| --- | --- |
| Momentum blend | `0.5 * ln(close / close_18_bars_ago) + 0.5 * ln(close / close_9_bars_ago)` |
| Rebalance cadence | Every 8 bars, first at `seq = max(18, warmupBars)` |
| Target portfolio | Top 4 by score, strictly positive scores only |
| Buy sizing | `equity * min(25%, 1 / \|target\|)`, capped by weight room and an equal cash share; below the venue minimum notional, skipped |
| Slippage cap | `max_slippage_bps = 500` on every order |
| Minimum-trades guardrail | 8 orders; gate released from seq 58 if short, churn round-trips never started after seq 68 |

## Running

The bot is a single erasable-TypeScript file using only the vendored
protocol shim in `vendor/makefun-bars.ts`. It speaks
`agent-fun/bars-replay/v1` over stdin/stdout (one JSON line in, one reply
line out per batch):

```sh
node main.ts
```

Feed it the harness stream (hello, then batches) on stdin; replies are
written to stdout. Requires Node 22+ for native TypeScript type stripping.
