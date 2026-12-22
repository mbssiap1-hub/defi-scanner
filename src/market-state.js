// Durable Object that stores real market data: DexScreener prices and DexPaprika
// 10-minute candles, for DOGE and PEPE on Ethereum only.
import { NETWORK, SOURCE_SECONDS, SYMBOLS, TIMEFRAMES, TOKENS, PRICE_MAX_AGE_MS, MIN_LIQUIDITY_USD,
  GAS_FALLBACK, GAS_MAX_AGE_MS, gasCost, selectPool, parseOhlcv, aggregateAligned } from "./market-data.mjs";
import { ACTIVE, STRATEGIES, backtestBollinger55 } from "./bollinger55.mjs";

const DAY = 24 * 60 * 60;
const HISTORY_SECONDS = 7 * DAY - 3600; // the free DexPaprika plan refuses anything older than 7 days
const RETENTION_SECONDS = 30 * DAY;   // kept in storage
const REFRESH_INTERVAL_MS = 5 * 60 * 1000;
const PAGE_LIMIT = 366;               // DexPaprika maximum per request
const MAX_PAGES = 4;
const OVERLAP_SECONDS = 6 * SOURCE_SECONDS;
const API_TIMEOUT_MS = 10000;
const ETHEREUM_RPC = "https://ethereum-rpc.publicnode.com"; // read-only, no account involved

const message = error => String(error?.message || error);
const isQuotaError = error => message(error).includes("Exceeded allowed rows written");

