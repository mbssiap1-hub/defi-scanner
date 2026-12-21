import test from "node:test";
import assert from "node:assert/strict";
import { ema, rsi, bollinger, atr, donchian, calculateIndicators, aggregateCandles, diagnoseAggregation, backtestHybrid } from "../src/strategy.mjs";

const candles = (closes, volume = 100) => closes.map((close, i) => ({
  open: close, high: close + 1, low: close - 1, close, volume,
  time: i
}));

test("EMA uses SMA seed and exponential smoothing", () => {
  assert.equal(ema([1, 2, 3, 4, 5], 3), 4);
});

test("RSI returns 100 for a strictly rising series", () => {
  assert.equal(rsi([1, 2, 3, 4, 5, 6], 3), 100);
});

test("RSI returns 0 for a strictly falling series", () => {
  assert.equal(rsi([6, 5, 4, 3, 2, 1], 3), 0);
});

test("Bollinger bands are symmetric around the SMA", () => {
  const result = bollinger([1, 2, 3, 4, 5], 5, 2);
  assert.equal(result.middle, 3);
  assert.ok(Math.abs((result.upper + result.lower) / 2 - 3) < 1e-12);
  assert.ok(result.upper > result.middle && result.lower < result.middle);
});

test("ATR is positive and uses true range", () => {
  const result = atr(candles(Array.from({ length: 20 }, (_, i) => 100 + i)), 14);
  assert.ok(result > 0);
});

test("Donchian excludes the current breakout candle", () => {
  const series = candles(Array.from({ length: 21 }, (_, i) => i + 10));
  series[20] = { open: 100, high: 105, low: 99, close: 104, volume: 100 };
  const channel = donchian(series, 20, true);
  assert.equal(channel.upper, 30);
});

test("indicator calculation rejects insufficient history", () => {
  assert.throws(() => calculateIndicators(candles([1, 2, 3])), /insufficient candle history/);
});

test("indicator calculation rejects malformed OHLCV", () => {
  const series = candles(Array.from({ length: 60 }, (_, i) => 100 + i));
  series[10].high = 1;
  assert.throws(() => calculateIndicators(series), /inconsistent OHLCV/);
});


test("10m candles aggregate into aligned 30m candles", () => {
  const input = [
    { time: 0, open: 10, high: 12, low: 9, close: 11, volume: 2 },
    { time: 600, open: 11, high: 13, low: 10, close: 12, volume: 3 },
    { time: 1200, open: 12, high: 14, low: 11, close: 13, volume: 4 }
  ];
  assert.deepEqual(aggregateCandles(input), [{
    time: 0, open: 10, high: 14, low: 9, close: 13, volume: 9
  }]);
});

test("30m aggregation excludes incomplete or non-contiguous groups", () => {
  const input = [
    { time: 0, open: 10, high: 12, low: 9, close: 11, volume: 2 },
    { time: 600, open: 11, high: 13, low: 10, close: 12, volume: 3 },
    { time: 1800, open: 12, high: 14, low: 11, close: 13, volume: 4 }
  ];
  assert.deepEqual(aggregateCandles(input), [{
    time: 1800, open: 11, high: 15, low: 10, close: 14, volume: 3
  }]);
});


test("backtest returns a stable zero-trade report when history is insufficient", () => {
  const result = backtestHybrid(candles(Array.from({ length: 40 }, (_, i) => 100 + i)));
  assert.equal(result.trades, 0);
  assert.equal(result.initial_capital, 200);
  assert.equal(result.final_equity, 200);
  assert.equal(result.net_pnl, 0);
});

test("backtest rejects invalid cost assumptions", () => {
  assert.throws(() => backtestHybrid([], { variableRatePerSide: -0.1 }), /Invalid backtest options/);
});


test("aggregation diagnostics identify aligned, incomplete and duplicate candles", () => {
  const input = [
    { time: 0 }, { time: 600 }, { time: 600 },
    { time: 1200 }, { time: 2400 }, { time: 3000 }
  ];
  const result = diagnoseAggregation(input);
  assert.equal(result.duplicate_timestamps, 1);
  assert.equal(result.source_aligned_timestamps, 5);
  assert.equal(result.complete_target_buckets, 1);
  assert.equal(result.incomplete_target_buckets, 1);
  assert.equal(result.gaps_over_source_interval, 1);
});


test("consecutive candles aggregate even when not aligned to the wall clock", () => {
  const input = [
    { time: 600, open: 10, high: 12, low: 9, close: 11, volume: 2 },
    { time: 1200, open: 11, high: 13, low: 10, close: 12, volume: 3 },
    { time: 1800, open: 12, high: 14, low: 11, close: 13, volume: 4 }
  ];
  assert.deepEqual(aggregateCandles(input), [{
    time: 600, open: 10, high: 14, low: 9, close: 13, volume: 9
  }]);
});

test("aggregation restarts after a missing 10m candle", () => {
  const input = [
    { time: 0, open: 10, high: 11, low: 9, close: 10, volume: 1 },
    { time: 600, open: 10, high: 12, low: 9, close: 11, volume: 1 },
    { time: 1800, open: 11, high: 13, low: 10, close: 12, volume: 1 },
    { time: 2400, open: 12, high: 14, low: 11, close: 13, volume: 1 },
    { time: 3000, open: 13, high: 15, low: 12, close: 14, volume: 1 }
  ];
  assert.deepEqual(aggregateCandles(input), [{
    time: 1800, open: 11, high: 15, low: 10, close: 14, volume: 3
  }]);
});
