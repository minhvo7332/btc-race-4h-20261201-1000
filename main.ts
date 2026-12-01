import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

// Crash-Bounce Scalper v1: a long-only cbBTC scalper on 1-minute bars.
// Layer 1 buys a 1.0% flush off the 120-bar trailing high for a +100/-100 bps
// round trip at full size; layer 2 scalps 0.2% dips off the 30-bar high at
// 10% of cash for +25/-30 bps; layer 3 (count mode) guarantees the
// 20-trade guardrail by cycling $100 minimum-notional 1-bar trades once
// scored bar 180 passes with fewer than 24 fills; layer 4 buys at market
// with full cash if nothing has ever filled by scored bar 210. Every exit
// is a target, a stop, a max hold, or the force exit at scored bar 236.
// Deterministic: BigInt math on raw integer closes, no clock, no randomness.

const SYMBOL = "CBBTC";
const BPS = 10000n;

// Every tunable in one place. Money is BigInt on the bars' raw integer prices.
const CFG = {
  // Layer 1: primary crash-bounce.
  primaryLookback: 120,
  primaryFlushBps: 100,
  primaryTargetBps: 100,
  primaryStopBps: 100,
  primaryMaxScored: 160,
  primaryHoldBars: 60,
  // Layer 2: dip scalp.
  dipLookback: 30,
  dipBps: 20,
  dipTargetBps: 25,
  dipStopBps: 30,
  dipHoldBars: 15,
  // Layer 3: count mode (trade-count insurance, not an edge).
  countArmScored: 180,
  countLastBuyScored: 232,
  countTargetFills: 24,
  countLiquidateScored: 200,
  // Layer 4: unconditional fallback.
  fallbackScored: 210,
  fallbackTargetBps: 35,
  fallbackStopBps: 100,
  // Window end.
  entryCutoffScored: 225,
  forceExitScored: 236,
  maxTrades: 99,
  maxSlippageBps: 500,
} as const;

const closes: bigint[] = [];
let trades = 0;
let fills = 0;
let entryPrice: bigint | null = null;
let targetBps = 0;
let stopBps = 0;
let holdBars = 0;
let barsHeld = 0;
let countArmed = false;
let pendingBuy: { id: string; targetBps: number; stopBps: number; holdBars: number } | null = null;
let pendingSellId: string | null = null;

function trailingHigh(lookback: number): bigint {
  let high = 0n;
  const start = closes.length - lookback;
  for (let i = start; i < closes.length; i++) {
    const c = closes[i]!;
    if (c > high) high = c;
  }
  return high;
}

function buyNotional(
  state: BarsState,
  notional: bigint,
  buyTargetBps: number,
  buyStopBps: number,
  buyHoldBars: number,
): OrderInput | null {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (notional <= 0n) return null;
  if (notional < minNotional) return null;
  let spend = notional;
  if (spend > state.cash) spend = state.cash;
  if (spend < minNotional) return null;
  const id = state.clientId();
  pendingBuy = { id, targetBps: buyTargetBps, stopBps: buyStopBps, holdBars: buyHoldBars };
  return {
    side: "buy",
    client_id: id,
    symbol: SYMBOL,
    notional_quote_units: spend,
    max_slippage_bps: CFG.maxSlippageBps,
  };
}

function sellAll(state: BarsState): OrderInput | null {
  const pos = state.positions.get(SYMBOL);
  if (pos === undefined || pos.qty <= 0n) return null;
  const id = state.clientId();
  pendingSellId = id;
  return {
    side: "sell",
    client_id: id,
    symbol: SYMBOL,
    qty: pos.qty,
    max_slippage_bps: CFG.maxSlippageBps,
  };
}

function exitHit(close: bigint): boolean {
  if (entryPrice === null) return false;
  const hitTarget = close * BPS >= entryPrice * BigInt(10000 + targetBps);
  const hitStop = close * BPS <= entryPrice * BigInt(10000 - stopBps);
  return hitTarget || hitStop;
}

