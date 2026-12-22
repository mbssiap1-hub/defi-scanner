// Pure market-data helpers: token identity, pool selection, OHLCV parsing and
// clock-aligned aggregation. No storage and no network access here.

export const NETWORK = "ethereum";
export const SOURCE_SECONDS = 600;
// Leave the provider time to finalise a candle before storing or using it.
export const SETTLE_SECONDS = 120;
export const PRICE_MAX_AGE_MS = 20 * 60 * 1000;
export const TIMEFRAMES = Object.freeze([
  { label: "30m", seconds: 1800 }, { label: "1h", seconds: 3600 },
  { label: "2h", seconds: 7200 }, { label: "4h", seconds: 14400 }
]);

// Anyone can deploy a token called "DOGE" or "PEPE", so tokens are identified by
// contract, never by symbol. DOGE has no native Ethereum version. On 2026-12-22 the
// contract named "DOGE / Dogecoin" (0x4206...668f) was dead (price ~1e-26 USD, 518 USD
// of liquidity). WDOGE below was the only liquid one and tracked DOGE within ~2%.
export const TOKENS = Object.freeze({
  DOGE: "0x35a532d376ffd9a705d0bb319532837337a398e7",
  PEPE: "0x6982508145454ce325ddbe47a25d4ec3d2311933"
});
export const MIN_LIQUIDITY_USD = 100000;
export const SYMBOLS = Object.freeze(Object.keys(TOKENS));

const sameAddress = (a, b) => String(a || "").toLowerCase() === String(b || "").toLowerCase();

// Keep the pool already followed while it stays reasonably liquid: switching pool
// means starting its candle history again.
export function selectPool(pairs, symbol, currentPool = null) {
  const valid = (Array.isArray(pairs) ? pairs : []).filter(p =>
    p?.chainId === NETWORK && p.pairAddress && Number(p.priceUsd) > 0 &&
    sameAddress(p.baseToken?.address, TOKENS[symbol]) && Number(p.liquidity?.usd || 0) >= MIN_LIQUIDITY_USD
  ).sort((a, b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
  if (!valid.length) return null;
  const current = currentPool && valid.find(p => sameAddress(p.pairAddress, currentPool));
  if (current && Number(current.liquidity?.usd || 0) >= 0.5 * Number(valid[0].liquidity?.usd || 0)) return current;
  return valid[0];
}

// Unix seconds from seconds, milliseconds, numeric strings or ISO dates.
export function toUnixSeconds(raw) {
  if (raw === null || raw === undefined || raw === "") return NaN;
  let value = Number(raw);
  if (!Number.isFinite(value)) value = Date.parse(raw) / 1000;
  else if (value > 1e12) value /= 1000;
  return Math.floor(value);
}

// Returns valid, settled, clock-aligned 10-minute candles and the rejected count.
export function parseOhlcv(payload, nowSeconds) {
  const rows = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data
    : Array.isArray(payload?.ohlcv) ? payload.ohlcv : [];
  const byTime = new Map();
  let rejected = 0, unsettled = 0;
  for (const row of rows) {
    const time = toUnixSeconds(row?.time_open ?? row?.timestamp ?? row?.time);
    const c = { time, open: Number(row?.open), high: Number(row?.high), low: Number(row?.low),
      close: Number(row?.close), volume: Number(row?.volume) };
    if (!Number.isFinite(time) || time % SOURCE_SECONDS !== 0 ||
        ![c.open, c.high, c.low, c.close, c.volume].every(Number.isFinite) || c.low <= 0 ||
        c.high < Math.max(c.open, c.close) || c.low > Math.min(c.open, c.close) || c.volume < 0) {
      rejected++; continue;
    }
    if (time + SOURCE_SECONDS + SETTLE_SECONDS > nowSeconds) { unsettled++; continue; }
    byTime.set(time, c);
  }
  return { received: rows.length, rejected, unsettled,
    candles: [...byTime.values()].sort((a, b) => a.time - b.time) };
}

// Aggregates 10-minute candles on UTC clock boundaries. DEX sources emit no candle
// for a slot without swaps, so missing slots are tolerated up to a third of the
// bucket and are never filled with made-up prices. `throughSeconds` is the time up
// to which data was really fetched: later buckets are excluded as incomplete.
export function aggregateAligned(candles, targetSeconds, throughSeconds, minCoverage = 2 / 3) {
  const slots = targetSeconds / SOURCE_SECONDS;
  const buckets = new Map();
  for (const c of candles) {
    const start = Math.floor(c.time / targetSeconds) * targetSeconds;
    if (start + targetSeconds + SETTLE_SECONDS > throughSeconds) continue;
    if (!buckets.has(start)) buckets.set(start, []);
    buckets.get(start).push(c);
  }
  return [...buckets.entries()].sort((a, b) => a[0] - b[0])
    .filter(([, group]) => group.length >= Math.ceil(slots * minCoverage - 1e-9))
    .map(([time, group]) => {
      group.sort((a, b) => a.time - b.time);
      return { time, open: group[0].open, high: Math.max(...group.map(c => c.high)),
        low: Math.min(...group.map(c => c.low)), close: group.at(-1).close,
        volume: group.reduce((s, c) => s + c.volume, 0), slots: group.length };
    });
}

// The last 20-candle window must be nearly continuous and end on the most recent
// closed bucket. Otherwise a "signal" would describe an old or patchy market.
export function checkWindow(candles, targetSeconds, nowSeconds, period = 20) {
  if (candles.length < period + 1) return { ok: false, decision: "NOT_READY", reason: `${candles.length} bougies agrégées sur ${period + 1} nécessaires` };
  const last = candles.at(-1);
  const age = nowSeconds - (last.time + targetSeconds);
  if (age >= targetSeconds + SETTLE_SECONDS) return { ok: false, decision: "STALE_CANDLES", reason: `Dernière bougie clôturée depuis ${Math.round(age / 60)} min, signal non fiable` };
  const span = (last.time - candles.at(-period).time) / targetSeconds + 1;
  if (span > period + 2) return { ok: false, decision: "GAPS", reason: `Trop de bougies manquantes (${span - period} sur la fenêtre)` };
  return { ok: true };
}
