// DEFI SCANNER V2 strategy primitives.
// Inputs must be chronological, closed OHLCV candles. No look-ahead is permitted.

export const STRATEGY_CONFIG = Object.freeze({
  emaFast: 20,
  emaSlow: 50,
  rsiPeriod: 14,
  donchianPeriod: 20,
  atrPeriod: 14,
  bollingerPeriod: 20,
  bollingerStdDev: 2,
  volumePeriod: 20,
  volumeMultiplier: 1.5,
  rsiLongMin: 50,
  rsiLongMax: 68,
  rsiShortMin: 32,
  rsiShortMax: 50,
  atrStopMultiplier: 2,
  atrTargetMultiplier: 3
});

function validNumber(x) {
  return Number.isFinite(Number(x));
}

function validateCandles(candles, minimum, label) {
  if (!Array.isArray(candles) || candles.length < minimum) {
    throw new Error(label + ": insufficient candle history, need " + minimum);
  }
  let previousTime = null;
  for (const c of candles) {
    if (!c || !["open", "high", "low", "close", "volume"].every(k => validNumber(c[k]))) {
      throw new Error(label + ": invalid OHLCV candle");
    }
    if (Number(c.high) < Number(c.low) ||
        Number(c.high) < Math.max(Number(c.open), Number(c.close)) ||
        Number(c.low) > Math.min(Number(c.open), Number(c.close)) ||
        Number(c.volume) < 0 ||
        Number(c.open) <= 0 || Number(c.close) <= 0 || Number(c.low) <= 0) {
      throw new Error(label + ": inconsistent OHLCV candle");
    }
    if (c.time !== undefined) {
      const time = Number(c.time);
      if (!Number.isFinite(time) || (previousTime !== null && time <= previousTime)) {
        throw new Error(label + ": candle timestamps must be strictly increasing");
      }
      previousTime = time;
    }
  }
}

export function ema(values, period) {
  if (!Array.isArray(values) || values.length < period || period < 1) return null;
  const k = 2 / (period + 1);
  let result = values.slice(0, period).reduce((a, b) => a + Number(b), 0) / period;
  for (let i = period; i < values.length; i++) result = Number(values[i]) * k + result * (1 - k);
  return result;
}

