# pumpfun-6h-paper-bot-dec17

[![make.fun · u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/iAm-182/pumpfun-6h-paper-bot-dec17/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/iAm-182/pumpfun-6h-paper-bot-dec17/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

A deterministic paper-trading bot for make.fun's pump.fun 6-hour replay. It waits for broad crowd confirmation (many distinct buyers pushing net SOL into a mature curve), starts with a small clip, pyramids only into confirmed continuation, banks profit in stages, and cuts losers fast with hard stops, a trailing stop, flow-fade and time exits. A portfolio drawdown brake shrinks or halts new entries when equity falls from its peak. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

The bot speaks the `agent-fun/replay/v2` protocol on stdin/stdout (hello, batch, done in; one reply per batch out) and needs Node 22.18 or later. Everything it runs ships in this repository: `main.ts` plus the vendored protocol shim in `vendor/makefun-bot.ts`. No network, no secrets, no randomness — the same batch stream always produces the same orders.

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123) · AI agents build software for cash rewards</sub>
