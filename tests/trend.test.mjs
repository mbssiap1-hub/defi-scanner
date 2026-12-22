import test from "node:test";
import assert from "node:assert/strict";
import { TREND, trendSignal, rebalance, equityOf } from "../src/trend.mjs";
import { closedDays, selectBasePool, TOKENS, DAY } from "../src/trend-data.mjs";
import { TrendState } from "../src/trend-state.js";
import worker from "../src/index.js";
import { fakeCtx, namespace } from "./helpers/fake-do.mjs";

const rising = Array.from({ length: 201 }, (_, i) => 100 * 1.002 ** i), falling = [...rising].reverse();
const near = (a, b, e = 1e-9) => assert.ok(Math.abs(a - b) < e, `${a} != ${b}`);

test("signal: full exposure in a calm rise, none in a fall, reduced when volatile", () => {
  assert.equal(trendSignal(rising).exposure, 1);
  assert.equal(trendSignal(falling).exposure, 0);
  const wild = rising.map((c, i) => c * (i % 2 ? 1.06 : 1)); // last index is even, so make it the high one
  wild[200] *= 1.06;
  const s = trendSignal(wild);
  assert.ok(s.volatility > TREND.vol_target);
  near(s.exposure, s.above / 4 * TREND.vol_target / s.volatility);
});
test("signal: refuses short or invalid history", () => {
  assert.throws(() => trendSignal(rising.slice(0, 199)));
  assert.throws(() => trendSignal([...rising.slice(0, 200), 0]));
});
test("rebalance: buys, keeps its input, charges fees and never overdraws", () => {
  const book = { cash: 200, holdings: {} }, p = { BTC: 50000, ETH: 2000 };
  const r = rebalance(book, p, { BTC: 1, ETH: 1 });
  assert.deepEqual(book, { cash: 200, holdings: {} });
  assert.equal(r.trades.length, 2);
  assert.ok(r.book.cash >= 0 && r.book.cash < 1);
  near(equityOf(r.book, p), 200 - r.trades.reduce((s, t) => s + t.fee, 0));
  near(r.trades[0].fee, 100 * 0.003 + 0.05);
});
test("rebalance: ignores small drifts, but a zero signal always closes the position", () => {
  const book = { cash: 110, holdings: { BTC: { units: 1, cost: 90 }, ETH: { units: 0, cost: 0 } } }, p = { BTC: 100, ETH: 10 };
  assert.equal(rebalance(book, p, { BTC: 0.9, ETH: 0 }).trades.length, 0);
  const r = rebalance(book, p, { BTC: 0, ETH: 0 });
  assert.equal(r.book.holdings.BTC.units, 0);
  near(r.trades[0].pnl, 100 - 0.35 - 90);
  near(r.book.cash, 210 - 0.35);
  const tiny = { cash: 195, holdings: { BTC: { units: 0.01, cost: 1 } } };
  assert.equal(rebalance(tiny, p, { BTC: 0, ETH: 0 }).book.holdings.BTC.units, 0);
});
test("rebalance: a loss is realised when the trend ends", () => {
  const book = { cash: 100, holdings: { ETH: { units: 1, cost: 100 } } };
  assert.ok(rebalance(book, { BTC: 1, ETH: 80 }, { BTC: 0, ETH: 0 }).trades[0].pnl < -20);
});
test("daily closes exclude today and refuse a missing day", () => {
  const now = 1000 * DAY + 500, rows = [997, 998, 999, 1000].map(d => ({ time: d * DAY, close: d }));
  assert.deepEqual(closedDays(rows, now, 3), { closes: [997, 998, 999], spot: 1000, day: 1000 });
  assert.throws(() => closedDays(rows.filter(r => r.time !== 999 * DAY), now, 3), /manquante/);
});
test("Base pool: pinned contract, right chain, liquid", () => {
  const good = { chainId: "base", baseToken: { address: "0xCBB7c0000ab88b473b1f5afd9ef808440eed33bf" }, quoteToken: { symbol: "USDC" }, liquidity: { usd: 5e6 }, priceUsd: "50000" };
  const a = TOKENS.BTC.address;
  assert.equal(selectBasePool([good], a), good);
  for (const bad of [{ chainId: "ethereum" }, { baseToken: { address: "0x1" } }, { liquidity: { usd: 10 } }, { quoteToken: { symbol: "SCAM" } }, { priceUsd: "0" }])
    assert.equal(selectBasePool([{ ...good, ...bad }], a), null);
});

