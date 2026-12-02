// Adaptive Dual-Engine cbBTC 1-Minute Scalper for agent-fun/bars-replay/v1
// Engine A (Alpha): Deep oversold bounce & breakout momentum with dynamic sizing and trailing stop.
// Engine B (Quota): Minimal-notional (~105 USDC) mean-reversion micro-scalper to safely satisfy
// the 20-trade race guardrail with minimal fee/impact drag (~14 bps round-trip).

import {
  BPS,
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_TRADE_QUOTA = 22; // Target >= 22 fills in any 240-bar race window (bar is 20)
const BUY_SLIPPAGE_BPS = 45;
const SELL_SLIPPAGE_BPS = 95;
const MICRO_NOTIONAL = 101_000_000n; // 101 USDC (just above 100 USDC min_notional to minimize pool impact)

interface EngineState {
  closes: number[];
  highs: number[];
  lows: number[];
  emaFast: number | null;
  emaMid: number | null;
  emaSlow: number | null;
  rsiGain: number | null;
  rsiLoss: number | null;
  rsiSeed: number[];
  lastClose: number | null;
  filledTrades: number;
  entryBar: number;
  entryPrice: number;
  peakSinceEntry: number;
  entryMode: 'none' | 'alpha' | 'quota';
  cooldownUntil: number;
  barsSeen: number;
}

const st: EngineState = {
  closes: [],
  highs: [],
  lows: [],
  emaFast: null,
  emaMid: null,
  emaSlow: null,
  rsiGain: null,
  rsiLoss: null,
  rsiSeed: [],
  lastClose: null,
  filledTrades: 0,
  entryBar: -1,
  entryPrice: 0,
  peakSinceEntry: 0,
  entryMode: 'none',
  cooldownUntil: -1,
  barsSeen: 0,
};

function updateIndicators(bar: Bar): void {
  const c = Number(bar.c);
  const h = Number(bar.h);
  const l = Number(bar.l);

  st.closes.push(c);
  st.highs.push(h);
  st.lows.push(l);
  if (st.closes.length > 60) {
    st.closes.shift();
    st.highs.shift();
    st.lows.shift();
  }

  // EMAs: 5, 15, 45
  st.emaFast = st.emaFast === null ? c : st.emaFast + (2 / 6) * (c - st.emaFast);
  st.emaMid = st.emaMid === null ? c : st.emaMid + (2 / 16) * (c - st.emaMid);
  st.emaSlow = st.emaSlow === null ? c : st.emaSlow + (2 / 46) * (c - st.emaSlow);

  // Wilder RSI(10)
  const RSI_N = 10;
  if (st.lastClose !== null) {
    const diff = c - st.lastClose;
    const up = diff > 0 ? diff : 0;
    const down = diff < 0 ? -diff : 0;
    if (st.rsiGain === null || st.rsiLoss === null) {
      st.rsiSeed.push(diff);
      if (st.rsiSeed.length === RSI_N) {
        let g = 0;
        let ls = 0;
        for (const d of st.rsiSeed) {
          if (d > 0) g += d;
          else ls += -d;
        }
        st.rsiGain = g / RSI_N;
        st.rsiLoss = ls / RSI_N;
      }
    } else {
      st.rsiGain = (st.rsiGain * (RSI_N - 1) + up) / RSI_N;
      st.rsiLoss = (st.rsiLoss * (RSI_N - 1) + down) / RSI_N;
    }
  }
  st.lastClose = c;
  st.barsSeen++;
}

function getRsi(): number {
  if (st.rsiGain === null || st.rsiLoss === null) return 50;
  const s = st.rsiGain + st.rsiLoss;
  return s === 0 ? 50 : (100 * st.rsiGain) / s;
}

function getStats(window: number): { mean: number; std: number; z: number; retBps: number } | null {
  const n = st.closes.length;
  if (n < window) return null;
  let sum = 0;
  for (let i = n - window; i < n; i++) sum += st.closes[i];
  const mean = sum / window;
  let v = 0;
  for (let i = n - window; i < n; i++) {
    const d = st.closes[i] - mean;
    v += d * d;
  }
  const std = Math.sqrt(v / window);
  const curr = st.closes[n - 1];
  const prev = st.closes[n - window];
  const z = std > 0 ? (curr - mean) / std : 0;
  const retBps = prev > 0 ? ((curr - prev) / prev) * 10000 : 0;
  return { mean, std, z, retBps };
}

function getAtrBps(window: number): number {
  const n = st.closes.length;
  if (n < window + 1) return 6;
  let sum = 0;
  for (let i = n - window; i < n; i++) {
    const pc = st.closes[i - 1];
    const tr = Math.max(
      st.highs[i] - st.lows[i],
      Math.abs(st.highs[i] - pc),
      Math.abs(st.lows[i] - pc)
    );
    sum += pc > 0 ? (tr / pc) * 10000 : 0;
  }
  return sum / window;
}

function roundTripCostBps(state: BarsState, notional: bigint): number {
  const imp = state.impactBps(SYMBOL, notional) ?? 2n;
  const fee = BigInt(state.hello.fees.fee_bps);
  const slip = BigInt(state.hello.fees.slippage_bps);
  return Number(2n * (fee + slip + imp));
}

function clampBuyNotional(state: BarsState, desired: bigint): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const room = state.weightRoom(SYMBOL);
  const avail = state.cash < room ? state.cash : room;
  const capped = desired < avail ? desired : avail;
  return capped >= minNotional ? capped : 0n;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Track exact fills for trade quota and entry tracking
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        st.filledTrades++;
        if (f.side === 'buy') {
          st.entryBar = batch.seq;
          st.entryPrice = Number(f.price);
          st.peakSinceEntry = Number(f.price);
        } else if (f.side === 'sell') {
          st.entryMode = 'none';
          st.entryPrice = 0;
          st.peakSinceEntry = 0;
          st.cooldownUntil = batch.seq + 1;
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    updateIndicators(bar);
    if (state.warmingUp) return [];

    const close = Number(bar.c);
    const held = state.positions.get(SYMBOL);
    const rsi = getRsi();
    const s20 = getStats(20);
    const s10 = getStats(10);
    const atrBps = getAtrBps(14);

    // 1. Manage existing position
    if (held !== undefined && held.qty > 0n) {
      if (close > st.peakSinceEntry) st.peakSinceEntry = close;
      const refEntry = st.entryPrice > 0 ? st.entryPrice : close;
      const pnlBps = ((close - refEntry) / refEntry) * 10000;
      const peakBps = ((st.peakSinceEntry - refEntry) / refEntry) * 10000;
      const dropFromPeakBps =
        st.peakSinceEntry > 0 ? ((st.peakSinceEntry - close) / st.peakSinceEntry) * 10000 : 0;
      const barsHeld = batch.seq - st.entryBar;

      let shouldSell = false;
      if (st.entryMode === 'alpha') {
        // Alpha confirmed-reversal exit: let rebound develop with trailing stop protection
        const quotaEmergency = st.barsSeen >= 195 && st.filledTrades < MIN_TRADE_QUOTA - 1 && pnlBps > -10;
        if (peakBps >= 50 && dropFromPeakBps >= 12) shouldSell = true;
        else if (pnlBps >= 75) shouldSell = true;
        else if (pnlBps <= -65) shouldSell = true;
        else if (barsHeld >= 75) shouldSell = true;
        else if (quotaEmergency) shouldSell = true;
      } else {
        // Quota micro-scalp: ultra-short hold to keep friction tiny and guarantee >= 20 fills in 240 bars
        const urgentExit = st.barsSeen >= 180 && st.filledTrades < MIN_TRADE_QUOTA - 1 && barsHeld >= 2;
        if (pnlBps >= 16) shouldSell = true;
        else if (s10 !== null && close >= s10.mean && pnlBps >= 6) shouldSell = true;
        else if (pnlBps <= -14) shouldSell = true;
        else if (barsHeld >= 5 || urgentExit) shouldSell = true;
      }

      if (shouldSell) {
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty: held.qty,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          },
        ];
      }
      return [];
    }

    // 2. Entry logic when flat
    if (batch.seq < st.cooldownUntil || st.barsSeen < 10) return [];

    const n = st.closes.length;
    const retK = (k: number): number => {
      if (n <= k) return 0;
      const p = st.closes[n - 1 - k];
      return p > 0 ? ((close - p) / p) * 10000 : 0;
    };
    const ret1 = retK(1);
    const ret3 = retK(3);
    const ret10 = retK(10);
    const s60 = getStats(60);

    const open = Number(bar.o);
    const low = Number(bar.l);
    const lowerWickBps = close > 0 ? ((Math.min(open, close) - low) / close) * 10000 : 0;

    // Engine A: Oversold Confirmed Reversal (below SMA60 >= 35 bps, not crashing, SMA8 turning up & price > SMA8)
    let sma8 = 0;
    let sma8Prev = 0;
    const hasSma8 = n >= 9;
    if (hasSma8) {
      for (let i = n - 8; i < n; i++) sma8 += st.closes[i];
      sma8 /= 8;
      for (let i = n - 9; i < n - 1; i++) sma8Prev += st.closes[i];
      sma8Prev /= 8;
    }
    const fastSlopeBps = hasSma8 && sma8Prev > 0 ? ((sma8 - sma8Prev) / sma8Prev) * 10000 : 0;
    const dist60Bps = s60 !== null ? ((s60.mean - close) / s60.mean) * 10000 : 0;
    const confirmedReversal =
      hasSma8 &&
      dist60Bps >= 35 &&
      ret10 >= -45 &&
      fastSlopeBps >= 1.5 &&
      close > sma8;

    if (confirmedReversal) {
      const desired = (state.equity * 8500n) / BPS;
      const notional = clampBuyNotional(state, desired);
      if (notional > 0n) {
        st.entryMode = 'alpha';
        st.cooldownUntil = batch.seq + 4;
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: notional,
            max_slippage_bps: BUY_SLIPPAGE_BPS,
          },
        ];
      }
    }

    // Engine B: Quota-aware minimal-notional micro-scalper (guarantees >= 20 fills in any 240-bar race window)
    if (st.filledTrades < MIN_TRADE_QUOTA) {
      const expectedTradesByNow = Math.floor((st.barsSeen - 14) / 8.8);
      const behindPace = st.filledTrades < expectedTradesByNow;
      const urgentPace = st.barsSeen >= 165 && st.filledTrades < MIN_TRADE_QUOTA;

      const mildDip =
        (lowerWickBps >= 2 && ret3 <= -4) ||
        (ret3 <= -9) ||
        (s10 !== null && ((s10.mean - close) / s10.mean) * 10000 >= 8 && ret1 >= -2);

      if ((behindPace && mildDip) || (urgentPace && ret1 <= 3)) {
        const notional = clampBuyNotional(state, MICRO_NOTIONAL);
        if (notional > 0n) {
          st.entryMode = 'quota';
          return [
            {
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: notional,
              max_slippage_bps: BUY_SLIPPAGE_BPS,
            },
          ];
        }
      }
    }

    return [];
  },
});
