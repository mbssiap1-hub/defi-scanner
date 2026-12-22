import test from "node:test";
import assert from "node:assert/strict";
import { fakeCtx, namespace } from "./helpers/fake-do.mjs";
import { PaperState } from "../src/paper-state.js";
import { MarketState } from "../src/market-state.js";
import { TOKENS } from "../src/market-data.mjs";
import worker from "../src/index.js";

const HOUR = 3600, POOL = "0xA43fe16908251ee70EF74718545e4FE6C5cCEc9f";
const T0 = Date.UTC(2026, 11, 22, 12, 5) / 1000; // five minutes after a 30m/1h/2h/4h close
const at = (t, seconds) => t.mock.timers.setTime(seconds * 1000);

// Synthetic series for tests only: flat noise, then a dip in the last candles.
function series(end, count, dip = true) {
  return Array.from({ length: count }, (_, i) => {
    const time = end - (count - i) * 600, p = i >= count - 3 && dip ? 0.9 : i % 2 ? 1.01 : 0.99;
    return { time, open: p, high: p + 0.001, low: p - 0.001, close: p, volume: 1 };
  });
}
async function setup(t, pools) {
  t.mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });
  const market = { pools, fetch: async () => Response.json({ ok: true, pools: market.pools }) };
  const state = new PaperState(fakeCtx(), { MARKET_STATE: namespace(market) });
  const call = async (path, method = "POST") => (await state.fetch(new Request("https://p/" + path, { method }))).json();
  return { state, market, call };
}
const pool = (candles, now, usd = candles.at(-1).close) => ({ symbol: "PEPE", network: "ethereum", pool_address: POOL, followed: true,
  price: { usd, at: now * 1000, source: "test" }, liquidity_usd: 1, fetched_through: now, candles });

test("a stopped simulation explains why nothing ran", async t => {
  const { call } = await setup(t, []);
  const r = await call("tick");
  assert.equal(r.tick, "disabled");
  assert.match(r.message, /arrêtée/);
});
test("lower-band contact buys once, with coherent cash, and never twice on one signal", async t => {
  const { call } = await setup(t, [pool(series(T0 - 300, 24 * 25), T0)]);
  await call("start");
  const r = await call("tick");
  assert.ok(r.opened >= 1);
  const spent = r.open_positions.reduce((s, p) => s + p.stake + p.entry_fee, 0);
  assert.ok(Math.abs(r.cash + spent - 200) < 1e-9);
  assert.equal((await call("tick")).opened, 0);
});
test("a signal is refused once the price is already above the exit target", async t => {
  const candles = series(T0 - 300, 24 * 25);
  Object.assign(candles.at(-1), { high: 0.991, close: 0.99 }); // dip, then rebound
  const { call } = await setup(t, [pool(candles, T0, 1.03)]);
  await call("start");
  const r = await call("tick");
  assert.ok(r.diagnostics.signals_detected >= 1);
  assert.ok(r.diagnostics.signals_detected >= 1);
  assert.equal(r.opened, 0);
  assert.ok(r.diagnostics.decisions.some(d => /Rebond déjà passé/.test(d.reason)));
});
test("old candles produce no signal even with a fresh price", async t => {
  const { call } = await setup(t, [pool(series(T0 - 300 - 40 * HOUR, 24 * 25), T0)]);
  await call("start");
  const r = await call("tick");
  assert.equal(r.opened, 0);
  assert.ok(r.diagnostics.candles_available > 0);
  assert.ok(r.diagnostics.decisions.every(d => d.decision === "STALE_CANDLES"));
});
test("a stale price is refused but candles are still counted", async t => {
  const p = pool(series(T0 - 300, 24 * 25), T0); p.price.at -= 21 * 60000;
  const { call } = await setup(t, [p]);
  await call("start");
  const r = await call("tick");
  assert.equal(r.opened, 0);
  assert.equal(r.diagnostics.stale_prices, 1);
  assert.equal(r.diagnostics.candles_available, 600);
});
test("a profitable target closes the position and the account balances", async t => {
  const first = series(T0 - 300, 24 * 25);
  const { call, market } = await setup(t, [pool(first, T0, 0.5)]); // very low entry so that costs are covered
  market.pools[0].candles.at(-1).close = 0.9;
  await call("start");
  market.pools[0].price.usd = 0.82;
  await call("tick");
  // Rally strong enough to pay 6.4 EUR of costs on a 25 EUR stake.
  const later = T0 + 8 * HOUR;
  const rally = Array.from({ length: 48 }, (_, i) => ({ time: T0 - 300 + i * 600, open: 1.2, high: 1.3, low: 1.1, close: 1.2, volume: 1 }));
  at(t, later);
  market.pools = [pool([...first, ...rally], later)];
  const r = await call("tick");
  assert.ok(r.closed >= 1, JSON.stringify(r.diagnostics.decisions));
  assert.ok(r.closed_trades.every(x => x.pnl > 0));
  const reserved = r.open_positions.reduce((s, p) => s + p.stake + p.entry_fee, 0);
  assert.ok(Math.abs(r.cash + reserved - 200 - r.realized_pnl) < 1e-5);
});

