import test from "node:test";
import assert from "node:assert/strict";
import { TOKENS, selectPool, parseOhlcv, toUnixSeconds, aggregateAligned, checkWindow } from "../src/market-data.mjs";

const pair = (address, token, liquidity, chainId = "ethereum") =>
  ({ chainId, pairAddress: address, priceUsd: "1", baseToken: { address: token, symbol: "PEPE" }, liquidity: { usd: liquidity } });
const bar = (time, p = 1) => ({ time, open: p, high: p + 0.1, low: p - 0.1, close: p, volume: 1 });

test("pool selection ignores look-alike tokens and other networks", () => {
  const pairs = [pair("0xfake", "0xbad", 9e9), pair("0xsol", TOKENS.PEPE, 9e9, "solana"), pair("0xgood", TOKENS.PEPE.toUpperCase().replace("0X", "0x"), 2e5)];
  assert.equal(selectPool(pairs, "PEPE").pairAddress, "0xgood");
  assert.equal(selectPool(pairs.slice(0, 2), "PEPE"), null);
  assert.equal(selectPool([pair("0xdust", TOKENS.PEPE, 518)], "PEPE"), null, "illiquid pools are refused");
});
test("the followed pool is kept until a much more liquid one exists", () => {
  const pairs = [pair("0xA", TOKENS.PEPE, 1e6), pair("0xB", TOKENS.PEPE, 6e5)];
  assert.equal(selectPool(pairs, "PEPE", "0xb").pairAddress, "0xB");
  pairs[1].liquidity.usd = 4e5;
  assert.equal(selectPool(pairs, "PEPE", "0xb").pairAddress, "0xA");
});
test("timestamps accept seconds, milliseconds, strings and ISO dates", () => {
  for (const raw of [1797230400, 1797230400000, "1797230400", "2026-12-14T06:40:00Z"]) assert.equal(toUnixSeconds(raw), 1797230400);
  assert.ok(Number.isNaN(toUnixSeconds(null)));
});
test("OHLCV parsing drops invalid, duplicate and unsettled candles", () => {
  const row = (t, x = {}) => ({ time_open: t, open: 1, high: 2, low: 0.5, close: 1, volume: 3, ...x });
  const r = parseOhlcv([row(1200), row(600), row(600), row(1800, { high: 0.1 }), row(601), row(2400)], 3000);
  assert.deepEqual(r.candles.map(c => c.time), [600, 1200]);
  assert.equal(r.rejected, 2);
  assert.equal(r.unsettled, 1);
});
test("aggregation is clock-aligned, tolerates quiet slots and never fills them", () => {
  const out = aggregateAligned([bar(600, 1), bar(1200, 2), bar(1800, 3), bar(3600, 4), bar(4200, 5)], 1800, 5520);
  assert.deepEqual(out.map(c => [c.time, c.open, c.close, c.slots]), [[0, 1, 2, 2], [1800, 3, 3, 1], [3600, 4, 5, 2]]);
});
test("a bucket is excluded until its data was really fetched", () => {
  const c = [bar(0), bar(600), bar(1200)];
  assert.equal(aggregateAligned(c, 1800, 1900).length, 0);
  assert.equal(aggregateAligned(c, 1800, 1920).length, 1);
});
test("window check rejects short, stale and patchy series", () => {
  const s = Array.from({ length: 21 }, (_, i) => bar(i * 1800)), end = 21 * 1800;
  assert.equal(checkWindow(s, 1800, end + 60).ok, true);
  assert.equal(checkWindow(s.slice(1), 1800, end + 60).decision, "NOT_READY");
  assert.equal(checkWindow(s, 1800, end + 2000).decision, "STALE_CANDLES");
  const holes = [...s.slice(0, 10).map(c => ({ ...c, time: c.time - 5 * 1800 })), ...s.slice(10)];
  assert.equal(checkWindow(holes, 1800, end + 60).decision, "GAPS");
});
