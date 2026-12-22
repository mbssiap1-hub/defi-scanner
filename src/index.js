import { aggregateCandles } from "./strategy.mjs";
import { backtestBollinger55 } from "./bollinger55.mjs";
import { DASHBOARD_HTML, DASHBOARD_MANIFEST, DASHBOARD_SW } from "./dashboard.js";
import { PaperState } from "./paper-state.js";
export { PaperState } from "./paper-state.js";
const SYMBOLS = ["DOGE","PEPE"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if ((url.pathname === "/" || url.pathname === "/index.html") && request.method === "GET") {
      return new Response(DASHBOARD_HTML, { headers: { "content-type":"text/html; charset=utf-8", "cache-control":"no-store" } });
    }
    if (url.pathname === "/manifest.webmanifest" && request.method === "GET") {
      return new Response(DASHBOARD_MANIFEST, { headers: { "content-type":"application/manifest+json; charset=utf-8", "cache-control":"public, max-age=3600" } });
    }
    if (url.pathname === "/sw.js" && request.method === "GET") {
      return new Response(DASHBOARD_SW, { headers: { "content-type":"application/javascript; charset=utf-8", "cache-control":"no-cache", "service-worker-allowed":"/" } });
    }
    if (url.pathname === "/api/health" && request.method === "GET") {
      return json({ ok:true, service:"defi-scanner-cloud", mode:"ethereum-execution-preparation", symbols:SYMBOLS, collection:"disabled", live_trading:false });
    }
    if (url.pathname === "/api/paper/refresh-market" && request.method === "POST") {
      const id = env.MARKET_STATE.idFromName("global");
      const market = env.MARKET_STATE.get(id);
      const priceResponse = await market.fetch("https://state/collect", {method:"POST",headers:{"x-collection-source":"paper-refresh"}});
      const priceData = await priceResponse.json();
      const candleResponse = await market.fetch("https://state/collect-ohlcv", {method:"POST",headers:{"x-collection-source":"paper-refresh"}});
      const ohlcvData = await candleResponse.json();
      return json({ok:true,prices:{http_status:priceResponse.status,...priceData},ohlcv:{http_status:candleResponse.status,...ohlcvData},note:"Les deux collecteurs sont appelés indépendamment. Les limites de fréquence et de quota restent appliquées."});
    }
    if (url.pathname.startsWith("/api/paper/")) {
      const action = url.pathname.slice("/api/paper".length);
      if (!["/status","/start","/stop","/tick"].includes(action)) return json({ok:false,error:"Not found"},404);
      const id = env.PAPER_STATE.idFromName("ethereum-bollinger-paper");
      const state = env.PAPER_STATE.get(id);
      return state.fetch("https://paper" + action, {method:request.method});
    }
    if (url.pathname === "/api/ethereum/status" && request.method === "GET") {
      const rpc = env.ETHEREUM_RPC_URL;
      const wallet = env.EXECUTION_WALLET_ADDRESS || null;
      const contracts = {
        DOGE: env.ETHEREUM_DOGE_TOKEN_ADDRESS || null,
        PEPE: env.ETHEREUM_PEPE_TOKEN_ADDRESS || null
      };
      if (!rpc) return json({
        ok:true, network:"ethereum-mainnet", chain_id:1, capital_eur:200,
        assets:["DOGE","PEPE"], execution_mode:"LOCKED",
        checks:{rpc_configured:false,wallet_configured:Boolean(wallet),
          doge_contract_configured:Boolean(contracts.DOGE),pepe_contract_configured:Boolean(contracts.PEPE),
          signer_configured:false,live_orders_enabled:false},
        missing:["ETHEREUM_RPC_URL","EXECUTION_WALLET_ADDRESS","ETHEREUM_DOGE_TOKEN_ADDRESS","ETHEREUM_PEPE_TOKEN_ADDRESS"],
        message:"Moteur Ethereum déployé en mode verrouillé. Aucun achat ni signature ne peut être exécuté."
      });
      try {
        const response = await fetch(rpc, {method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method:"eth_chainId",params:[]})});
        if (!response.ok) throw new Error("RPC HTTP "+response.status);
        const result = await response.json();
        const chainId = Number(BigInt(result.result));
        return json({
          ok:true,network:chainId===1?"ethereum-mainnet":"wrong-network",chain_id:chainId,
          capital_eur:200,assets:["DOGE","PEPE"],execution_mode:"LOCKED",
          checks:{rpc_configured:true,mainnet_verified:chainId===1,wallet_configured:Boolean(wallet),
            doge_contract_configured:Boolean(contracts.DOGE),pepe_contract_configured:Boolean(contracts.PEPE),
            signer_configured:false,live_orders_enabled:false},
          message:chainId===1?"Ethereum Mainnet RPC joignable. Exécution verrouillée, aucune signature configurée.":"Le RPC configuré n'est pas Ethereum Mainnet."
        },chainId===1?200:409);
      } catch(error) {
        return json({ok:false,network:"ethereum-mainnet",execution_mode:"LOCKED",error:String(error?.message||error),live_orders_enabled:false},503);
      }
    }
    if (url.pathname === "/api/bollinger55/backtest" && request.method === "GET") {
      const id = env.MARKET_STATE.idFromName("global");
      const state = env.MARKET_STATE.get(id);
      try { return await state.fetch("https://state/bollinger55/backtest" + url.search); }
      catch (error) { return json({ok:false,error:"Bollinger analysis temporarily unavailable",detail:String(error?.message||error),live_trading:false},503); }
    }
    return json({error:"Not found",endpoints:["GET /api/health","GET /api/bollinger55/backtest","GET /api/paper/status","POST /api/paper/start","POST /api/paper/stop","POST /api/paper/tick"]},404);
  }
};

