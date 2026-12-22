// Replays src/trend.mjs, the code used by the live bot, on daily Coinbase prices.
// Usage: node tools/backtest-trend.mjs [start] [end]   (dates, default 2018-03-10 to today)
import { TREND, trendSignal, rebalance, equityOf } from "../src/trend.mjs";
const DAY = 86400, WARMUP = TREND.min_history + 1;
const from = Date.parse(process.argv[2] || "2018-03-10") / 1000, to = Math.floor((process.argv[3] ? Date.parse(process.argv[3]) : Date.now()) / 1000 / DAY) * DAY;

async function history(pair) {
  const rows = new Map();
  for (let t = from - WARMUP * DAY; t < to; t += 300 * DAY) {
    const q = `start=${new Date(t * 1000).toISOString()}&end=${new Date(Math.min(t + 299 * DAY, to) * 1000).toISOString()}`;
    const r = await fetch(`https://api.exchange.coinbase.com/products/${pair}/candles?granularity=86400&${q}`, { headers: { "user-agent": "backtest" } });
    if (!r.ok) throw new Error(pair + " HTTP " + r.status);
    for (const c of await r.json()) rows.set(c[0], { open: c[3], close: c[4] });
    await new Promise(r => setTimeout(r, 200));
  }
  return rows;
}
const data = { BTC: await history("BTC-USD"), ETH: await history("ETH-USD") };
const days = [];
for (let t = from - WARMUP * DAY; t < to; t += DAY) {
  if (!data.BTC.has(t) || !data.ETH.has(t)) throw new Error("Missing day " + new Date(t * 1000).toISOString());
  days.push(t);
}
const at = (a, i, k) => data[a].get(days[i])[k], map = f => Object.fromEntries(TREND.assets.map(a => [a, f(a)]));

function run(start, end) {
  let book = { cash: 200, holdings: {} }, peak = 200, dd = 0, value = 200, trades = 0, fees = 0, holdPeak = 200, holdDd = 0, hold = 200;
  for (let i = start; i < end; i++) {
    // Signal on the previous close, execution at today's open, valuation at today's close.
    const exposures = map(a => trendSignal(days.slice(i - TREND.min_history, i).map(t => data[a].get(t).close)).exposure);
    const r = rebalance(book, map(a => at(a, i, "open")), exposures);
    book = r.book; trades += r.trades.length; fees += r.trades.reduce((s, t) => s + t.fee, 0);
    value = equityOf(book, map(a => at(a, i, "close"))); peak = Math.max(peak, value); dd = Math.max(dd, 1 - value / peak);
    hold = TREND.assets.reduce((s, a) => s + 100 * at(a, i, "close") / at(a, start, "open"), 0); holdPeak = Math.max(holdPeak, hold); holdDd = Math.max(holdDd, 1 - hold / holdPeak);
  }
  const pct = x => (x * 100).toFixed(1) + "%";
  return { bot: pct(value / 200 - 1), bot_max_drawdown: pct(dd), hold: pct(hold / 200 - 1), hold_max_drawdown: pct(holdDd), orders: trades, fees: fees.toFixed(2) };
}
const out = { all: run(WARMUP, days.length) };
for (let i = WARMUP; i < days.length;) {
  const year = new Date(days[i] * 1000).getUTCFullYear(), next = days.findIndex(t => new Date(t * 1000).getUTCFullYear() > year), end = next < 0 ? days.length : next;
  out[year] = run(i, end); i = end;
}
console.table(out);
