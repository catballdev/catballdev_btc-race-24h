// Trend-following with volatility-aware sizing and strict risk control.
// Uses EMA crossover (8/21) for entry signals, RSI(14) for momentum confirmation,
// ATR-based volatility for position sizing, and multi-condition exits.

import { BPS, runBars, type BarsState, type Bar, type BuyInput, type SellInput, type HelloSymbol } from './vendor/makefun-bars.ts';
import { writeFileSync, appendFileSync } from 'node:fs';

// EMA spans - match baseline
const FAST_EMA = 8;
const SLOW_EMA = 21;

// RSI
const RSI_PERIOD = 14;

// ATR for volatility tracking
const ATR_PERIOD = 14;

// Risk controls - tuned for this market
const STOP_LOSS_BPS = 500; // 5% stop loss from entry
const MAX_HOLD_BARS = 120; // max holding time (2 hours)
const TAKE_PROFIT_BPS = 500; // 5% take profit
const COOLDOWN_BARS = 1; // minimal cooldown

// Trailing stop: 3% from best price after minimum hold
const TRAILING_STOP_BPS = 300; // 3% trailing from best price
const MIN_BARS_FOR_TRAILING = 3; // don't apply trailing before this many bars

// Entry filtering - lower threshold to catch more moves
const MIN_EMA_GAP_AT_ENTRY = 30; // minimum EMA gap at entry (raw price units)

// RSI thresholds
const RSI_OVERBOUGHT = 80; // don't enter if overbought
const RSI_MIN_BULLISH = 30; // require RSI > 30 for bullish momentum

const MAX_SLIPPAGE_BPS = 100;

// Per-symbol state
interface EmaState {
  span: number;
  warm: number[];
  value: number | null;
}

interface PositionState {
  // Price history for indicators
  closes: number[];
  highs: number[];
  lows: number[];
  
  // EMAs - use proper SMA initialization
  fastEma: EmaState;
  slowEma: EmaState;
  
  // RSI tracking - Wilder's method with initial accumulation
  rsi: number | null;
  prevClose: number | null;
  rsiGainSum: number;
  rsiLossSum: number;
  rsiCount: number;
  avgGain: number;
  avgLoss: number;
  
  // ATR
  atr: number | null;
  atrPeriodValues: number[];
  
  // Entry tracking
  entryBar: number | null;
  entryPrice: number | null;
  bestPrice: number | null;
  stopLossTriggered: boolean;
  lastExitBar: number | null;
  // Cross-down signal for exit
  crossDownSignal: boolean;
}

const symbolState = new Map<string, PositionState>();

function getOrCreateState(symbol: string): PositionState {
  let s = symbolState.get(symbol);
  if (!s) {
    s = {
      closes: [], highs: [], lows: [],
      fastEma: { span: FAST_EMA, warm: [], value: null },
      slowEma: { span: SLOW_EMA, warm: [], value: null },
      rsi: null,
      prevClose: null,
      rsiGainSum: 0,
      rsiLossSum: 0,
      rsiCount: 0,
      avgGain: 0,
      avgLoss: 0,
      atr: null, atrPeriodValues: [],
      entryBar: null,
      entryPrice: null,
      bestPrice: null,
      stopLossTriggered: false,
      lastExitBar: null,
      crossDownSignal: false,
    };
    symbolState.set(symbol, s);
  }
  return s;
}

// Update EMA with proper SMA initialization
function updateEma(ema: EmaState, close: number): number | null {
  if (ema.value !== null) {
    ema.value += (2 / (ema.span + 1)) * (close - ema.value);
    return ema.value;
  }
  ema.warm.push(close);
  if (ema.warm.length === ema.span) {
    ema.value = ema.warm.reduce((a, x) => a + x, 0) / ema.span;
    return ema.value;
  }
  return null;
}