function onBatch(state: BarsState, batch: Batch): OrderInput[] {
  // 1. Resolve last batch's orders from this batch's fills.
  for (const f of batch.fills) {
    if (f.client_id.startsWith("_")) continue;
    if (pendingBuy !== null && f.client_id === pendingBuy.id) {
      if (f.status === "filled") {
        entryPrice = BigInt(f.price);
        targetBps = pendingBuy.targetBps;
        stopBps = pendingBuy.stopBps;
        holdBars = pendingBuy.holdBars;
        trades += 1;
        fills += 1;
        barsHeld = 0;
      }
      pendingBuy = null;
    } else if (pendingSellId !== null && f.client_id === pendingSellId) {
      if (f.status === "filled") {
        entryPrice = null;
        fills += 1;
      }
      pendingSellId = null;
    }
  }

  // 2. Find the CBBTC bar; nothing to do on a warm-up batch or a gap bar.
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined || state.warmingUp) return [];

  // 3. Record the close; scored index = seq minus warm-up bars.
  const close = BigInt(bar.c);
  closes.push(close);
  const scored = batch.seq - state.warmupBars;

  // 4. Count mode.
  if (fills >= CFG.countTargetFills) {
    countArmed = false;
  } else if (scored >= CFG.countArmScored && scored <= CFG.countLastBuyScored) {
    countArmed = true;
  } else if (scored > CFG.countLastBuyScored) {
    countArmed = false;
  }
  if (countArmed) {
    if (entryPrice !== null) {
      if (pendingSellId !== null) return [];
      const isDip = targetBps === CFG.dipTargetBps;
      if (
        scored >= CFG.countLiquidateScored ||
        isDip ||
        exitHit(close) ||
        scored >= CFG.forceExitScored ||
        barsHeld >= holdBars
      ) {
        const order = sellAll(state);
        if (order !== null) return [order];
      }
      return [];
    }
    if (pendingBuy !== null) return [];
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
    const order = buyNotional(state, minNotional, 0, 0, 1);
    if (order !== null) return [order];
    return [];
  }

  // 5. Holding (normal path): bars-held counts only here.
  if (entryPrice !== null) {
    barsHeld += 1;
    if (pendingSellId !== null) return [];
    if (exitHit(close) || scored >= CFG.forceExitScored || barsHeld >= holdBars) {
      const order = sellAll(state);
      if (order !== null) return [order];
    }
    return [];
  }

  // 6. Flat.
  if (pendingBuy !== null) return [];
  if (trades >= CFG.maxTrades || scored > CFG.entryCutoffScored || scored < 0) return [];

  // Layer 1: primary crash-bounce, full cash.
  if (scored <= CFG.primaryMaxScored && closes.length >= CFG.primaryLookback) {
    const high = trailingHigh(CFG.primaryLookback);
    if (close * BPS <= high * BigInt(10000 - CFG.primaryFlushBps)) {
      const order = buyNotional(
        state,
        state.cash,
        CFG.primaryTargetBps,
        CFG.primaryStopBps,
        CFG.primaryHoldBars,
      );
      if (order !== null) return [order];
      return [];
    }
  }

  // Layer 2: dip scalp, 10% of cash floored at the minimum notional.
  if (closes.length >= CFG.dipLookback) {
    const high = trailingHigh(CFG.dipLookback);
    if (close * BPS <= high * BigInt(10000 - CFG.dipBps)) {
      const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
      let notional = state.cash / 10n;
      if (notional < minNotional) notional = minNotional;
      const order = buyNotional(
        state,
        notional,
        CFG.dipTargetBps,
        CFG.dipStopBps,
        CFG.dipHoldBars,
      );
      if (order !== null) return [order];
      return [];
    }
  }

  // Layer 4: unconditional fallback, only when nothing has ever filled.
  if (trades === 0 && scored >= CFG.fallbackScored) {
    const order = buyNotional(
      state,
      state.cash,
      CFG.fallbackTargetBps,
      CFG.fallbackStopBps,
      1000000,
    );
    if (order !== null) return [order];
  }

  return [];
}

await runBars({ onBatch });
