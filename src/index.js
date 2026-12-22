import { DASHBOARD_HTML, DASHBOARD_MANIFEST, DASHBOARD_SW } from "./dashboard.js";
import { SYMBOLS } from "./market-data.mjs";
import { json } from "./market-state.js";
export { MarketState } from "./market-state.js";
export { PaperState } from "./paper-state.js";
export { TrendState } from "./trend-state.js";

const ENDPOINTS = ["GET /api/bot/status", "POST /api/bot/start", "POST /api/bot/stop", "POST /api/bot/cycle",
  "GET /api/health", "GET /api/market/status", "GET /api/bollinger55/backtest", "GET /api/ethereum/status",
  "GET /api/paper/status", "POST /api/paper/start", "POST /api/paper/stop", "POST /api/paper/tick", "POST /api/paper/refresh-market"];

const market = env => env.MARKET_STATE.get(env.MARKET_STATE.idFromName("global"));
const paper = env => env.PAPER_STATE.get(env.PAPER_STATE.idFromName("ethereum-bollinger-paper"));

const bot = env => env.TREND_STATE.get(env.TREND_STATE.idFromName("trend-btc-eth"));

async function refreshMarket(env, source) {
  const response = await market(env).fetch("https://state/refresh", { method: "POST", headers: { "x-collection-source": source } });
  return { http_status: response.status, ...await response.json() };
}

// A cycle first tries to refresh market data. A failed collection does not stop it:
// exits and freshness rules apply to whatever real data is stored. A stopped
// simulation collects nothing, so it costs no write.
async function runCycle(env, source) {
  const status = await (await paper(env).fetch("https://paper/status")).json();
  const refresh = status.enabled ? await refreshMarket(env, source).catch(e => ({ ok: false, error: String(e?.message || e) })) : null;
  const response = await paper(env).fetch("https://paper/tick", { method: "POST" });
  return json({ ...await response.json(), market_refresh: refresh }, response.status);
}

export default {
  // Hourly: the bot decides once per UTC day; the other runs retry a failure or update the value.
  async scheduled(event, env) {
    const response = await bot(env).fetch("https://bot/cycle", { method: "POST" }), r = await response.json();
    console.log(JSON.stringify({ bot: r.cycle || "error", error: r.error, trades: r.trades, equity: r.equity }));
    if (!response.ok) throw new Error("Cycle automatique en échec : " + r.error);
  },
  async fetch(request, env) {
    try { return await route(request, env); }
    catch (error) {
      console.error("Worker", new URL(request.url).pathname, String(error?.stack || error));
      return json({ ok: false, error: "Erreur interne : " + String(error?.message || error) }, 500);
    }
  }
};

async function route(request, env) {
    const url = new URL(request.url), path = url.pathname;
    if (request.method === "GET") {
      const page = { "/": DASHBOARD_HTML, "/index.html": DASHBOARD_HTML }[path];
      if (page) return new Response(page, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
      if (path === "/manifest.webmanifest") return new Response(DASHBOARD_MANIFEST, { headers: { "content-type": "application/manifest+json; charset=utf-8", "cache-control": "public, max-age=3600" } });
      if (path === "/sw.js") return new Response(DASHBOARD_SW, { headers: { "content-type": "application/javascript; charset=utf-8", "cache-control": "no-cache", "service-worker-allowed": "/" } });
      if (path === "/api/health") return json({ ok: true, service: "defi-scanner-cloud", mode: "paper-trading", strategy: "trend-btc-eth", network: "base", schedule: "hourly", archived: { strategy: "bollinger", network: "ethereum-mainnet", symbols: SYMBOLS }, live_trading: false });
      if (path === "/api/market/status") return market(env).fetch("https://state/market-status");
      if (path === "/api/bollinger55/backtest") return market(env).fetch("https://state/bollinger55/backtest");
    }
    if (request.method === "POST") {
      // Other websites must not be able to drive the simulation from a visitor's browser.
      const origin = request.headers.get("origin");
      if (origin && origin !== url.origin) return json({ ok: false, error: "Origine non autorisée" }, 403);
      if (path === "/api/paper/refresh-market") {
        const result = await refreshMarket(env, "manual-refresh");
        return json(result, result.http_status);
      }
      if (path === "/api/paper/tick") return runCycle(env, "paper-tick");
    }
    if (["/status", "/start", "/stop", "/cycle"].some(action => path === "/api/bot" + action))
      return bot(env).fetch("https://bot" + path.slice("/api/bot".length), { method: request.method });
    if (["/status", "/start", "/stop", "/tick"].some(action => path === "/api/paper" + action))
      return paper(env).fetch("https://paper" + path.slice("/api/paper".length), { method: request.method });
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
    return json({ ok: false, error: "Not found", endpoints: ENDPOINTS }, 404);
}