export function rsi(values, period = 14) {
  if (!Array.isArray(values) || values.length <= period) return null;
  let gains = 0, losses = 0;
  for (let i = 1; i <= period; i++) {
    const delta = Number(values[i]) - Number(values[i - 1]);
    if (delta > 0) gains += delta;
    else losses -= delta;
  }
  let avgGain = gains / period, avgLoss = losses / period;
  for (let i = period + 1; i < values.length; i++) {
    const delta = Number(values[i]) - Number(values[i - 1]);
    avgGain = (avgGain * (period - 1) + Math.max(delta, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-delta, 0)) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  if (avgGain === 0) return 0;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

export function bollinger(values, period = 20, multiplier = 2) {
  if (!Array.isArray(values) || values.length < period) return null;
  const window = values.slice(-period).map(Number);
  const middle = window.reduce((a, b) => a + b, 0) / period;
  const variance = window.reduce((sum, value) => sum + (value - middle) ** 2, 0) / period;
  const deviation = Math.sqrt(variance);
  return {
    middle,
    upper: middle + multiplier * deviation,
    lower: middle - multiplier * deviation,
    widthPct: middle === 0 ? null : ((4 * deviation) / middle) * 100
  };
}

export function atr(candles, period = 14) {
  if (!Array.isArray(candles) || candles.length <= period) return null;
  const ranges = [];
  for (let i = 1; i < candles.length; i++) {
    const current = candles[i], previous = candles[i - 1];
    ranges.push(Math.max(
      Number(current.high) - Number(current.low),
      Math.abs(Number(current.high) - Number(previous.close)),
      Math.abs(Number(current.low) - Number(previous.close))
    ));
  }
  let value = ranges.slice(0, period).reduce((a, b) => a + b, 0) / period;
  for (let i = period; i < ranges.length; i++) value = (value * (period - 1) + ranges[i]) / period;
  return value;
}

export function donchian(candles, period = 20, excludeLast = true) {
  const end = excludeLast ? candles.length - 1 : candles.length;
  const window = candles.slice(Math.max(0, end - period), end);
  if (window.length < period) return null;
  return {
    upper: Math.max(...window.map(c => Number(c.high))),
    lower: Math.min(...window.map(c => Number(c.low)))
  };
}

export function calculateIndicators(candles, config = STRATEGY_CONFIG) {
  const required = Math.max(config.emaSlow, config.rsiPeriod + 1,
    config.donchianPeriod + 1, config.atrPeriod + 1,
    config.bollingerPeriod, config.volumePeriod + 1);
  validateCandles(candles, required, "10m");
  const closes = candles.map(c => Number(c.close));
  const last = candles[candles.length - 1];
  const previous = candles.slice(0, -1);
  const bands = bollinger(closes, config.bollingerPeriod, config.bollingerStdDev);
  const previousBands = bollinger(closes.slice(0, -1), config.bollingerPeriod, config.bollingerStdDev);
  const channel = donchian(candles, config.donchianPeriod, true);
  const volumeWindow = previous.slice(-config.volumePeriod);
  const averageVolume = volumeWindow.reduce((sum, c) => sum + Number(c.volume), 0) / volumeWindow.length;
  return {
    close: Number(last.close),
    ema20: ema(closes, config.emaFast),
    ema50: ema(closes, config.emaSlow),
    rsi14: rsi(closes, config.rsiPeriod),
    atr14: atr(candles, config.atrPeriod),
    donchianUpper: channel.upper,
    donchianLower: channel.lower,
    bollinger: bands,
    previousBollingerWidthPct: previousBands?.widthPct ?? null,
    averageVolume20: averageVolume,
    volumeRatio: averageVolume > 0 ? Number(last.volume) / averageVolume : null
  };
}

export function aggregateCandles(candles, sourceSeconds = 600, targetSeconds = 1800) {
  if (!Array.isArray(candles) || !Number.isInteger(sourceSeconds) ||
      !Number.isInteger(targetSeconds) || sourceSeconds <= 0 ||
      targetSeconds <= sourceSeconds || targetSeconds % sourceSeconds !== 0) {
    throw new Error("Invalid candle aggregation parameters");
  }
  const ratio = targetSeconds / sourceSeconds;
  const byTime = new Map();
  for (const candle of candles) {
    const time = Number(candle.time);
    if (!Number.isFinite(time) || time % sourceSeconds !== 0) continue;
    if (!byTime.has(time)) byTime.set(time, candle);
  }
  const ordered = [...byTime.entries()].sort((a,b)=>a[0]-b[0]);
  const result = [];
  let group = [];
  for (const [time, candle] of ordered) {
    if (group.length && time !== Number(group[group.length-1].time) + sourceSeconds) {
      group = [];
    }
    group.push({ ...candle, time });
    if (group.length === ratio) {
      const first = group[0], last = group[group.length-1];
      result.push({
        time: Number(first.time),
        open: Number(first.open),
        high: Math.max(...group.map(x=>Number(x.high))),
        low: Math.min(...group.map(x=>Number(x.low))),
        close: Number(last.close),
        volume: group.reduce((sum,x)=>sum+Number(x.volume),0)
      });
      group = [];
    }
  }
  return result;
}

export function diagnoseAggregation(candles, sourceSeconds = 600, targetSeconds = 1800) {
  if (!Array.isArray(candles) || sourceSeconds <= 0 || targetSeconds <= sourceSeconds ||
      targetSeconds % sourceSeconds !== 0) throw new Error("Invalid aggregation diagnostic parameters");
  const times = candles.map(c=>Number(c.time)).filter(Number.isFinite).sort((a,b)=>a-b);
  const unique = [...new Set(times)];
  const aligned = unique.filter(t=>t%sourceSeconds===0);
  const ratio = targetSeconds/sourceSeconds;
  let complete = 0, incomplete = 0, run = 0, gaps = 0;
  let previous = null;
  for (const time of aligned) {
    if (previous !== null && time-previous !== sourceSeconds) {
      gaps++;
      if (run) incomplete++;
      run = 0;
    }
    run++;
    if (run===ratio) { complete++; run=0; }
    previous=time;
  }
  if (run) incomplete++;
  return {
    input_candles:candles.length,
    valid_timestamps:times.length,
    unique_timestamps:unique.length,
    duplicate_timestamps:times.length-unique.length,
    source_aligned_timestamps:aligned.length,
    non_aligned_timestamps:unique.length-aligned.length,
    complete_target_buckets:complete,
    incomplete_target_buckets:incomplete,
    gaps_over_source_interval:gaps,
    first_candle_time:unique[0]??null,
    last_candle_time:unique[unique.length-1]??null,
    first_candle_offset_in_30m:unique.length?unique[0]%targetSeconds:null,
    aggregation_method:"three consecutive 10m candles; groups restart after gaps; no wall-clock boundary required"
  };
}

export function evaluateHybridSignal(candles10m, candles30m, config = STRATEGY_CONFIG) {
  const five = calculateIndicators(candles10m, config);
  const closes15 = candles30m.map(c => Number(c.close));
  validateCandles(candles30m, config.emaSlow, "30m");
  const trendFast = ema(closes15, config.emaFast);
  const trendSlow = ema(closes15, config.emaSlow);
  const widthExpanding = five.bollinger.widthPct !== null &&
    five.previousBollingerWidthPct !== null &&
    five.bollinger.widthPct > five.previousBollingerWidthPct;
  const volumeOk = five.volumeRatio !== null && five.volumeRatio >= config.volumeMultiplier;
  const long = trendFast > trendSlow &&
    five.rsi14 >= config.rsiLongMin && five.rsi14 <= config.rsiLongMax &&
    five.close > five.donchianUpper &&
    five.close > five.bollinger.upper &&
    widthExpanding && volumeOk;
  const short = trendFast < trendSlow &&
    five.rsi14 >= config.rsiShortMin && five.rsi14 <= config.rsiShortMax &&
    five.close < five.donchianLower &&
    five.close < five.bollinger.lower &&
    widthExpanding && volumeOk;
  let direction = "NONE";
  if (long) direction = "LONG";
  else if (short) direction = "SHORT";
  return {
    direction,
    indicators: {
      ...five,
      ema30mFast: trendFast,
      ema30mSlow: trendSlow,
      bollingerWidthExpanding: widthExpanding
    },
    reasons: direction === "LONG" ? ["EMA30m_UP", "RSI_BULLISH", "DONCHIAN_BREAKOUT_UP", "BOLLINGER_UPPER_BREAK", "VOLUME_CONFIRMED"] :
      direction === "SHORT" ? ["EMA30m_DOWN", "RSI_BEARISH", "DONCHIAN_BREAKOUT_DOWN", "BOLLINGER_LOWER_BREAK", "VOLUME_CONFIRMED"] :
      ["NO_COMPLETE_CONFLUENCE"],
    risk: five.atr14 === null ? null : {
      stopDistance: config.atrStopMultiplier * five.atr14,
      targetDistance: config.atrTargetMultiplier * five.atr14
    }
  };
}


// Historical walk-forward simulation. Signals are calculated only from candles
// closed at index i; entries occur at the following candle open. If both stop
// and target are touched in one candle, the stop is assumed first (conservative).
export function backtestHybrid(candles10m, options = {}) {
  const stake = Number(options.stake ?? 25);
  const variableRatePerSide = Number(options.variableRatePerSide ?? 0.008);
  const gasPerSide = Number(options.gasPerSide ?? 0.02);
  const maxHoldingCandles = Number(options.maxHoldingCandles ?? 24);
  if (!Array.isArray(candles10m) || !Number.isFinite(stake) || stake <= 0 ||
      !Number.isFinite(variableRatePerSide) || variableRatePerSide < 0 ||
      !Number.isFinite(gasPerSide) || gasPerSide < 0 ||
      !Number.isInteger(maxHoldingCandles) || maxHoldingCandles < 1) {
    throw new Error("Invalid backtest options");
  }
  const trades = [];
  let equity = Number(options.initialCapital ?? 200);
  let peakEquity = equity, maxDrawdownPct = 0;
  let i = 0;
  while (i < candles10m.length - 2) {
    const history = candles10m.slice(0, i + 1);
    let signal;
    try {
      const thirty = aggregateCandles(history, 600, 1800);
      if (history.length < 50 || thirty.length < 50) { i++; continue; }
      signal = evaluateHybridSignal(history, thirty);
    } catch { i++; continue; }
    if (signal.direction === "NONE" || !signal.risk || !Number.isFinite(signal.risk.stopDistance) ||
        !Number.isFinite(signal.risk.targetDistance)) { i++; continue; }
    const entryIndex = i + 1;
    const entryBar = candles10m[entryIndex];
    const entryPrice = Number(entryBar.open);
    if (!(entryPrice > 0) || equity < stake + stake * variableRatePerSide + gasPerSide) {
      i++; continue;
    }
    const side = signal.direction;
    const stop = side === "LONG" ? entryPrice - signal.risk.stopDistance : entryPrice + signal.risk.stopDistance;
    const target = side === "LONG" ? entryPrice + signal.risk.targetDistance : entryPrice - signal.risk.targetDistance;
    const units = stake / entryPrice;
    const entryFee = stake * variableRatePerSide + gasPerSide;
    let exitIndex = Math.min(candles10m.length - 1, entryIndex + maxHoldingCandles);
    let exitPrice = Number(candles10m[exitIndex].close);
    let exitReason = "TIME";
    for (let j = entryIndex; j <= exitIndex; j++) {
      const bar = candles10m[j], high = Number(bar.high), low = Number(bar.low);
      const stopHit = side === "LONG" ? low <= stop : high >= stop;
      const targetHit = side === "LONG" ? high >= target : low <= target;
      if (stopHit) {
        exitIndex = j; exitPrice = stop; exitReason = "STOP"; break;
      }
      if (targetHit) {
        exitIndex = j; exitPrice = target; exitReason = "TARGET"; break;
      }
    }
    const grossPnl = side === "LONG" ? units * (exitPrice - entryPrice) : units * (entryPrice - exitPrice);
    const exitFee = Math.max(0, stake + grossPnl) * variableRatePerSide + gasPerSide;
    const netPnl = grossPnl - entryFee - exitFee;
    equity += netPnl;
    peakEquity = Math.max(peakEquity, equity);
    maxDrawdownPct = Math.max(maxDrawdownPct, peakEquity > 0 ? (peakEquity - equity) / peakEquity * 100 : 0);
    trades.push({
      side, entry_time: Number(entryBar.time), exit_time: Number(candles10m[exitIndex].time),
      entry_price: entryPrice, exit_price: exitPrice, stop, target, exit_reason: exitReason,
      gross_pnl: Number(grossPnl.toFixed(6)), fees_estimated: Number((entryFee + exitFee).toFixed(6)),
      net_pnl: Number(netPnl.toFixed(6)), equity_after: Number(equity.toFixed(6))
    });
    i = exitIndex + 1;
  }
  const wins = trades.filter(t => t.net_pnl > 0).length;
  const losses = trades.filter(t => t.net_pnl < 0).length;
  const grossProfit = trades.filter(t => t.net_pnl > 0).reduce((s,t)=>s+t.net_pnl,0);
  const grossLoss = -trades.filter(t => t.net_pnl < 0).reduce((s,t)=>s+t.net_pnl,0);
  return {
    initial_capital: Number(options.initialCapital ?? 200),
    final_equity: Number(equity.toFixed(2)),
    net_pnl: Number((equity - Number(options.initialCapital ?? 200)).toFixed(2)),
    trades: trades.length, wins, losses,
    win_rate_pct: trades.length ? Number((wins / trades.length * 100).toFixed(1)) : null,
    profit_factor: grossLoss > 0 ? Number((grossProfit / grossLoss).toFixed(3)) : null,
    max_drawdown_pct: Number(maxDrawdownPct.toFixed(2)),
    assumptions: { timeframe: "10m", stake, variable_fee_slippage_per_side_pct: variableRatePerSide * 100,
      gas_per_side: gasPerSide, max_holding_candles: maxHoldingCandles,
      entry: "next candle open", same_candle_stop_and_target: "stop first", overlapping_positions: false },
    trade_log: trades
  };
}