function mockApis(t, { price = 200 } = {}) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    url = new URL(url); calls.push({ url, init });
    if (url.host === "api.dexscreener.com") {
      if (price !== 200) return new Response("", { status: price });
      const token = url.pathname.split("/").at(-1), pepe = token === TOKENS.PEPE;
      return Response.json([{ chainId: "ethereum", pairAddress: pepe ? POOL : "0xD09e", priceUsd: "1", priceNative: "0.0005", quoteToken: { symbol: "WETH" }, baseToken: { address: token }, liquidity: { usd: 1e6 } }]);
    }
    if (url.host.includes("rpc")) return Response.json({ result: "0x" + (2e9).toString(16) });
    const start = Number(url.searchParams.get("start")), limit = Number(url.searchParams.get("limit")), rows = [];
    for (let s = start; s <= Date.now() / 1000 && rows.length < limit; s += 600)
      rows.push({ time_open: new Date(s * 1000).toISOString(), open: 1, high: 1, low: 1, close: 1, volume: 1 });
    return Response.json(rows);
  });
  return calls;
}
test("refresh stores both assets, pages the history, throttles, then only writes new candles", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });
  const calls = mockApis(t), ctx = fakeCtx();
  const state = new MarketState(ctx, {});
  await new Promise(r => setImmediate(r));
  const refresh = async () => (await state.fetch(new Request("https://s/refresh", { method: "POST" }))).json();
  const r = await refresh();
  assert.equal(r.complete, true, JSON.stringify(r));
  assert.deepEqual(r.ohlcv.map(x => [x.symbol, x.pages]), [["DOGE", 3], ["PEPE", 3]]);
  assert.ok(r.ohlcv.every(x => x.candles_saved > 990));
  assert.ok(calls.every(c => c.url.href.includes("ethereum")));
  assert.equal(r.gas.per_side, 0.8); // 200,000 units x 2 gwei x 2,000 USD
  assert.equal((await refresh()).throttled, true);
  at(t, T0 + 600);
  assert.deepEqual((await refresh()).ohlcv.map(x => x.candles_saved), [1, 1]);
});
test("a price outage falls back to the last real candle close and reports the error", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });
  mockApis(t); const ctx = fakeCtx(), state = new MarketState(ctx, {});
  await new Promise(r => setImmediate(r));
  const refresh = async () => (await state.fetch(new Request("https://s/refresh", { method: "POST" }))).json();
  await refresh(); at(t, T0 + 3000); t.mock.restoreAll(); mockApis(t, { price: 429 });
  const r = await refresh();
  assert.equal(r.complete, false);
  assert.match(r.prices[0].error, /429/);
  const data = await (await state.fetch(new Request("https://s/paper-data"))).json();
  assert.ok(data.pools.every(p => p.price.source.startsWith("DexPaprika") && Date.now() - p.price.at < 20 * 60000));
});
test("the router exposes explicit JSON errors and blocks foreign origins", async () => {
  const go = (path, init) => worker.fetch(new Request("https://x.dev" + path, init), {});
  assert.equal((await go("/api/health")).status, 200);
  assert.equal((await go("/nope")).status, 404);
  assert.equal((await go("/api/paper/tick", { method: "POST", headers: { origin: "https://evil.dev" } })).status, 403);
  const broken = await go("/api/paper/status");
  assert.equal(broken.status, 500);
  assert.equal((await broken.json()).ok, false);
});

