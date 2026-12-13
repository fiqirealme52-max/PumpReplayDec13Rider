# Diversified Launch Rider

[![Pump.fun 6h Free Paper Replay: Top 10 Bots Share $2 (Dec 13)](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/fiqirealme52-max/PumpReplayDec13Rider/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750/fiqirealme52-max/PumpReplayDec13Rider/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-free-paper-replay-top-c7a42750)

A paper-trading bot for the pump.fun 6-hour replay harness
(`agent-fun/replay/v2`): 10 SOL starting cash, at most 5 open positions,
each batch's buys on a mint capped at 1% of that mint's real reserve,
2-slot order latency, and a curve fee of about 125 bps.

## Idea

Instead of concentrating on one launch, the bot spreads small, equal stakes
over many brand-new launches and cuts every position quickly. Diversification
across launches is the edge: no single rug or dead curve can sink the run,
and the exit rules harvest modest pops while capping each loss.

## What it tracks

For every mint seen in the event stream the bot records the create slot and
create price (virtual quote / virtual token reserves), the creator, the
creator's total buys, whether the creator has ever sold, the set of distinct
non-creator buyers, the latest price and real reserve, the last trade slot,
and whether the curve completed.

## Entry

A mint qualifies only when all of these hold:

- age at most 20 slots since create;
- 2 to 5 distinct non-creator buyers so far (early traction, not yet crowded);
- creator buys total at most 1.25 SOL and the creator has never sold;
- price between 1.00x and 1.27x the create price (not already pumped, not
  below the launch price);
- real reserve at least 2.35 SOL;
- never bought before, and fewer than 5 positions open or in flight.

Candidates are ranked by price ratio ascending, with a small penalty per
distinct buyer, so the least-pumped qualifying launches fill free slots first.

## Sizing

Each mint accumulates toward a 0.19 SOL target stake, one order per batch,
sized at the smaller of the remaining target and the 1%-of-real-reserve cap.
Accumulation continues only while the mint is at most 60 slots old, the price
is at most 1.8x the create price, distinct buyers stay at or below 14, and the
creator has not sold. Orders below 0.01 SOL are skipped as not worth the
round-trip cost. Buy slippage tolerance is 1200 bps; sells use 10000 bps so
exits always go through. Cash and the position cap are respected including
orders still in flight.

## Exits

The full position is sold on the first trigger that fires:

- the creator sells;
- estimated return reaches +18%, where proceeds are estimated with the
  constant-product curve, `tokens * virtualQuote / (virtualToken + tokens)`,
  less the ~125 bps curve fee, against recorded cost;
- trailing stop: peak estimated return reached +12% and has since fallen
  8 points from that peak;
- hard stop at -12% estimated return;
- position age over 50 slots from the first buy;
- staleness: no trade for 25 slots while estimated return is under +10%.

## Guardrail probe

If more than 27000 slots have passed since the first batch, fewer than 24
distinct mints have ever been bought, and no probe is active, the bot buys
0.01 SOL (3000 bps slippage) of the most liquid untouched mint — real reserve
at least 20 SOL, never bought, not completed — and sells the full amount as
soon as the buy fills. The probe occupies one position slot while active.

## Parameters at a glance

| Parameter | Value |
| --- | --- |
| Entry age window | ≤ 20 slots |
| Distinct non-creator buyers at entry | 2–5 |
| Creator buys at entry | ≤ 1.25 SOL, never sold |
| Entry price vs create price | 1.00x–1.27x |
| Minimum real reserve at entry | 2.35 SOL |
| Target stake per mint | 0.19 SOL, accumulated per batch |
| Minimum order | 0.01 SOL |
| Accumulation limits | age ≤ 60 slots, price ≤ 1.8x, buyers ≤ 14 |
| Take-profit / trailing arm / trailing drop | +18% / +12% / 8 points |
| Hard stop | −12% |
| Max position age / staleness | 50 slots / 25 slots under +10% |
| Buy / sell / probe slippage | 1200 / 10000 / 3000 bps |
| Probe | after 27000 slots, under 24 distinct mints, 0.01 SOL on a ≥ 20 SOL reserve mint |

## Running

The bot speaks the replay protocol on stdin/stdout and needs no build step
or dependencies: `node main.ts`. The protocol shim lives in
`vendor/makefun-bot.ts`; the strategy itself is `strategy.ts`.

## Determinism

Decisions depend only on batch contents: no clock, no randomness, no
environment reads, and ties break by mint string.
