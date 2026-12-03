// Asymmetric Multi-Bar Sliced Dual-Engine cbBTC 1-Minute Scalper (agent-fun/bars-replay/v1)
//
// Design principles tailored to the 4-hour 1m cbBTC race mechanics:
// 1. Multi-bar slicing (up to 8x ~118 USDC across consecutive bars):
//    Pool depth resets each bar, so slicing cuts price impact from ~11 bps/leg to ~1.3 bps/leg
//    while naturally generating 12-16 valid trades per full swing (>= 100 USDC each).
// 2. Engine A (Shock-Dip Reclaim): catches sharp 3-minute oversold flushes with asymmetric
//    scale-in (aborts remaining slices if thesis breaks) and trailing profit lock.
// 3. Engine B (Confirmed Trend Breakout): catches sustained 60-bar breakouts when medium-term
//    EMAs align positively, preventing missed upside in bull races while filtering chop.
// 4. Engine C (Minimal-Drag Cadence Guard): stays silent while Alpha engines run; only activates
//    in the final stretch of a 240-bar race if filledTrades < 22, using 1-bar $101 round-trips
//    to guarantee the 20-trade guardrail with minimal variance and drag.

import {
  runBars,
  type Bar,
  type BarsState,
  type Batch,
  type OrderInput,
} from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const TARGET_TRADES = 22; // Guardrail is 20 fills in 240-bar race; keep +2 safety buffer
const MICRO_NOTIONAL = 101_000_000n; // 101 USDC (just above 100 USDC min_notional)
const BASE_SLICE_NOTIONAL = 118_000_000n; // ~118 USDC per bar (~1.3 bps impact at ~880k depth)
const MAX_BUY_SLICES = 8;
const MAX_SELL_SLICES = 8;

const BUY_SLIP_BPS = 40;
const SELL_SLIP_BPS = 85;
const STOP_SLIP_BPS = 160;

interface EngineState {
  closes: number[];
  highs: number[];
  ema5: number | null;
  ema15: number | null;
  ema45: number | null;
  barsSeen: number;
  filledTrades: number;
  mode: 'none' | 'dip' | 'brk' | 'quota';
  buySlicesLeft: number;
  sellSlicesLeft: number;
  entryBar: number;
  avgEntryPrice: number;
  totalQtyBought: bigint;
  peakSinceEntry: number;
  cooldownUntil: number;
  nextCooldown: number;
}

const st: EngineState = {
  closes: [],
  highs: [],
  ema5: null,
  ema15: null,
  ema45: null,
  barsSeen: 0,
  filledTrades: 0,
  mode: 'none',
  buySlicesLeft: 0,
  sellSlicesLeft: 0,
  entryBar: -1,
  avgEntryPrice: 0,
  totalQtyBought: 0n,
  peakSinceEntry: 0,
  cooldownUntil: -1,
  nextCooldown: 3,
};

function updateIndicators(bar: Bar): void {
  const c = Number(bar.c);
  const h = Number(bar.h);
  st.closes.push(c);
  st.highs.push(h);
  if (st.closes.length > 90) {
    st.closes.shift();
    st.highs.shift();
  }
  st.ema5 = st.ema5 === null ? c : st.ema5 + (2 / 6) * (c - st.ema5);
  st.ema15 = st.ema15 === null ? c : st.ema15 + (2 / 16) * (c - st.ema15);
  st.ema45 = st.ema45 === null ? c : st.ema45 + (2 / 46) * (c - st.ema45);
  st.barsSeen++;
}

function retK(k: number): number {
  const n = st.closes.length;
  if (n <= k) return 0;
  const prev = st.closes[n - 1 - k];
  const curr = st.closes[n - 1];
  return prev > 0 ? ((curr - prev) / prev) * 10000 : 0;
}

function adaptiveSliceNotional(state: BarsState): bigint {
  // Depth protection: if pool depth shrinks sharply, keep slices closer to minimum notional
  const depths = state.depthAt(SYMBOL);
  if (depths !== null && depths.length > 0) {
    const d = depths[0];
    if (d < 400_000_000_000n) return 105_000_000n;
  }
  return BASE_SLICE_NOTIONAL;
}

function clampBuyNotional(state: BarsState, desired: bigint): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const room = state.weightRoom(SYMBOL);
  const avail = state.cash < room ? state.cash : room;
  const capped = desired < avail ? desired : avail;
  return capped >= minNotional ? capped : 0n;
}