// Update RSI using Wilder's method
function updateRsi(state: PositionState, close: number): number | null {
  if (state.prevClose === null) {
    state.prevClose = close;
    return null;
  }
  
  const change = close - state.prevClose;
  const up = change > 0 ? change : 0;
  const down = change < 0 ? -change : 0;
  
  // Accumulation phase: collect first RSI_PERIOD changes
  if (state.rsiCount < RSI_PERIOD) {
    state.rsiGainSum += up;
    state.rsiLossSum += down;
    state.rsiCount++;
    
    if (state.rsiCount >= RSI_PERIOD) {
      // Initialize average gain/loss with simple average of first period
      state.avgGain = state.rsiGainSum / RSI_PERIOD;
      state.avgLoss = state.rsiLossSum / RSI_PERIOD;
      const moved = state.avgGain + state.avgLoss;
      state.rsi = moved === 0 ? 50 : (100 * state.avgGain) / moved;
      // Reset counters for Wilder's smoothing
      state.rsiGainSum = 0;
      state.rsiLossSum = 0;
      state.rsiCount = 0;
    }
    state.prevClose = close;
    return state.rsi;
  }
  
  // Wilder's smoothing after initialization
  state.avgGain = state.avgGain * ((RSI_PERIOD - 1) / RSI_PERIOD) + up * (1 / RSI_PERIOD);
  state.avgLoss = state.avgLoss * ((RSI_PERIOD - 1) / RSI_PERIOD) + down * (1 / RSI_PERIOD);
  const moved = state.avgGain + state.avgLoss;
  state.rsi = moved === 0 ? 50 : (100 * state.avgGain) / moved;
  state.prevClose = close;
  
  return state.rsi;
}

// Update ATR using Close Range ATR (simplified: |high - low|)
function updateAtr(state: PositionState, high: number, low: number): number | null {
  const tr = high - low;
  state.atrPeriodValues.push(tr);
  if (state.atrPeriodValues.length > ATR_PERIOD) {
    state.atrPeriodValues.shift();
  }
  if (state.atrPeriodValues.length >= ATR_PERIOD) {
    state.atr = state.atrPeriodValues.reduce((a, b) => a + b, 0) / state.atrPeriodValues.length;
  }
  return state.atr;
}

// Calculate position size - $100-200 trade in quote units
function calculatePositionSize(
  state: BarsState, 
  symbol: string,
  cash: bigint,
  atr: number | null
): bigint {
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  
  // Get the close price and symbol info
  const closePrice = state.close(symbol);
  const symInfo = state.symbols.get(symbol);
  const priceScale = symInfo?.price_scale ?? 5;
  const closeFloat = closePrice !== null ? Number(closePrice) / Math.pow(10, priceScale) : 0;
  
  // We want $100-200 USD equivalent
  // USDC has 6 decimals, so $150 = 150 * 10^6 = 150000000 raw units
  let targetAmount = BigInt(150000000); // $150 base
  
  // Volatility adjustment
  if (closeFloat > 0 && atr !== null && atr > 0) {
    // Volatility factor: reduce size when ATR is higher relative to price
    const volFactor = Math.min(1.0, Math.max(0.6, 1.0 - (atr / closeFloat)));
    const numTargetAmount = Number(targetAmount);
    targetAmount = BigInt(Math.max(100000000, Math.floor(numTargetAmount * volFactor)));
  }
  
  // Cap at available cash (use 90% of cash)
  const usableCash = cash * 90n / 100n;
  if (targetAmount > usableCash) {
    targetAmount = usableCash;
  }
  
  // Ensure minimum
  if (targetAmount < minNotional) {
    targetAmount = minNotional;
  }
  
  return targetAmount;
}

const LOG_FILE = '/tmp/bot_debug.log';

// Clear log file on start
try { writeFileSync(LOG_FILE, ''); } catch {}

function log(msg: string) {
  appendFileSync(LOG_FILE, msg + '\n');
}

let firstBatch = true;

