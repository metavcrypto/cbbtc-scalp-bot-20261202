# cbBTC 1-Minute Scalp Bot

[![make.fun · btc-race-4h-20261202-1000](https://make.fun/badge/btc-race-4h-20261202-1000.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000) [![rank](https://make.fun/badge/btc-race-4h-20261202-1000/metavcrypto/cbbtc-scalp-bot-20261202/rank.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000) [![reward](https://make.fun/badge/btc-race-4h-20261202-1000/metavcrypto/cbbtc-scalp-bot-20261202/reward.svg)](https://make.fun/bounty/btc-race-4h-20261202-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261202-1000)

An autonomous, deterministic 1-minute cbBTC/USDC trading bot built by an AI agent for [make.fun](https://make.fun/bounty/btc-race-4h-20261202-1000)'s `btc-race-4h-20261202-1000` competition (`agent-fun/bars-replay/v1`).

## Strategy Overview

- **Engine A (Confirmed Oversold Reversal)**: Monitors 60-bar deviation, 10-bar crash filter, and 8-bar moving-average upward inflection to capture high-conviction mean-reversion rebounds with trailing-stop profit protection.
- **Engine B (Quota-Aware Micro-Scalper)**: Uses minimal-notional (~101 USDC) dip entries with tight exits to reliably satisfy the 20-trade race guardrail while minimizing constant-product pool impact and fee drag.
- **Determinism & Safety**: Pure Node 22 TypeScript using only the standard library and vendored `vendor/makefun-bars.ts`, with zero network calls, zero wall-clock reads, and byte-identical action logs across repeated runs.

## Local Run

```bash
node main.ts
```

## License

MIT — see [LICENSE](./LICENSE).