test("only the selected 4h strategy buys, with the measured gas and a 100 EUR stake", async t => {
  const { state, market, call } = await setup(t, [pool(series(T0 - 300, 24 * 25), T0)]);
  const gas = { per_side: 0.5, at: T0 * 1000 };
  market.fetch = async () => Response.json({ ok: true, pools: market.pools, gas });
  await call("start");
  const r = await call("tick");
  assert.deepEqual(r.open_positions.map(p => [p.timeframe, p.stake, p.strategy]), [["4h", 100, "B20-2.5-100"]]);
  assert.ok(Math.abs(r.open_positions[0].entry_fee - 1.3) < 1e-9);
  assert.ok(Math.abs(r.cash - 98.7) < 1e-9);
});
test("the migration keeps old positions and their original 55% target", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: T0 * 1000 });
  const ctx = fakeCtx(), market = { fetch: async () => Response.json({ ok: true, pools: [pool(series(T0 - 300, 24 * 25), T0)] }) };
  ctx.db.exec("CREATE TABLE paper_account_v2 (id INTEGER PRIMARY KEY, cash REAL, enabled INTEGER, created_at INTEGER, updated_at INTEGER)");
  ctx.db.exec("CREATE TABLE paper_positions_v2 (id TEXT PRIMARY KEY, symbol TEXT, network TEXT, pool_address TEXT, timeframe TEXT, stake REAL, entry_price REAL, entry_fee REAL, opened_at INTEGER, entry_candle_time INTEGER)");
  ctx.db.exec("CREATE TABLE paper_trades_v2 (id TEXT PRIMARY KEY, symbol TEXT, network TEXT, pool_address TEXT, timeframe TEXT, stake REAL, entry_price REAL, exit_price REAL, entry_fee REAL, exit_fee REAL, pnl REAL, reason TEXT, opened_at INTEGER, closed_at INTEGER)");
  ctx.db.exec(`INSERT INTO paper_account_v2 VALUES (1,171.8,1,0,0); INSERT INTO paper_positions_v2 VALUES ('old','PEPE','ethereum','${POOL}','4h',25,1,3.2,${T0 * 1000},0)`);
  ctx.kv.set("paper_bollinger_v1", true);
  const state = new PaperState(ctx, { MARKET_STATE: namespace(market) });
  await new Promise(r => setImmediate(r));
  const r = await (await state.fetch(new Request("https://p/tick", { method: "POST" }))).json();
  const old = r.open_positions.find(p => p.id === "old");
  assert.equal(old.strategy, null);
  const mine = r.open_positions.find(p => p.id !== "old");
  assert.equal(mine.stake, 100);
  assert.ok(old.target_price < mine.target_price);
});
test("a manual cycle on a stopped simulation collects nothing", async () => {
  const paths = [];
  const stub = (name, body) => ({ idFromName: n => n, get: () => ({ fetch: async url => { paths.push(name + new URL(url).pathname); return Response.json(body); } }) });
  await worker.fetch(new Request("https://app/api/paper/tick", { method: "POST" }), { PAPER_STATE: stub("paper", { ok: true, enabled: false, tick: "disabled" }), MARKET_STATE: stub("market", {}) });
  assert.deepEqual(paths, ["paper/status", "paper/tick"]);
});
test("a signal older than one hour is refused", async t => {
  const { call } = await setup(t, [pool(series(T0 - 300, 24 * 25), T0 + 4000)]);
  at(t, T0 + 4000);
  await call("start");
  const r = await call("tick");
  assert.equal(r.opened, 0);
  assert.ok(r.diagnostics.decisions.some(d => /Signal trop ancien/.test(d.reason)), JSON.stringify(r.diagnostics.decisions));
});
