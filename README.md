[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/mohamad824/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-v3/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2/mohamad824/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2-v3/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-14-0391a3c2)

# Twenty-Five Wallets

A deterministic paper-trading bot for the pump.fun bonding-curve replay
(agent-fun/replay/v2), written in dependency-free TypeScript for Node 22.
The hello message sets the caps and fees; every batch is answered with
orders in the same slot order the events arrived, and no clock, network,
or unseeded randomness is ever read.

The signal is a census, not a candle. The bot counts distinct wallets
that have bought each young coin, and enters small when the twenty-fifth
distinct buyer arrives on a curve already holding at least 8 SOL of real
reserve, within an hour of launch and within minutes of that census
moment. A crowd of twenty-five is harder to fake and slower to dump than
one large print: chasing a single whale buy loses to the two-slot fill
latency (the spike is gone before the order lands), and buying washed-out
weakness mostly buys coins that keep dying. One ticket per coin, ever.

Sizing is deliberately small — a share of the per-order reserve cap,
clipped to 0.12 SOL — because the edge is a fat right tail across many
tickets, not conviction on a few. Exits are a tight stop-loss, a
trailing give-back that arms after a modest gain, a take-profit at
+40%, a time stop, and a dead-flow exit when trading stops. A pacing
controller watches completed distinct-coin round trips against elapsed
slots and lowers the census bar only if the guardrail pace falls behind.
Rejected or failed orders cool the coin down, buy slippage is capped so
the bot never chases a spike into its fill, and sell slippage widens on
each retry so an exit is never stuck.

## Local test

Graded on the kit's dev window with
`grade-local --driver process --worktree` (two executions, action logs
reproduced byte for byte): net PnL -0.379 SOL on 10 SOL capital, 186
round trips over 186 coins, win rate 39%, max drawdown 8.7%, guardrails
met. The 90% interval (-1.09 to +0.34 SOL) straddles zero, and the top
three coins made only 13% of gains, so the result is broad rather than
carried by one lucky coin. An earlier whale-following version lost
-4.62 SOL on the same window, which is why this entry follows the crowd
census instead of the largest print.