export class MarketState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    // SQLite schema is initialized once per Durable Object, not on every wake-up.
    ctx.blockConcurrencyWhile(async () => {
      try {
        if (await ctx.storage.get("market_schema_v1")) return;
        this.sql.exec(`CREATE TABLE IF NOT EXISTS snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT, collected_at INTEGER NOT NULL, symbol TEXT NOT NULL,
          chain_id TEXT, pair_address TEXT, price_usd REAL, liquidity_usd REAL, volume_24h REAL,
          change_5m REAL, change_1h REAL, change_24h REAL)`);
        this.sql.exec("CREATE INDEX IF NOT EXISTS idx_snapshots_time ON snapshots(collected_at)");
        this.sql.exec(`CREATE TABLE IF NOT EXISTS ohlcv_candles (
          network TEXT NOT NULL, pool_address TEXT NOT NULL, symbol TEXT NOT NULL, timeframe TEXT NOT NULL,
          candle_time INTEGER NOT NULL, open REAL NOT NULL, high REAL NOT NULL, low REAL NOT NULL,
          close REAL NOT NULL, volume REAL NOT NULL,
          PRIMARY KEY (network,pool_address,timeframe,candle_time))`);
        this.sql.exec(`CREATE TABLE IF NOT EXISTS ohlcv_runs (
          attempted_at INTEGER NOT NULL, source TEXT NOT NULL, network TEXT, pool_address TEXT,
          symbol TEXT, candles_saved INTEGER NOT NULL, error TEXT)`);
        this.sql.exec(`CREATE TABLE IF NOT EXISTS collection_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT, attempted_at INTEGER NOT NULL, source TEXT NOT NULL,
          symbols_saved INTEGER NOT NULL, error_count INTEGER NOT NULL, errors TEXT NOT NULL)`);
        await ctx.storage.put("market_schema_v1", true);
      } catch (error) {
        // Existing data stays readable when the daily write quota is exhausted.
        if (!isQuotaError(error)) throw error;
      }
    });
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/refresh" && request.method === "POST") return await this.refresh(request.headers.get("x-collection-source") || "manual");
      if (pathname === "/paper-data") return json(await this.marketData());
      if (pathname === "/market-status") return json(await this.marketStatus());
      if (pathname === "/bollinger55/backtest") return json(await this.backtest());
      return json({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      console.error("MarketState", pathname, message(error));
      return json({ ok: false, error: isQuotaError(error)
        ? "Quota quotidien d'écritures Cloudflare atteint. Il est remis à zéro à 00:00 UTC." : message(error) }, 503);
    }
  }

  latestSnapshot(symbol) {
    return this.sql.exec(
      "SELECT * FROM snapshots WHERE symbol=? AND chain_id=? ORDER BY collected_at DESC LIMIT 1", symbol, NETWORK
    ).toArray()[0] || null;
  }

  candles(pool, sinceSeconds = 0) {
    return this.sql.exec(
      "SELECT candle_time AS time,open,high,low,close,volume FROM ohlcv_candles WHERE network=? AND pool_address=? AND timeframe='10m' AND candle_time>=? ORDER BY candle_time",
      NETWORK, pool, sinceSeconds).toArray();
  }

  // ---- Collection ---------------------------------------------------------

  async refresh(source) {
    const now = Date.now();
    const last = Number(await this.ctx.storage.get("market_last_refresh") || 0);
    if (now - last < REFRESH_INTERVAL_MS) {
      const wait = Math.ceil((REFRESH_INTERVAL_MS - (now - last)) / 1000);
      return json({ ok: true, throttled: true, retry_after_seconds: wait,
        note: `Données déjà actualisées il y a moins de 5 minutes. Nouvelle collecte possible dans ${wait} s.` });
    }
    await this.ctx.storage.put("market_last_refresh", now);
    this.rowsWritten = 1;
    const prices = await Promise.all(SYMBOLS.map(symbol => this.collectPrice(symbol, now)));
    const gas = await this.collectGas(prices.find(p => p.eth_usd)?.eth_usd, now);
    const ohlcv = [];
    for (const symbol of SYMBOLS) ohlcv.push(await this.collectCandles(symbol, source, now));
    const errors = prices.filter(p => p.error).map(p => `${p.symbol}: ${p.error}`);
    if (errors.length) this.write(
      "INSERT INTO collection_runs (attempted_at,source,symbols_saved,error_count,errors) VALUES (?,?,?,?,?)",
      now, source, prices.length - errors.length, errors.length, JSON.stringify(errors));
    await this.cleanup(now);
    const all = [...prices, ...ohlcv];
    return json({ ok: all.some(x => !x.error), complete: all.every(x => !x.error), throttled: false, collected_at: now,
      duration_ms: Date.now() - now, rows_written: this.rowsWritten, prices, ohlcv, gas });
  }

  async collectGas(ethUsd, now) {
    try {
      if (!ethUsd) throw new Error("prix ETH indisponible");
      const response = await fetch(ETHEREUM_RPC, { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_gasPrice", params: [] }), signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      if (!response.ok) throw new Error("RPC HTTP " + response.status);
      const wei = Number((await response.json()).result);
      const gas = { per_side: Number(gasCost(wei, ethUsd).toFixed(4)), gwei: Number((wei / 1e9).toFixed(4)), eth_usd: Math.round(ethUsd), at: now };
      await this.ctx.storage.put("gas_estimate", gas);
      this.rowsWritten++;
      return gas;
    } catch (error) { return { error: "Gaz : " + message(error) }; }
  }

  async currentGas() {
    const gas = await this.ctx.storage.get("gas_estimate");
    return gas && Date.now() - gas.at <= GAS_MAX_AGE_MS ? gas : { per_side: GAS_FALLBACK, estimated: true };
  }

  write(statement, ...params) {
    const written = this.sql.exec(statement, ...params).rowsWritten;
    this.rowsWritten += written;
    return written;
  }

  async collectPrice(symbol, now) {
    const started = Date.now();
    const result = { symbol, source: "DexScreener", token_address: TOKENS[symbol] };
    try {
      const response = await fetch(`https://api.dexscreener.com/token-pairs/v1/${NETWORK}/${TOKENS[symbol]}`,
        { headers: { accept: "application/json" }, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
      result.http_status = response.status;
      if (!response.ok) throw new Error("DexScreener HTTP " + response.status);
      const pairs = await response.json();
      const pair = selectPool(pairs, symbol, this.latestSnapshot(symbol)?.pair_address);
      result.pairs_received = Array.isArray(pairs) ? pairs.length : 0;
      if (!pair) throw new Error(`Aucun pool Ethereum avec au moins ${MIN_LIQUIDITY_USD} $ de liquidité`);
      this.write(
        "INSERT INTO snapshots (collected_at,symbol,chain_id,pair_address,price_usd,liquidity_usd,volume_24h,change_5m,change_1h,change_24h) VALUES (?,?,?,?,?,?,?,?,?,?)",
        now, symbol, NETWORK, pair.pairAddress, Number(pair.priceUsd), Number(pair.liquidity?.usd || 0),
        Number(pair.volume?.h24 || 0), Number(pair.priceChange?.m5 ?? 0), Number(pair.priceChange?.h1 ?? 0), Number(pair.priceChange?.h24 ?? 0));
      Object.assign(result, { pool_address: pair.pairAddress, dex: pair.dexId || null, quote: pair.quoteToken?.symbol || null,
        price_usd: Number(pair.priceUsd),
        eth_usd: pair.quoteToken?.symbol === "WETH" && Number(pair.priceNative) > 0 ? Number(pair.priceUsd) / Number(pair.priceNative) : null,
        liquidity_usd: Number(pair.liquidity?.usd || 0), volume_24h_usd: Number(pair.volume?.h24 || 0) });
    } catch (error) { result.error = message(error); }
    result.duration_ms = Date.now() - started;
    return result;
  }

  async collectCandles(symbol, source, now) {
    const started = Date.now();
    const pool = this.latestSnapshot(symbol)?.pair_address || null;
    const result = { symbol, source: "DexPaprika", pool_address: pool, candles_saved: 0, candles_received: 0, candles_rejected: 0, pages: 0 };
    try {
      if (!pool) throw new Error("Aucun pool Ethereum connu, prix à collecter d'abord");
      const cooldown = Number(await this.ctx.storage.get("dexpaprika_cooldown_until") || 0);
      if (now < cooldown) throw new Error(`DexPaprika en pause encore ${Math.ceil((cooldown - now) / 1000)} s (limite de débit)`);
      const nowSeconds = Math.floor(now / 1000);
      const newest = this.sql.exec(
        "SELECT MAX(candle_time) AS t FROM ohlcv_candles WHERE network=? AND pool_address=? AND timeframe='10m'", NETWORK, pool).toArray()[0]?.t;
      // Overlap a little to catch late candles: known ones are ignored and cost no write.
      let start = Math.max(nowSeconds - HISTORY_SECONDS, newest ? newest - OVERLAP_SECONDS : 0);
      start -= start % SOURCE_SECONDS;
      let complete = false;
      while (!complete && result.pages < MAX_PAGES) {
        const headers = { accept: "application/json" };
        if (this.env.DEXPAPRIKA_API_KEY) headers.Authorization = this.env.DEXPAPRIKA_API_KEY;
        const response = await fetch(`https://api.dexpaprika.com/networks/${NETWORK}/pools/${pool}/ohlcv?start=${start}&interval=10m&limit=${PAGE_LIMIT}`,
          { headers, signal: AbortSignal.timeout(API_TIMEOUT_MS) });
        result.pages++;
        result.http_status = response.status;
        if (response.status === 429) {
          const wait = Math.max(60, Number(response.headers.get("retry-after")) || 0);
          await this.ctx.storage.put("dexpaprika_cooldown_until", now + wait * 1000);
          this.rowsWritten++;
        }
        if (!response.ok) throw new Error(`DexPaprika HTTP ${response.status}: ${(await response.text()).slice(0, 150)}`);
        const parsed = parseOhlcv(await response.json(), nowSeconds);
        result.candles_received += parsed.received;
        result.candles_rejected += parsed.rejected;
        for (const c of parsed.candles) {
          if (this.write("INSERT OR IGNORE INTO ohlcv_candles (network,pool_address,symbol,timeframe,candle_time,open,high,low,close,volume) VALUES (?,?,?,'10m',?,?,?,?,?,?)",
            NETWORK, pool, symbol, c.time, c.open, c.high, c.low, c.close, c.volume)) result.candles_saved++;
        }
        const lastTime = parsed.candles.at(-1)?.time;
        complete = parsed.received < PAGE_LIMIT || parsed.unsettled > 0 || lastTime === undefined;
        if (!complete) start = lastTime + SOURCE_SECONDS;
      }
      if (result.candles_received && result.candles_rejected === result.candles_received) throw new Error("Format OHLCV inattendu, toutes les bougies sont rejetées");
      if (!newest && !result.candles_saved) throw new Error("Aucune bougie disponible pour ce pool");
      if (complete) {
        // Remember how far data was really checked: no candle can also mean no swap.
        const through = await this.ctx.storage.get("ohlcv_fetched_through") || {};
        await this.ctx.storage.put("ohlcv_fetched_through", { ...through, [pool.toLowerCase()]: nowSeconds });
        this.rowsWritten++;
      } else result.note = "Historique partiel, à compléter à la prochaine actualisation";
    } catch (error) {
      result.error = message(error);
      this.write("INSERT INTO ohlcv_runs VALUES (?,?,?,?,?,?,?)", now, source, NETWORK, pool, symbol, result.candles_saved, result.error);
    }
    result.duration_ms = Date.now() - started;
    return result;
  }

  async cleanup(now) {
    if (now - Number(await this.ctx.storage.get("market_retention_cleanup_at") || 0) < DAY * 1000) return;
    const cutoff = now - RETENTION_SECONDS * 1000;
    this.write("DELETE FROM snapshots WHERE collected_at < ?", cutoff);
    this.write("DELETE FROM collection_runs WHERE attempted_at < ?", cutoff);
    this.write("DELETE FROM ohlcv_runs WHERE attempted_at < ?", cutoff);
    this.write("DELETE FROM ohlcv_candles WHERE candle_time < ?", Math.floor(cutoff / 1000));
    await this.ctx.storage.put("market_retention_cleanup_at", now);
    this.rowsWritten++;
  }

  // ---- Reading ------------------------------------------------------------

  // One entry per Ethereum pool with stored candles, plus the pool currently followed.
  async marketData(sinceSeconds = Math.floor(Date.now() / 1000) - 10 * DAY) {
    const through = await this.ctx.storage.get("ohlcv_fetched_through") || {};
    const known = this.sql.exec(
      "SELECT DISTINCT pool_address,symbol FROM ohlcv_candles WHERE network=? AND timeframe='10m' AND symbol IN ('DOGE','PEPE')", NETWORK).toArray();
    const pools = [];
    for (const symbol of SYMBOLS) {
      const followed = this.latestSnapshot(symbol)?.pair_address || null;
      const addresses = new Set(known.filter(k => k.symbol === symbol).map(k => k.pool_address));
      if (followed) addresses.add(followed);
      for (const address of addresses) {
        const candles = this.candles(address, sinceSeconds);
        const last = candles.at(-1);
        const fetched = through[address.toLowerCase()] ?? (last ? last.time + SOURCE_SECONDS : 0);
        const snapshot = this.sql.exec(
          "SELECT * FROM snapshots WHERE symbol=? AND chain_id=? AND pair_address=? ORDER BY collected_at DESC LIMIT 1", symbol, NETWORK, address).toArray()[0];
        let price = snapshot ? { usd: snapshot.price_usd, at: snapshot.collected_at, source: "DexScreener" } : null;
        // When DexScreener is unavailable, the close of the last real candle is a valid
        // observed price. It is dated at the candle end, so freshness rules still apply.
        const closedAt = last ? (last.time + SOURCE_SECONDS) * 1000 : 0;
        if (last && (!price || (Date.now() - price.at > PRICE_MAX_AGE_MS && closedAt > price.at)))
          price = { usd: last.close, at: closedAt, source: "DexPaprika (dernière clôture)" };
        pools.push({ symbol, network: NETWORK, pool_address: address, followed: address === followed,
          token_address: TOKENS[symbol], price, liquidity_usd: snapshot?.liquidity_usd ?? null,
          volume_24h_usd: snapshot?.volume_24h ?? null, fetched_through: fetched, candles });
      }
    }
    const missing = SYMBOLS.filter(s => !pools.some(p => p.symbol === s && p.followed));
    return { ok: true, network: NETWORK, generated_at: Date.now(), gas: await this.currentGas(), pools, missing };
  }

  async marketStatus() {
    const now = Date.now();
    const { pools, missing, gas } = await this.marketData(0);
    const age = ms => ms ? Math.round((now - ms) / 60000) : null;
    return { ok: true, network: NETWORK, generated_at: now, missing, gas,
      last_refresh: Number(await this.ctx.storage.get("market_last_refresh") || 0) || null,
      pools: pools.map(({ candles, ...pool }) => ({ ...pool, price_age_minutes: age(pool.price?.at),
        candles_10m: candles.length, first_candle: candles[0]?.time ?? null, last_candle: candles.at(-1)?.time ?? null,
        last_candle_age_minutes: age(candles.length ? (candles.at(-1).time + SOURCE_SECONDS) * 1000 : 0),
        aggregated: Object.fromEntries(TIMEFRAMES.map(tf => [tf.label, aggregateAligned(candles, tf.seconds, pool.fetched_through).length])) })),
      recent_errors: this.sql.exec("SELECT attempted_at,symbol,pool_address,error FROM ohlcv_runs WHERE error IS NOT NULL AND network=? ORDER BY attempted_at DESC LIMIT 5", NETWORK).toArray() };
  }

  async backtest() {
    const { pools, gas } = await this.marketData(0);
    const results = [];
    for (const pool of pools) for (const tf of TIMEFRAMES) {
      const candles = aggregateAligned(pool.candles, tf.seconds, pool.fetched_through);
      const head = { symbol: pool.symbol, network: NETWORK, pool_address: pool.pool_address, timeframe: tf.label, candles: candles.length };
      if (candles.length < 21) { results.push({ ...head, ready: false, reason: "Moins de 21 bougies agrégées" }); continue; }
      results.push({ ...head, ready: true, ...backtestBollinger55(candles, { ...STRATEGIES[ACTIVE.strategy], initialCapital: 200, stake: ACTIVE.stake, feeRatePerSide: 0.008, gasPerSide: gas.per_side }) });
    }
    return { ok: true, mode: "historical-backtest-only", source: "DexPaprika 10m, agrégation alignée UTC", live_trading: false, results };
  }
}

export function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