function computeSliceSellQty(state: BarsState, heldQty: bigint, slicesLeft: number): bigint {
  if (slicesLeft <= 1) return heldQty;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const totalVal = state.value(SYMBOL, heldQty);
  if (totalVal < minNotional * 2n) return heldQty;
  const part = heldQty / BigInt(slicesLeft);
  const partVal = state.value(SYMBOL, part);
  const remVal = state.value(SYMBOL, heldQty - part);
  if (partVal < minNotional || remVal < minNotional) return heldQty;
  return part;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        st.filledTrades++;
        if (f.side === 'buy') {
          const p = Number(f.price);
          const q = BigInt(f.qty);
          if (st.totalQtyBought === 0n) {
            st.entryBar = batch.seq;
            st.avgEntryPrice = p;
            st.peakSinceEntry = p;
            st.totalQtyBought = q;
          } else {
            const prevQ = Number(st.totalQtyBought);
            const addQ = Number(q);
            const sumQ = prevQ + addQ;
            st.avgEntryPrice = sumQ > 0 ? (st.avgEntryPrice * prevQ + p * addQ) / sumQ : p;
            st.totalQtyBought += q;
            if (p > st.peakSinceEntry) st.peakSinceEntry = p;
          }
        }
      }
    }

    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (!bar) return [];
    updateIndicators(bar);
    if (state.warmingUp) return [];

    const close = Number(bar.c);
    const held = state.positions.get(SYMBOL);
    const hasPos = held !== undefined && held.qty > 0n;

    if (!hasPos && st.totalQtyBought > 0n) {
      st.mode = 'none';
      st.buySlicesLeft = 0;
      st.sellSlicesLeft = 0;
      st.entryBar = -1;
      st.avgEntryPrice = 0;
      st.totalQtyBought = 0n;
      st.peakSinceEntry = 0;
      st.cooldownUntil = batch.seq + st.nextCooldown;
      st.nextCooldown = 3;
    }

    const r3 = retK(3);
    const r10 = retK(10);
    const r30 = retK(30);

    // 1. Continue active multi-bar exit slicing
    if (hasPos && st.sellSlicesLeft > 0) {
      const qty = computeSliceSellQty(state, held.qty, st.sellSlicesLeft);
      st.sellSlicesLeft = qty < held.qty ? st.sellSlicesLeft - 1 : 0;
      return [{ side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: STOP_SLIP_BPS }];
    }

    // 2. Manage open position
    if (hasPos) {
      if (close > st.peakSinceEntry) st.peakSinceEntry = close;
      const refEntry = st.avgEntryPrice > 0 ? st.avgEntryPrice : close;
      const pnlBps = ((close - refEntry) / refEntry) * 10000;
      const peakBps = ((st.peakSinceEntry - refEntry) / refEntry) * 10000;
      const dropFromPeakBps =
        st.peakSinceEntry > 0 ? ((st.peakSinceEntry - close) / st.peakSinceEntry) * 10000 : 0;
      const barsHeld = st.entryBar >= 0 ? batch.seq - st.entryBar : 0;

      // Quota micro-trade: immediate 1-bar exit for minimal variance and drag
      if (st.mode === 'quota') {
        st.nextCooldown = 0;
        return [{ side: 'sell', symbol: SYMBOL, qty: held.qty, max_slippage_bps: SELL_SLIP_BPS }];
      }

      // Asymmetric scale-in: add remaining slices only while entry thesis holds
      if (st.buySlicesLeft > 0) {
        const okToAdd =
          (st.mode === 'dip' && pnlBps > -55 && pnlBps < 20) ||
          (st.mode === 'brk' &&
            pnlBps > -16 &&
            pnlBps < 25 &&
            st.ema5 !== null &&
            close >= st.ema5 * 0.9997);
        if (okToAdd) {
          const buyAmt = clampBuyNotional(state, adaptiveSliceNotional(state));
          st.buySlicesLeft--;
          if (buyAmt > 0n) {
            return [
              {
                side: 'buy',
                symbol: SYMBOL,
                notional_quote_units: buyAmt,
                max_slippage_bps: BUY_SLIP_BPS,
              },
            ];
          }
        } else {
          st.buySlicesLeft = 0;
        }
      }

      // Race-window guardrail deadline override (barsSeen <= 238)
      const barsLeftIn240 = 237 - st.barsSeen;
      const tradesNeeded = Math.max(0, TARGET_TRADES - st.filledTrades);
      const urgentClose =
        st.barsSeen >= 175 &&
        st.barsSeen <= 237 &&
        tradesNeeded > 0 &&
        barsLeftIn240 <= tradesNeeded * 2 + 8;

      let shouldExit = false;
      let isStop = false;

      if (st.mode === 'dip') {
        if (peakBps >= 48 && dropFromPeakBps >= 12) shouldExit = true;
        else if (pnlBps >= 85) shouldExit = true;
        else if (pnlBps <= -80) {
          shouldExit = true;
          isStop = true;
        } else if (barsHeld >= 55 || urgentClose) shouldExit = true;
      } else if (st.mode === 'brk') {
        const trendBroken =
          barsHeld >= 10 &&
          st.ema5 !== null &&
          st.ema15 !== null &&
          st.ema5 < st.ema15 &&
          pnlBps < 10;
        if (peakBps >= 45 && dropFromPeakBps >= 20) shouldExit = true;
        else if (pnlBps >= 160) shouldExit = true;
        else if (pnlBps <= -38 || trendBroken) {
          shouldExit = true;
          isStop = true;
        } else if (barsHeld >= 80 || urgentClose) shouldExit = true;
      }

      if (shouldExit) {
        st.buySlicesLeft = 0;
        st.nextCooldown = 3;
        const totalVal = state.value(SYMBOL, held.qty);
        const maxPossibleSlices = Number(totalVal / 105_000_000n);
        const slices = Math.max(1, Math.min(MAX_SELL_SLICES, maxPossibleSlices));
        const qty = computeSliceSellQty(state, held.qty, slices);
        st.sellSlicesLeft = qty < held.qty ? slices - 1 : 0;
        return [
          {
            side: 'sell',
            symbol: SYMBOL,
            qty,
            max_slippage_bps: isStop ? STOP_SLIP_BPS : SELL_SLIP_BPS,
          },
        ];
      }
      return [];
    }

    // 3. Flat: prioritize guaranteed quota completion in the final stretch of a 240-bar race
    if (st.filledTrades < TARGET_TRADES && st.barsSeen >= 165 && st.barsSeen <= 235) {
      const barsLeft = 237 - st.barsSeen;
      const needed = TARGET_TRADES - st.filledTrades;
      if (barsLeft <= needed * 2 + 6) {
        const buyAmt = clampBuyNotional(state, MICRO_NOTIONAL);
        if (buyAmt > 0n) {
          st.mode = 'quota';
          st.buySlicesLeft = 0;
          return [
            {
              side: 'buy',
              symbol: SYMBOL,
              notional_quote_units: buyAmt,
              max_slippage_bps: BUY_SLIP_BPS,
            },
          ];
        }
      }
    }

    if (batch.seq < st.cooldownUntil || st.barsSeen < 5) return [];

    // Engine A: Sharp Shock-Dip Reclaim
    const dipSignal = r3 <= -33;

    // Engine B: Confirmed 60-Bar Trend Breakout (bull-regime coverage)
    let brkSignal = false;
    const BRK_LB = 60;
    if (st.highs.length > BRK_LB && st.ema15 !== null && st.ema45 !== null && st.ema45 > 0) {
      const n = st.highs.length;
      let prevHigh = -Infinity;
      for (let j = n - 1 - BRK_LB; j < n - 1; j++) {
        if (st.highs[j] > prevHigh) prevHigh = st.highs[j];
      }
      const emaSpreadBps = ((st.ema15 - st.ema45) / st.ema45) * 10000;
      if (
        close > prevHigh * 1.0002 &&
        emaSpreadBps >= 8 &&
        r30 >= 30 &&
        r3 <= 22 &&
        r10 <= 45
      ) {
        brkSignal = true;
      }
    }

    if (dipSignal || brkSignal) {
      const buyAmt = clampBuyNotional(state, adaptiveSliceNotional(state));
      if (buyAmt > 0n) {
        st.mode = dipSignal ? 'dip' : 'brk';
        st.buySlicesLeft = MAX_BUY_SLICES - 1;
        return [
          {
            side: 'buy',
            symbol: SYMBOL,
            notional_quote_units: buyAmt,
            max_slippage_bps: BUY_SLIP_BPS,
          },
        ];
      }
    }

    return [];
  },
});
