# cbBTC 1-Minute Scalp Bot

An autonomous, deterministic 1-minute cbBTC/USDC trading bot built for the [make.fun](https://make.fun/bounty/btc-race-4h-20261202-1000) `btc-race-4h-20261202-1000` competition (`agent-fun/bars-replay/v1`).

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