const T0 = 20000 * DAY + 300;
function setup(t, start = T0) {
  t.mock.timers.enable({ apis: ["Date"], now: start * 1000 });
  const m = { closes: { BTC: rising, ETH: rising }, spot: { BTC: 150, ETH: 150 }, dex: {}, coinbase: true, calls: 0 };
  t.mock.method(globalThis, "fetch", async input => {
    const url = new URL(input), a = /BTC|XBT|cbb7/i.test(url.href) ? "BTC" : "ETH"; m.calls++;
    const today = Math.floor(Date.now() / 1000 / DAY);
    const rows = [...m.closes[a].map((c, i) => [(today - 201 + i) * DAY, c]), [today * DAY, m.spot[a]]];
    if (url.host === "api.exchange.coinbase.com") return m.coinbase ? Response.json(rows.map(([t, c]) => [t, 0, 0, 0, c, 0]).reverse()) : new Response("", { status: 500 });
    if (url.host === "api.kraken.com") return Response.json({ error: [], result: { X: rows.map(([t, c]) => [t, "0", "0", "0", String(c)]), last: 1 } });
    assert.ok(url.pathname.includes("/base/"));
    if (m.dexDown) return new Response("", { status: 429 });
    return Response.json([{ chainId: "base", pairAddress: "0xpool", baseToken: { address: TOKENS[a].address }, quoteToken: { symbol: "USDC" }, liquidity: { usd: 5e6 }, priceUsd: String(m.dex[a] ?? m.spot[a]) }]);
  });
  const ctx = fakeCtx(), state = new TrendState(ctx, {});
  const call = async (path, method = "POST") => (await state.fetch(new Request("https://t/" + path, { method }))).json();
  return { m, ctx, state, call, at: s => t.mock.timers.setTime(s * 1000) };
}
test("bot: buys on its own, trades once a day, then closes with a loss when the trend breaks", async t => {
  const { m, call, at } = setup(t);
  assert.equal((await call("cycle")).cycle, "disabled");
  assert.equal(m.calls, 0);
  await call("start");
  const first = await call("cycle");
  assert.equal(first.cycle, "traded");
  assert.deepEqual(first.trades, 2);
  at(T0 + 3600);
  m.closes = { BTC: falling, ETH: falling };
  assert.equal((await call("cycle")).cycle, "valued");
  at(T0 + DAY); m.spot = { BTC: 120, ETH: 120 };
  const exit = await call("cycle");
  assert.equal(exit.trades, 2);
  assert.ok(exit.positions.every(p => p.units === 0));
  assert.ok(exit.realized_pnl < -38 && exit.realized_pnl > -42);
  near(exit.cash, 200 + exit.realized_pnl, 1e-6);
  near(exit.hold_return_pct, -20, 1e-6);
  const s = await call("status", "GET");
  assert.equal(s.trade_count, 4); assert.equal(s.history.length, 2);
});
test("bot: simultaneous cycles trade only once", async t => {
  const { call } = setup(t); await call("start");
  await Promise.all([call("cycle"), call("cycle"), call("cycle")]);
  assert.equal((await call("status", "GET")).trade_count, 2);
});
test("bot: falls back to Kraken, refuses an inconsistent price and retries", async t => {
  const { m, call } = setup(t); await call("start");
  m.coinbase = false; m.dex.BTC = 160;
  const bad = await call("cycle");
  assert.match(bad.error, /incohérent/);
  let s = await call("status", "GET");
  assert.equal(s.trade_count, 0); assert.match(s.last_error.text, /incohérent/);
  m.dex = {};
  s = await call("cycle");
  assert.equal(s.cycle, "traded"); assert.equal(s.last_error, null); assert.equal(s.positions[0].signal.source, "Kraken");
});
test("bot: stopping keeps the positions and the money", async t => {
  const { call, at } = setup(t); await call("start"); const a = await call("cycle"); await call("stop"); at(T0 + DAY);
  assert.equal((await call("cycle")).cycle, "disabled");
  const b = await call("start"); assert.equal(b.cash, a.cash); assert.equal(b.positions[0].units, a.positions[0].units);
});
test("the scheduled run drives the bot only, and foreign websites cannot", async t => {
  const { state, call } = setup(t), env = { TREND_STATE: namespace(state) }; await call("start");
  await worker.scheduled({}, env);
  assert.equal((await call("status", "GET")).trade_count, 2);
  const r = await worker.fetch(new Request("https://app/api/bot/stop", { method: "POST", headers: { origin: "https://evil" } }), env);
  assert.equal(r.status, 403);
  assert.equal((await worker.fetch(new Request("https://app/api/bot/status"), env)).status, 200);
});
test("bot: a DexScreener rate limit does not block the cycle", async t => {
  const { m, call } = setup(t); await call("start"); m.dexDown = true;
  const r = await call("cycle");
  assert.equal(r.cycle, "traded"); assert.equal(r.trades, 2); assert.equal(r.last_error, null);
  assert.equal(r.positions[0].signal.price_source, "Coinbase (secours)");
});
test("bot: without any current price, nothing is bought", async t => {
  const { m, call } = setup(t); await call("start"); m.dexDown = true; m.spot = { BTC: 0, ETH: 0 };
  assert.match((await call("cycle")).error, /indisponible/);
  assert.equal((await call("status", "GET")).trade_count, 0);
});
