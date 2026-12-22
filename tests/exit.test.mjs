import test from "node:test";
import assert from "node:assert/strict";
import { bollingerBands, breakEvenPrice, netResult, findBollinger55Exit } from "../src/bollinger55.mjs";

const costs = { stake: 25, entryPrice: 1, entryFee: 3.2, feeRate: 0.008, gasPerSide: 3 };
const free = { stake: 25, entryPrice: 8, entryFee: 0, feeRate: 0, gasPerSide: 0 };

test("bands match a hand calculation", () => {
  // closes 1..20: mean 10.5, population variance (20^2-1)/12 = 33.25
  const b = bollingerBands(Array.from({ length: 20 }, (_, i) => ({ close: i + 1 })), 19);
  assert.ok(Math.abs(b.middle - 10.5) < 1e-12);
  assert.ok(Math.abs(b.upper - (10.5 + 2 * Math.sqrt(33.25))) < 1e-12);
});
test("net result and break-even include both fees and both gas costs", () => {
  const r = netResult({ ...costs, exitPrice: 1.4 }); // gross 10, exit fee 35*0.008+3 = 3.28
  assert.ok(Math.abs(r.net - 3.52) < 1e-9);
  const even = breakEvenPrice(costs);
  assert.ok(Math.abs(even - 1.2580645) < 1e-6);
  assert.ok(Math.abs(netResult({ ...costs, exitPrice: even }).net) < 1e-9);
});
test("exit target uses only bands known before the candle", () => {
  const base = Array.from({ length: 20 }, (_, i) => { const c = i % 2 ? 11 : 9; return { open: c, high: c, low: c, close: c }; });
  const target = 8 + 0.55 * 4; // mean 10, sd 1: bands 8 and 12
  const at = close => findBollinger55Exit([...base, { open: 8, high: 10.3, low: 1, close }], 20, 20, free);
  assert.ok(Math.abs(at(10.3).exitPrice - target) < 1e-9);
  assert.equal(at(1).exitPrice, at(10.3).exitPrice, "the candle's own close must not move its target");
});
test("a reached target with a net loss does not close the position", () => {
  const base = Array.from({ length: 20 }, (_, i) => { const c = i % 2 ? 11 : 9; return { open: c, high: c, low: c, close: c }; });
  assert.equal(findBollinger55Exit([...base, { open: 10, high: 10.5, low: 10, close: 10 }], 20, 20, { ...costs, entryPrice: 10 }), null);
});