export class MarketState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // SQLite schema is initialized once per Durable Object, not on every wake-up.
    this.ready = ctx.blockConcurrencyWhile(async () => {
      try {
        if (await ctx.storage.get("market_schema_v1")) return;
        ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS snapshots (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          collected_at INTEGER NOT NULL,
          symbol TEXT NOT NULL,
          chain_id TEXT,
          pair_address TEXT,
          price_usd REAL,
          liquidity_usd REAL,
          volume_24h REAL,
          change_5m REAL,
          change_1h REAL,
          change_24h REAL
        )`);
        ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_snapshots_time ON snapshots(collected_at)");
        ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ohlcv_candles (
          network TEXT NOT NULL,
          pool_address TEXT NOT NULL,
          symbol TEXT NOT NULL,
          timeframe TEXT NOT NULL,
          candle_time INTEGER NOT NULL,
          open REAL NOT NULL,
          high REAL NOT NULL,
          low REAL NOT NULL,
          close REAL NOT NULL,
          volume REAL NOT NULL,
          PRIMARY KEY (network,pool_address,timeframe,candle_time)
        )`);
        ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ohlcv_runs (
          attempted_at INTEGER NOT NULL,
          source TEXT NOT NULL,
          network TEXT,
          pool_address TEXT,
          symbol TEXT,
          candles_saved INTEGER NOT NULL,
          error TEXT
        )`);
        ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS collection_runs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          attempted_at INTEGER NOT NULL,
          source TEXT NOT NULL,
          symbols_saved INTEGER NOT NULL,
          error_count INTEGER NOT NULL,
          errors TEXT NOT NULL
        )`);
        await ctx.storage.put("market_schema_v1", true);
      } catch (error) {
        // If the Free-tier write quota is exhausted, keep existing SQLite data
        // readable. Read-only endpoints such as backtesting can still work when
        // the schema was already initialized; writes remain blocked by Cloudflare.
        if (!String(error?.message || error).includes("Exceeded allowed rows written in Durable Objects free tier")) {
          throw error;
        }
      }
    });
  }
  async fetch(request) {
    await this.ready;
    const url = new URL(request.url);
    if (url.pathname === "/paper-data") {
      const assetsResponse = await this.fetch(new Request("https://state/analysis"));
      const analysis = await assetsResponse.json();
      const rows = this.ctx.storage.sql.exec(
        "SELECT network,pool_address,symbol,MAX(candle_time) AS latest FROM ohlcv_candles WHERE timeframe='10m' AND network='ethereum' AND symbol IN ('DOGE','PEPE') GROUP BY network,pool_address,symbol ORDER BY latest DESC LIMIT 20"
      ).toArray();
      const pools = rows.map(pool => ({
        network:pool.network,pool_address:pool.pool_address,symbol:pool.symbol,latest:pool.latest,
        candles:this.ctx.storage.sql.exec(
          "SELECT candle_time,open,high,low,close,volume FROM ohlcv_candles WHERE network=? AND pool_address=? AND timeframe='10m' ORDER BY candle_time ASC",
          pool.network,pool.pool_address
        ).toArray()
      }));
      return json({ok:true,assets:analysis.assets||[],pools,generated_at:Date.now()});
    }
    if (url.pathname === "/analysis") {
      const rows = this.ctx.storage.sql.exec(
        "SELECT * FROM snapshots ORDER BY collected_at DESC LIMIT 1000"
      ).toArray();
      const bySymbol = new Map();
      for (const row of rows) {
        if (!bySymbol.has(row.symbol)) bySymbol.set(row.symbol, []);
        bySymbol.get(row.symbol).push(row);
      }
      const now = Date.now();
      const assets = [];
      for (const [symbol, symbolSamples] of bySymbol) {
        const latest = symbolSamples[0];
        // Compare only observations of the exact same trading pair.
        // DexScreener symbol searches can return a different pair over time.
        const samples = symbolSamples.filter(x =>
          x.pair_address === latest.pair_address && x.chain_id === latest.chain_id
        );
        const changeAt = (minutes) => {
          const target = latest.collected_at - minutes * 60 * 1000;
          const previous = samples.find(x => x.collected_at <= target);
          if (!previous || !previous.price_usd) return null;
          return Number(((latest.price_usd / previous.price_usd - 1) * 100).toFixed(3));
        };
        const m5 = changeAt(5), m15 = changeAt(15), m60 = changeAt(60);
        let direction = "INSUFFICIENT_DATA";
        if (m5 !== null && m15 !== null) {
          if (m5 > 0.15 && m15 > 0.25) direction = "UPWARD_MOMENTUM";
          else if (m5 < -0.15 && m15 < -0.25) direction = "DOWNWARD_MOMENTUM";
          else direction = "MIXED_OR_FLAT";
        }
        assets.push({
          symbol, chain_id: latest.chain_id, pair_address: latest.pair_address,
          price_usd: latest.price_usd, liquidity_usd: latest.liquidity_usd,
          volume_24h_usd: latest.volume_24h, dex_change_5m_pct: latest.change_5m,
          dex_change_1h_pct: latest.change_1h, dex_change_24h_pct: latest.change_24h,
          observed_change_5m_pct: m5, observed_change_15m_pct: m15,
          observed_change_60m_pct: m60, direction,
          samples_available: samples.length, last_seen: latest.collected_at
        });
      }
      assets.sort((a,b) => (b.liquidity_usd || 0) - (a.liquidity_usd || 0));
      const lastRun = this.ctx.storage.sql.exec(
        "SELECT * FROM collection_runs ORDER BY attempted_at DESC LIMIT 1"
      ).toArray()[0] || null;
      return json({
        ok: true, mode: "simulation-only", generated_at: now,
        data_source: "DexScreener public API",
        note: "Directional labels are simple observations, not forecasts or trading advice. Historical changes require enough stored samples.",
        latest_collection: rows.length ? rows[0].collected_at : null,
        last_run: lastRun, asset_count: assets.length, assets
      });
    }
    if (url.pathname === "/bollinger55/backtest" && request.method === "GET") {
      const intervals = [{label:"5m",seconds:300},{label:"10m",seconds:600},{label:"15m",seconds:900},{label:"20m",seconds:1200},{label:"30m",seconds:1800},{label:"1h",seconds:3600},{label:"2h",seconds:7200},{label:"4h",seconds:14400}];
      const pools = this.ctx.storage.sql.exec(
        "SELECT network,pool_address,symbol,MAX(candle_time) AS latest_candle FROM ohlcv_candles WHERE timeframe='10m' AND symbol IN ('DOGE','PEPE') GROUP BY network,pool_address,symbol ORDER BY latest_candle DESC"
      ).toArray();
      const results = [];
      const gasByNetwork = { ethereum:3, solana:0.02, base:0.08, arbitrum:0.15, bsc:0.08, polygon:0.08, avalanche:0.15 };
      for (const pool of pools) {
        const rows = this.ctx.storage.sql.exec(
          "SELECT candle_time,open,high,low,close,volume FROM ohlcv_candles WHERE network=? AND pool_address=? AND timeframe='10m' ORDER BY candle_time ASC",
          pool.network,pool.pool_address
        ).toArray();
        const base = rows.map(r=>({time:Number(r.candle_time),open:Number(r.open),high:Number(r.high),low:Number(r.low),close:Number(r.close),volume:Number(r.volume)}));
        for (const interval of intervals) {
          let candles;
          if (interval.seconds === 300 || interval.seconds === 900) {
            results.push({symbol:pool.symbol,network:pool.network,pool_address:pool.pool_address,timeframe:interval.label,candles:0,ready:false,reason:"Impossible à reconstruire fidèlement depuis les bougies sources de 10 minutes. Aucune collecte supplémentaire n'est lancée."});
            continue;
          }
          candles = interval.seconds === 600 ? base : aggregateCandles(base,600,interval.seconds);
          if (candles.length < 20) {
            results.push({symbol:pool.symbol,network:pool.network,pool_address:pool.pool_address,timeframe:interval.label,candles:candles.length,ready:false,reason:"Moins de 20 bougies agrégées disponibles"});
            continue;
          }
          try {
            const result = backtestBollinger55(candles,{initialCapital:200,stake:25,feeRatePerSide:0.008,gasPerSide:gasByNetwork[pool.network]??0.25});
            results.push({symbol:pool.symbol,network:pool.network,pool_address:pool.pool_address,timeframe:interval.label,candles:candles.length,ready:true,...result});
          } catch(error) {
            results.push({symbol:pool.symbol,network:pool.network,pool_address:pool.pool_address,timeframe:interval.label,ready:false,error:String(error?.message||error)});
          }
        }
      }
      const symbolCoverage = Object.fromEntries(SYMBOLS.map(symbol=>[symbol,pools.filter(pool=>pool.symbol===symbol).length]));
      return json({ok:true,mode:"historical-backtest-only",source:"DexPaprika stored 10m OHLCV aggregated locally",symbols:["DOGE","PEPE"],symbol_coverage:symbolCoverage,timeframes:intervals.map(x=>x.label),timeframe_status:{supported_from_existing_10m:["10m","20m","30m","1h","2h","4h"],unavailable_without_new_source:["5m","15m"]},live_trading:false,simulation_orders:false,results});
    }
    if (url.pathname === "/backtest" && request.method === "GET") {
      const requestedSymbol = (url.searchParams.get("symbol") || "").toUpperCase();
      const latestPools = this.ctx.storage.sql.exec(
        "SELECT network,pool_address,symbol,MAX(candle_time) AS latest_candle FROM ohlcv_candles WHERE timeframe='10m' GROUP BY network,pool_address,symbol ORDER BY latest_candle DESC LIMIT 30"
      ).toArray().filter(p => !requestedSymbol || p.symbol.toUpperCase() === requestedSymbol);
      const results = [];
      for (const pool of latestPools) {
        const rows = this.ctx.storage.sql.exec(
          "SELECT candle_time,open,high,low,close,volume FROM ohlcv_candles WHERE network=? AND pool_address=? AND timeframe='10m' ORDER BY candle_time DESC LIMIT 500",
          pool.network, pool.pool_address
        ).toArray().reverse();
        const candles = rows.map(row => ({
          time:Number(row.candle_time),open:Number(row.open),high:Number(row.high),
          low:Number(row.low),close:Number(row.close),volume:Number(row.volume)
        }));
        const gasByNetwork = { ethereum:3, solana:0.02, base:0.08, arbitrum:0.15, bsc:0.08, polygon:0.08, avalanche:0.15 };
        try {
          const result = backtestHybrid(candles, {
            initialCapital:200, stake:25, variableRatePerSide:0.008,
            gasPerSide:gasByNetwork[pool.network] ?? 0.25,
            maxHoldingCandles:24
          });
          results.push({
            symbol:pool.symbol,network:pool.network,pool_address:pool.pool_address,
            candles: candles.length, ...result,
            trade_log: result.trade_log.slice(-30)
          });
        } catch (error) {
          results.push({symbol:pool.symbol,network:pool.network,candles:candles.length,error:String(error?.message||error)});
        }
      }
      return json({
        ok:true,mode:"historical-backtest-only",source:"DexPaprika stored 10m OHLCV",
        strategy:"V2 EMA/RSI/Bollinger/Donchian/ATR confluence",
        live_trading:false,simulation_orders:false,
        note:"Walk-forward historical simulation, entries at next candle open, estimated costs, no overlapping positions. Results are exploratory and do not establish future performance.",
        results
      });
    }
    if (url.pathname === "/strategy-data") {
      const latest = this.ctx.storage.sql.exec(
        "SELECT network,pool_address,symbol,timeframe,COUNT(*) AS candle_count,MAX(candle_time) AS latest_candle FROM ohlcv_candles GROUP BY network,pool_address,symbol,timeframe ORDER BY latest_candle DESC LIMIT 30"
      ).toArray();
      const lastRun = this.ctx.storage.sql.exec(
        "SELECT * FROM ohlcv_runs ORDER BY attempted_at DESC LIMIT 1"
      ).toArray()[0] || null;
      const cooldownUntil = Number((await this.ctx.storage.get("dexpaprika_cooldown_until")) || 0);
      const now = Date.now();
      const analyses = [];
      for (const pool of latest) {
        const rows = this.ctx.storage.sql.exec(
          "SELECT candle_time,open,high,low,close,volume FROM ohlcv_candles WHERE network=? AND pool_address=? AND timeframe='10m' ORDER BY candle_time DESC LIMIT 500",
          pool.network, pool.pool_address
        ).toArray().reverse();
        const tenMinute = rows.map(row => ({
          time: Number(row.candle_time), open: Number(row.open), high: Number(row.high),
          low: Number(row.low), close: Number(row.close), volume: Number(row.volume)
        }));
        const aggregationDiagnostics = diagnoseAggregation(tenMinute, 600, 1800);
        const thirtyMinute = aggregateCandles(tenMinute, 600, 1800);
        const ready = tenMinute.length >= 50 && thirtyMinute.length >= 50;
        let analysis = null, analysisError = null;
        if (ready) {
          try {
            const evaluated = evaluateHybridSignal(tenMinute, thirtyMinute);
            analysis = {
              direction: evaluated.direction,
              reasons: evaluated.reasons,
              indicators: {
                close: evaluated.indicators.close,
                ema20_10m: evaluated.indicators.ema20,
                ema50_10m: evaluated.indicators.ema50,
                rsi14_10m: Number(evaluated.indicators.rsi14.toFixed(2)),
                atr14_10m: evaluated.indicators.atr14,
                ema20_30m: evaluated.indicators.ema30mFast,
                ema50_30m: evaluated.indicators.ema30mSlow,
                volume_ratio: evaluated.indicators.volumeRatio,
                bollinger_width_expanding: evaluated.indicators.bollingerWidthExpanding
              },
              risk_distances: evaluated.risk
            };
          } catch (error) {
            analysisError = String(error?.message || error);
          }
        }
        analyses.push({
          network: pool.network, pool_address: pool.pool_address, symbol: pool.symbol,
          candles_10m: tenMinute.length, candles_30m: thirtyMinute.length,
          aggregation_diagnostics: aggregationDiagnostics,
          ready, direction: analysis?.direction || "INSUFFICIENT_DATA",
          analysis, error: analysisError
        });
      }
      return json({
        ok: true, mode: "data-validation-and-observation-only",
        source: "DexPaprika public Pool OHLCV API",
        timeframe: "10m", derived_timeframe: "30m",
        strategy_enabled: false, orders_enabled: false,
        retry_after_seconds: Math.max(0, Math.ceil((cooldownUntil - now) / 1000)),
        next_attempt_not_before: cooldownUntil > now ? new Date(cooldownUntil).toISOString() : null,
        rate_limit_count: Number((await this.ctx.storage.get("dexpaprika_429_count")) || 0),
        api_key_configured: Boolean(this.env.DEXPAPRIKA_API_KEY),
        requirements: { minimum_10m_candles: 50, minimum_30m_candles: 50, aggregation: "3 consecutive closed 10m candles; incomplete groups excluded" },
        note: "Signals are observational only. No simulated or real orders are created by this endpoint.",
        latest_run: lastRun, pools: latest, analyses
      });
    }
    if (url.pathname === "/status") {
      const rows = this.ctx.storage.sql.exec(
        "SELECT * FROM snapshots ORDER BY collected_at DESC LIMIT 100"
      ).toArray();
      const run = this.ctx.storage.sql.exec(
        "SELECT * FROM collection_runs ORDER BY attempted_at DESC LIMIT 1"
      ).toArray()[0] || null;
      const latest = rows.length ? rows[0].collected_at : null;
      return json({ ok: true, mode: "simulation-only", latest_collection: latest, count: rows.length, last_run: run, snapshots: rows });
    }
    if (url.pathname === "/collect-ohlcv" && request.method === "POST") {
      const now = Date.now();
      const lastAttempt = Number((await this.ctx.storage.get("ohlcv_last_attempt")) || 0);
      const minIntervalMs = 15 * 60 * 1000;
      if (lastAttempt && now - lastAttempt < minIntervalMs) {
        return json({
          ok:false, throttled:true,
          retry_after_seconds:Math.ceil((minIntervalMs-(now-lastAttempt))/1000)
        },429);
      }
      // Persist throttle independently of the failure journal: successful runs
      // are intentionally not written to SQLite.
      await this.ctx.storage.put("ohlcv_last_attempt", now);
      const cooldownUntil = Number((await this.ctx.storage.get("dexpaprika_cooldown_until")) || 0);
      if (now < cooldownUntil) {
        return json({
          ok:false, throttled:true, provider:"DexPaprika",
          retry_after_seconds:Math.ceil((cooldownUntil-now)/1000),
          note:"Collecte suspendue temporairement après une limitation du fournisseur."
        },429);
      }
      const apiKey = this.env.DEXPAPRIKA_API_KEY;
      if (!apiKey) {
        const errorText = "Secret DEXPAPRIKA_API_KEY absent dans Cloudflare";
        this.ctx.storage.sql.exec("INSERT INTO ohlcv_runs VALUES (?,?,?,?,?,?,?)",
          now, "cron", null, null, null, 0, errorText);
        return json({ok:false,candles_saved:0,error:errorText},500);
      }
      const latestPools = this.ctx.storage.sql.exec(
        "SELECT s.symbol,s.chain_id,s.pair_address,s.collected_at FROM snapshots s JOIN (SELECT symbol,MAX(collected_at) AS t FROM snapshots GROUP BY symbol) x ON x.symbol=s.symbol AND x.t=s.collected_at ORDER BY s.collected_at DESC"
      ).toArray();
      const networkMap = {
        ethereum:"ethereum", solana:"solana", base:"base", arbitrum:"arbitrum",
        bsc:"bsc", polygon:"polygon", avalanche:"avalanche", optimism:"optimism", sui:"sui"
      };
      const candidates = latestPools.filter(x => x.chain_id === "ethereum" && networkMap[x.chain_id] && x.pair_address && ["DOGE","PEPE"].includes(String(x.symbol).toUpperCase()));
      if (!candidates.length) {
        this.ctx.storage.sql.exec("INSERT INTO ohlcv_runs VALUES (?,?,?,?,?,?,?)",
          now, "cron", null, null, null, 0, "Aucun pool avec réseau DexPaprika pris en charge");
        return json({ok:false,candles_saved:0,error:"Aucun pool avec réseau DexPaprika pris en charge"});
      }
      const cursor = Number((await this.ctx.storage.get("dexpaprika_cursor")) || 0) % candidates.length;
      const chosen = candidates[cursor];
      await this.ctx.storage.put("dexpaprika_cursor", (cursor + 1) % candidates.length);
      const network = networkMap[chosen.chain_id];
      let saved = 0, errorText = null;
      try {
        // Incremental import: fetch the seven-day window only for a new pool.
        // Otherwise resume immediately after the newest stored candle.
        const latestCandle = this.ctx.storage.sql.exec(
          "SELECT MAX(candle_time) AS latest FROM ohlcv_candles WHERE network=? AND pool_address=? AND timeframe=?",
          network, chosen.pair_address, "10m"
        ).toArray()[0]?.latest;
        const nowSeconds = Math.floor(Date.now() / 1000);
        const initialStart = nowSeconds - 7 * 24 * 60 * 60;
        const startSeconds = Number.isFinite(Number(latestCandle))
          ? Math.max(initialStart, Number(latestCandle) + 10 * 60)
          : initialStart;
        const missingIntervals = Math.max(1, Math.ceil((nowSeconds - startSeconds) / (10 * 60)));
        // Bootstrap history in bounded batches to avoid a single request writing up to 1,000 rows.
        // Repeated on-demand runs advance the cursor until the 150-candle strategy minimum is met.
        const requestLimit = Math.min(100, missingIntervals + 2);
        const endpoint = "https://api.dexpaprika.com/networks/" +
          encodeURIComponent(network) + "/pools/" + encodeURIComponent(chosen.pair_address) +
          "/ohlcv?start=" + encodeURIComponent(String(startSeconds)) +
          "&interval=10m&limit=" + requestLimit;
        const response = await fetch(endpoint, {
          headers: { "accept":"application/json", "Authorization":apiKey }
        });
        if (response.status === 429) {
          const previousCount = Number((await this.ctx.storage.get("dexpaprika_429_count")) || 0);
          const rateLimitCount = previousCount + 1;
          const backoffSeconds = Math.min(1800, 60 * (2 ** Math.min(rateLimitCount - 1, 4)));
          const retryHeader = Number(response.headers.get("retry-after"));
          const waitSeconds = Math.max(Number.isFinite(retryHeader) && retryHeader > 0 ? retryHeader : 0, backoffSeconds);
          await this.ctx.storage.put("dexpaprika_429_count", rateLimitCount);
          await this.ctx.storage.put("dexpaprika_cooldown_until", Date.now() + waitSeconds * 1000);
          throw new Error("DexPaprika HTTP 429, pause de " + waitSeconds + " secondes");
        }
        if (!response.ok) {
          const body = (await response.text()).slice(0, 300);
          throw new Error("DexPaprika HTTP " + response.status + (body ? ": " + body : ""));
        }
        const payload = await response.json();
        const candles = Array.isArray(payload) ? payload :
          (Array.isArray(payload?.data) ? payload.data :
          (Array.isArray(payload?.ohlcv) ? payload.ohlcv :
          (Array.isArray(payload?.data?.ohlcv) ? payload.data.ohlcv : [])));
        if (!candles.length) {
          const detail = payload && typeof payload === "object"
            ? String(payload.message || payload.error || payload.detail || "aucune bougie retournée").slice(0, 180)
            : "aucune bougie retournée";
          throw new Error("OHLCV indisponible pour ce pool : " + detail);
        }
        for (const row of candles) {
          const rawTime = row.time_open ?? row.timestamp ?? row.time;
          let time = Number(rawTime);
          if (typeof rawTime === "string" && !/^\\d+(\\.\\d+)?$/.test(rawTime)) {
            time = Date.parse(rawTime) / 1000;
          } else if (Number.isFinite(time) && time > 1e12) {
            time /= 1000;
          }
          time = Math.floor(time);
          const open = Number(row.open), high = Number(row.high), low = Number(row.low);
          const close = Number(row.close), volume = Number(row.volume);
          if (!Number.isFinite(time) || ![open,high,low,close,volume].every(Number.isFinite) ||
              high < low || high < Math.max(open,close) || low > Math.min(open,close) || volume < 0) continue;
          // Prefer the provider's close timestamp when available, otherwise use
          // the 10-minute interval. Persist only candles that are fully closed.
          const rawClose = row.time_close;
          let closeTime = rawClose == null ? time + 10 * 60 : Number(rawClose);
          if (typeof rawClose === "string" && !/^\\d+(\\.\\d+)?$/.test(rawClose)) {
            closeTime = Date.parse(rawClose) / 1000;
          } else if (Number.isFinite(closeTime) && closeTime > 1e12) {
            closeTime /= 1000;
          }
          if (!Number.isFinite(closeTime) || closeTime > nowSeconds) continue;
          this.ctx.storage.sql.exec(
            "INSERT OR IGNORE INTO ohlcv_candles (network,pool_address,symbol,timeframe,candle_time,open,high,low,close,volume) VALUES (?,?,?,?,?,?,?,?,?,?)",
            network, chosen.pair_address, chosen.symbol, "10m", time, open, high, low, close, volume
          );
          saved++;
        }
        await this.ctx.storage.put("dexpaprika_429_count", 0);
        await this.ctx.storage.put("dexpaprika_cooldown_until", 0);
        const lastCleanup = Number((await this.ctx.storage.get("ohlcv_retention_cleanup_at")) || 0);
        if (Date.now() - lastCleanup >= 24 * 60 * 60 * 1000) {
          this.ctx.storage.sql.exec("DELETE FROM ohlcv_candles WHERE candle_time < ?", nowSeconds - 7*24*60*60);
          await this.ctx.storage.put("ohlcv_retention_cleanup_at", Date.now());
        }
      } catch (error) {
        errorText = String(error?.message || error);
      }
      // Persist only failures. Successful OHLCV runs are reflected in candle storage;
      // writing one journal row every cron cycle would consume the free-tier write budget.
      if (errorText) {
        this.ctx.storage.sql.exec("INSERT INTO ohlcv_runs VALUES (?,?,?,?,?,?,?)",
          now, request.headers.get("x-collection-source") || "manual", network, chosen.pair_address, chosen.symbol, saved, errorText);
      }
      const lastRunCleanup = Number((await this.ctx.storage.get("ohlcv_runs_cleanup_at")) || 0);
      if (now - lastRunCleanup >= 24 * 60 * 60 * 1000) {
        this.ctx.storage.sql.exec("DELETE FROM ohlcv_runs WHERE attempted_at < ?", now - 7*24*60*60*1000);
        await this.ctx.storage.put("ohlcv_runs_cleanup_at", now);
      }
      return json({
        ok:!errorText, provider:"DexPaprika", timeframe:"10m",
        candles_saved:saved, symbol:chosen.symbol, network, error:errorText
      });
    }
    if (url.pathname === "/collect" && request.method === "POST") {
      const now = Date.now();
      const lastAttempt = Number((await this.ctx.storage.get("market_last_collect_attempt")) || 0);
      if (lastAttempt && now - lastAttempt < 15 * 60 * 1000) {
        return json({ ok: false, throttled: true, retry_after_seconds: Math.ceil((15 * 60 * 1000 - (now - lastAttempt)) / 1000), note: "Collecte manuelle limitée à une fois toutes les 15 minutes pour protéger le quota gratuit." }, 429);
      }
      await this.ctx.storage.put("market_last_collect_attempt", now);
      const source = request.headers.get("x-collection-source") || "manual";
      let saved = 0;
      const errors = [];
      // Rotate through the 20 symbols: only 3 requests per manual batch.
      // This limits provider calls and Durable Object row writes while the free quota is constrained.
      const cursor = Number((await this.ctx.storage.get("symbol_cursor")) || 0) % SYMBOLS.length;
      const selected = Array.from({length: Math.min(3, SYMBOLS.length)}, (_, i) =>
        SYMBOLS[(cursor + i) % SYMBOLS.length]
      );
      await this.ctx.storage.put("symbol_cursor", (cursor + selected.length) % SYMBOLS.length);
      for (let i = 0; i < selected.length; i++) {
        const symbol = selected[i];
        try {
          let response = await fetch("https://api.dexscreener.com/latest/dex/search/?q=" + encodeURIComponent(symbol), {
            headers: { "accept": "application/json" }
          });
          // One delayed retry for transient rate limiting.
          if (response.status === 429) {
            await new Promise(resolve => setTimeout(resolve, 2500));
            response = await fetch("https://api.dexscreener.com/latest/dex/search/?q=" + encodeURIComponent(symbol), {
              headers: { "accept": "application/json" }
            });
          }
          if (!response.ok) throw new Error("HTTP " + response.status);
          const data = await response.json();
          // Only accept a pair whose base token symbol exactly matches the
          // requested asset. This prevents a broad search result for ETH, BTC,
          // etc. from silently selecting an unrelated token pair.
          const pairs = (data.pairs || []).filter(p =>
            p.priceUsd && p.chainId === "ethereum" && p.pairAddress &&
            String(p.baseToken?.symbol || "").toUpperCase() === symbol
          );
          pairs.sort((a,b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
          const p = pairs[0];
          if (!p) throw new Error("Aucune paire avec baseToken exactement égal à " + symbol);
          this.ctx.storage.sql.exec(
            "INSERT INTO snapshots (collected_at,symbol,chain_id,pair_address,price_usd,liquidity_usd,volume_24h,change_5m,change_1h,change_24h) VALUES (?,?,?,?,?,?,?,?,?,?)",
            now, symbol, p.chainId, p.pairAddress, Number(p.priceUsd), Number(p.liquidity?.usd || 0),
            Number(p.volume?.h24 || 0), Number(p.priceChange?.m5 ?? 0), Number(p.priceChange?.h1 ?? 0), Number(p.priceChange?.h24 ?? 0)
          );
          saved++;
        } catch (error) {
          errors.push(symbol + ": " + String(error?.message || error));
        }
        if (i < selected.length - 1) await new Promise(resolve => setTimeout(resolve, 1200));
      }
      // Do not write a journal row for successful batches. Snapshot rows already
      // prove successful collection; persist only failures for diagnostics.
      if (errors.length) {
        this.ctx.storage.sql.exec("INSERT INTO collection_runs (attempted_at,source,symbols_saved,error_count,errors) VALUES (?,?,?,?,?)",
          now, source, saved, errors.length, JSON.stringify(errors));
      }
      // Retention cleanup is infrequent, not part of every collection.
      const lastCleanup = Number((await this.ctx.storage.get("market_retention_cleanup_at")) || 0);
      if (now - lastCleanup >= 24 * 60 * 60 * 1000) {
        const cutoff = now - 7 * 24 * 60 * 60 * 1000;
        this.ctx.storage.sql.exec("DELETE FROM snapshots WHERE collected_at < ?", cutoff);
        this.ctx.storage.sql.exec("DELETE FROM collection_runs WHERE attempted_at < ?", cutoff);
        await this.ctx.storage.put("market_retention_cleanup_at", now);
      }
      return json({ ok: saved > 0, collected_at: now, source, symbols_saved: saved, error_count: errors.length, errors });
    }
    return json({ error: "Not found" }, 404);
  }
}

function json(data, status=200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "cache-control": "no-store"
    }
  });
}