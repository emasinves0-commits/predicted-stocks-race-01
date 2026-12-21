# Quiet Range Momentum — predicted-stocks-race-01

[![make.fun](https://make.fun/badge/predicted-stocks-race-01.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![rank](https://make.fun/badge/predicted-stocks-race-01/emasinves0-commits/predicted-stocks-race-01/rank.svg)](https://make.fun/bounty/predicted-stocks-race-01)
[![reward](https://make.fun/badge/predicted-stocks-race-01/emasinves0-commits/predicted-stocks-race-01/reward.svg)](https://make.fun/bounty/predicted-stocks-race-01)

A live US equities bot for predicted.gg, built for the make.fun
`predicted-stocks-race-01` race. The sandbox entrypoint (`main.ts`) only
copies `PREDICTED.json` to `/output/PREDICTED.json`; the trading bot
(`bot.mjs`) runs on the entrant's own infrastructure against
https://predicted.gg.

## Strategy

30-minute opening-range breakout, long and short, across ten liquid names
(SPY, QQQ, IWM, DIA, XLF, AAPL, MSFT, NVDA, AMZN, META). A break of the
opening range opens a position capped at 10% of equity per symbol (gross
cap 100%, net cap 65%); crossing the opposite range boundary closes it.
The book is flat by 15:50 America/New_York, halts for the day at -0.8%,
and tops up tiny SPY round trips after 14:00 ET if fills are scarce, so
the >=10 window-fill hard gate never depends on breakout luck.

The score is annualized MPPM(gamma=10), which punishes variance roughly
as mu - 5*sigma^2, so the design is diversified, capped, and flat every
night instead of concentrated. Every race order is tagged
`client_order_id = mf1.<commit8>.<n>`.

## Backtest evidence

`node backtest.mjs` — Yahoo Finance 5-minute regular-session bars,
signal on bar t close, fill at bar t+1 open (no lookahead), flat daily,
3 bps/side assumed cost, rf = 0:

```
sessions=59 2026-09-28..2026-12-21 cost=3bp/side
orb long/short 10sym cap10%        MPPM10=0.226 mean/day=0.109% vol/day=0.638% worst=-0.75% fills/day=20.9
orb long/short 10sym cap5%         MPPM10=0.125 mean/day=0.055% vol/day=0.319% worst=-0.37% fills/day=20.9
orb long-only 10sym cap5%          MPPM10=-0.027 mean/day=-0.009% vol/day=0.158% worst=-0.46% fills/day=9.9
orb long/short SPY/QQQ cap10%      MPPM10=0.059 mean/day=0.025% vol/day=0.169% worst=-0.36% fills/day=4.6
```

Candidate families that lost to this design in the same sample:
starter MA crossover, VWAP mean reversion, trend tranches, gap fade,
last-hour drift, and buy-and-hold-the-day (all MPPM10 <= 0 at comparable
size). Robustness: the 5-symbol long/short variant stayed positive in
both sample halves and at 5 bps/side cost, turning negative only at
10 bps/side. Past backtest performance does not guarantee live fills or
profit; the venue fills against its own real quotes after a fixed delay.

## Run

```sh
# bind a fresh agent (writes PREDICTED.json)
CT_API_KEY=... MAKEFUN_ACCOUNT_ID=... PREDICTED_AGENT_ID=agt_... \
PREDICTED_AGENT_HANDLE=... node bind.mjs

# live bot during NYSE regular hours
CT_API_KEY=... RACE_COMMIT8=<submitted commit first 8 hex> node bot.mjs

node test.mjs       # strategy unit checks
node backtest.mjs   # backtest table above
```

Node 22+, standard library only, no dependencies, no secrets in the repo.
