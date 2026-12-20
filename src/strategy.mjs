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
  for (const c of candles) {
    if (!c || !["open", "high", "low", "close", "volume"].every(k => validNumber(c[k]))) {
      throw new Error(label + ": invalid OHLCV candle");
    }
    if (Number(c.high) < Number(c.low) ||
        Number(c.high) < Math.max(Number(c.open), Number(c.close)) ||
        Number(c.low) > Math.min(Number(c.open), Number(c.close)) ||
        Number(c.volume) < 0) {
      throw new Error(label + ": inconsistent OHLCV candle");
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
  const ordered = [...candles].sort((a, b) => Number(a.time) - Number(b.time));
  const groups = new Map();
  for (const candle of ordered) {
    const time = Number(candle.time);
    if (!Number.isFinite(time) || time % sourceSeconds !== 0) continue;
    const bucket = Math.floor(time / targetSeconds) * targetSeconds;
    if (!groups.has(bucket)) groups.set(bucket, []);
    groups.get(bucket).push(candle);
  }
  const result = [];
  for (const [bucket, group] of [...groups.entries()].sort((a, b) => a[0] - b[0])) {
    if (group.length !== ratio) continue;
    const byTime = [...group].sort((a, b) => Number(a.time) - Number(b.time));
    if (byTime.some((c, i) => Number(c.time) !== bucket + i * sourceSeconds)) continue;
    const first = byTime[0], last = byTime[byTime.length - 1];
    result.push({
      time: bucket,
      open: Number(first.open),
      high: Math.max(...byTime.map(c => Number(c.high))),
      low: Math.min(...byTime.map(c => Number(c.low))),
      close: Number(last.close),
      volume: byTime.reduce((sum, c) => sum + Number(c.volume), 0)
    });
  }
  return result;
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
