import test from "node:test";
import assert from "node:assert/strict";
import { geckoNetwork, parseGeckoOhlcv, fetchPoolCandles10m } from "../src/geckoterminal.mjs";

test("maps DexScreener chain ids to GeckoTerminal networks", () => {
  assert.equal(geckoNetwork("ethereum"), "eth");
  assert.equal(geckoNetwork("solana"), "solana");
  assert.equal(geckoNetwork("polygon"), "polygon_pos");
  assert.throws(() => geckoNetwork("unknown"), /Unsupported/);
});

test("parses and sorts GeckoTerminal OHLCV rows", () => {
  const payload = { data: { attributes: { ohlcv_list: [
    [1200, 2, 3, 1, 2.5, 10], [600, 1, 2, 0.5, 2, 5]
  ] } } };
  const rows = parseGeckoOhlcv(payload);
  assert.deepEqual(rows.map(x => x.time), [600,1200]);
});

test("fetches closed 5m candles and aggregates into 10m candles", async () => {
  const now = 10_000_000;
  const start = Math.floor(now/300)*300 - 300*240;
  const rows = Array.from({length:240},(_,i)=>{
    const t=start+i*300, p=100+i;
    return [t,p,p+2,p-2,p+1,10+i];
  }).reverse();
  let requested = "";
  const result = await fetchPoolCandles10m("ethereum","0x"+"1".repeat(40),{
    now:now*1000, limit:300,
    fetchImpl: async (url) => {
      requested=String(url);
      return {ok:true,json:async()=>({data:{attributes:{ohlcv_list:rows}}})};
    }
  });
  assert.match(requested,/ohlcv\/minute\?aggregate=5/);
  assert.ok(result.candles.length>=100);
  assert.equal(result.candles[0].open,rows.at(-1)[1]);
  assert.equal(result.candles[0].volume,rows.at(-1)[5]+rows.at(-2)[5]);
});
