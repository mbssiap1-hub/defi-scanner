import test from "node:test";
import assert from "node:assert/strict";
import { bollingerBands, bollinger55Signal, backtestBollinger55 } from "../src/bollinger55.mjs";

function candlesFrom(closes) {
  return closes.map((close,i)=>({time:i*600,open:close,high:close,low:close,close,volume:1}));
}

test("Bollinger bands are unavailable before 20 closed candles",()=>{
  assert.equal(bollingerBands(candlesFrom(Array(19).fill(10)),18),null);
});

test("lower-band contact creates a long entry signal",()=>{
  const candles=candlesFrom([...Array(19).fill(10),8]);
  const signal=bollinger55Signal(candles,19);
  assert.equal(signal.ready,true);
  assert.equal(signal.signal,"BUY_LONG");
});

test("upper-band contact does not create a short signal",()=>{
  const candles=candlesFrom([...Array(19).fill(10),12]);
  const signal=bollinger55Signal(candles,19);
  assert.equal(signal.signal,"NONE");
});

test("backtest is long-only and returns auditable assumptions",()=>{
  const closes=[...Array(20).fill(10),8,8.5,9,10,11,12,13,14,15,16,17,18];
  const result=backtestBollinger55(candlesFrom(closes),{feeRatePerSide:0,gasPerSide:0});
  assert.equal(result.assumptions.execution,"long-only spot simulation, no short selling");
  assert.ok(result.trade_log.every(t=>t.side==="LONG"));
});