await runBars({
  onHello(state: BarsState) {
    log(`HELLO: warmupBars=${state.warmupBars}, symbols=${state.hello.symbols.map((s: HelloSymbol) => s.symbol).join(',')}, cash=${state.cash}, caps=${JSON.stringify(state.hello.caps)}`);
  },
  onBatch(state: BarsState, batch: { seq: number; t: number; bars: Bar[] }) {
    const symbols = state.hello.symbols.map((s: HelloSymbol) => s.symbol).sort();
    const symbol = symbols[0];
    const posState = getOrCreateState(symbol);
    const closePrice = state.close(symbol);
    
    if (closePrice === null) return [];
    
    // Get the latest bar data
    const latestBar = state.latest.get(symbol);
    if (!latestBar) return [];
    
    const c = Number(latestBar.c);
    const h = Number(latestBar.h);
    const l = Number(latestBar.l);
    const barSeq = batch.seq;
    const symInfo = state.symbols.get(symbol);
    const priceScale = symInfo?.price_scale ?? 5;
    
    if (firstBatch) {
      log(`First batch: seq=${barSeq}, warmingUp=${state.warmingUp}, warmupBars=${state.warmupBars}`);
      firstBatch = false;
    }
    
    // Track previous gap BEFORE updating EMAs (for cross detection)
    const prevFast = posState.fastEma.value;
    const prevSlow = posState.slowEma.value;
    const prevGap = (prevFast !== null && prevSlow !== null) ? prevFast - prevSlow : null;
    
    // Update indicators
    updateEma(posState.fastEma, c);
    updateEma(posState.slowEma, c);
    updateRsi(posState, c);
    updateAtr(posState, h, l);
    
    const rsi = posState.rsi;
    const fastEma = posState.fastEma.value;
    const slowEma = posState.slowEma.value;
    const atr = posState.atr;
    const currGap = (fastEma !== null && slowEma !== null) ? fastEma - slowEma : null;
    
    const hasEnoughRsi = rsi !== null;
    const hasEnoughEma = fastEma !== null && slowEma !== null;
    const hasEnoughAtr = atr !== null;
    
    // Check for cross-down signal (fast EMA crosses below slow EMA)
    // This is our exit signal - similar to the baseline ema-cross strategy
    if (currGap !== null && prevGap !== null) {
      const isCrossDown = currGap < 0 && prevGap >= 0;
      posState.crossDownSignal = isCrossDown;
      if (isCrossDown) {
        log(`CROSS DOWN detected at bar ${barSeq}: prevGap=${prevGap.toFixed(4)}, currGap=${currGap.toFixed(4)}`);
      }
    }
    
    // Debug first 50 bars and every 100th
    if (barSeq < 50 || barSeq % 100 === 0) {
      log(`bar ${barSeq}: fastEma=${fastEma?.toFixed(2)}, slowEma=${slowEma?.toFixed(2)}, rsi=${rsi?.toFixed(2)}, atr=${atr?.toFixed(2)}, prevGap=${prevGap?.toFixed(4)}, currGap=${currGap?.toFixed(4)}, crossDown=${posState.crossDownSignal}`);
    }
    
    const orders: (BuyInput | SellInput)[] = [];
    const held = state.positions.get(symbol);
    const cooldown = posState.lastExitBar !== null && (barSeq - posState.lastExitBar) < COOLDOWN_BARS;
    
    // Track entry details from fills in previous batch
    const filledOrders = batch.fills.filter(f => f.status === 'filled');
    for (const fill of filledOrders) {
      if (fill.symbol === symbol) {
        const scale = symInfo !== undefined ? symInfo.price_scale : 5;
        if (fill.side === 'buy') {
          posState.entryBar = barSeq;
          posState.entryPrice = Number(fill.price) / Math.pow(10, scale);
          posState.bestPrice = posState.entryPrice;
          posState.stopLossTriggered = false;
          log(`FILL BUY at bar ${barSeq}: price=${posState.entryPrice}`);
        } else if (fill.side === 'sell') {
          posState.stopLossTriggered = false;
          posState.entryBar = null;
          posState.entryPrice = null;
          posState.bestPrice = null;
          log(`FILL SELL at bar ${barSeq}`);
        }
      }
    }
    
    // Skip if warming up
    if (state.warmingUp) {
      if (barSeq < 5 || barSeq % 100 === 0) {
        log(`WARMING UP at bar ${barSeq}, skipping trades`);
      }
      return [];
    }
    
    if (held !== undefined) {
      // We hold a position - check for exits
      // Update best price for trailing stop using scaled float
      const closeFloat = c / Math.pow(10, priceScale);
      const currentBest = posState.bestPrice ?? closeFloat;
      const newBest = Math.max(currentBest, closeFloat);
      posState.bestPrice = newBest;
      
      // Check exit conditions
      const entryFloat = posState.entryPrice;
      if (entryFloat !== null) {
        let exitReason = null;
        const barsHeld = posState.entryBar !== null ? barSeq - posState.entryBar : 0;
        
        // Trailing stop: 3% from best price (only after minimum hold time)
        // Check this FIRST to trail from peaks
        if (barsHeld >= MIN_BARS_FOR_TRAILING && posState.bestPrice !== null) {
          const trailThresh = posState.bestPrice * (1 - TRAILING_STOP_BPS / 10000);
          if (closeFloat <= trailThresh) {
            exitReason = 'trailing';
          }
        }
        
        // Stop loss: -5% from entry (only if trailing hasn't triggered)
        if (!exitReason) {
          const stopThresh = entryFloat * (1 - STOP_LOSS_BPS / 10000);
          if (closeFloat <= stopThresh) {
            exitReason = 'stop';
          }
        }
        
        // Take profit: +5% from entry
        if (!exitReason && closeFloat >= entryFloat * (1 + TAKE_PROFIT_BPS / 10000)) {
          exitReason = 'takeprofit';
        }
        
        // EMA cross-down signal (fast crosses below slow)
        if (!exitReason && posState.crossDownSignal) {
          exitReason = 'cross-down';
        }
        
        // Max holding time
        if (!exitReason && barsHeld >= MAX_HOLD_BARS) {
          exitReason = 'time';
        }
        
        if (exitReason) {
          orders.push({
            side: 'sell',
            symbol,
            qty: held.qty,
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
          posState.lastExitBar = barSeq;
          log(`SELL ORDER at bar ${barSeq}: reason=${exitReason}, barsHeld=${barsHeld}, entryPrice=${entryFloat?.toFixed(2)}, closeFloat=${closeFloat.toFixed(2)}, bestPrice=${posState.bestPrice?.toFixed(2)}`);
        }
      }
    } else {
      // No position - check for entry conditions
      if (posState.lastExitBar !== null && barSeq - posState.lastExitBar >= COOLDOWN_BARS) {
        posState.lastExitBar = null;
      }
      
      // Reset cross-down signal after cooldown
      posState.crossDownSignal = false;
      
      // Entry conditions: EMA cross + RSI confirmation + minimum EMA gap
      // Cross up: currGap > 0 && prevGap <= 0 (fast crosses above slow)
      // Require RSI > 30 for bullish momentum (but not overbought)
      // Require minimum EMA gap for trend strength
      if (hasEnoughEma && hasEnoughRsi && hasEnoughAtr && prevGap !== null && currGap !== null) {
        const isCrossUp = currGap > 0 && prevGap <= 0 && rsi! < RSI_OVERBOUGHT && rsi! > RSI_MIN_BULLISH && Math.abs(currGap) > MIN_EMA_GAP_AT_ENTRY;
        
        if (isCrossUp && !cooldown) {
          const size = calculatePositionSize(state, symbol, state.cash, atr);
          if (size >= BigInt(state.hello.fees.min_notional_quote_units)) {
            orders.push({
              side: 'buy',
              symbol,
              notional_quote_units: size,
              max_slippage_bps: MAX_SLIPPAGE_BPS,
            });
            log(`BUY ORDER at bar ${barSeq}: size=${size}, fast=${fastEma?.toFixed(2)}, slow=${slowEma?.toFixed(2)}, rsi=${rsi?.toFixed(2)}, gap=${currGap?.toFixed(2)}`);
          }
        }
      }
    }
    
    return orders;
  },
});