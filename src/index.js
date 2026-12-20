const SYMBOLS = ["ETH","BTC","SOL","BNB","XRP","DOGE","LINK","UNI","AAVE","ONDO","ARB","OP","PEPE","SHIB","SUI","AVAX","MKR","CRV","LDO","PENDLE"];

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/health") {
      return json({ ok: true, service: "defi-scanner-cloud", mode: "simulation-only", schedule: "1 minute" });
    }
    if (url.pathname === "/api/status") {
      const id = env.MARKET_STATE.idFromName("global");
      return env.MARKET_STATE.get(id).fetch("https://state/status");
    }
    return json({ error: "Not found", endpoints: ["/api/health", "/api/status"] }, 404);
  },
  async scheduled(controller, env, ctx) {
    const id = env.MARKET_STATE.idFromName("global");
    ctx.waitUntil(env.MARKET_STATE.get(id).fetch("https://state/collect", { method: "POST" }));
  }
};

export class MarketState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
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
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/status") {
      const rows = this.ctx.storage.sql.exec(
        "SELECT * FROM snapshots ORDER BY collected_at DESC LIMIT 100"
      ).toArray();
      const latest = rows.length ? rows[0].collected_at : null;
      return json({ ok: true, mode: "simulation-only", latest_collection: latest, count: rows.length, snapshots: rows });
    }
    if (url.pathname === "/collect" && request.method === "POST") {
      const collectedAt = Date.now();
      let saved = 0;
      const errors = [];
      for (const symbol of SYMBOLS) {
        try {
          const response = await fetch("https://api.dexscreener.com/latest/dex/search/?q=" + encodeURIComponent(symbol), {
            headers: { "accept": "application/json" }
          });
          if (!response.ok) throw new Error("HTTP " + response.status);
          const data = await response.json();
          const pairs = (data.pairs || []).filter(p => p.priceUsd && p.chainId && p.pairAddress);
          pairs.sort((a,b) => Number(b.liquidity?.usd || 0) - Number(a.liquidity?.usd || 0));
          const p = pairs[0];
          if (!p) continue;
          this.ctx.storage.sql.exec(
            "INSERT INTO snapshots (collected_at,symbol,chain_id,pair_address,price_usd,liquidity_usd,volume_24h,change_5m,change_1h,change_24h) VALUES (?,?,?,?,?,?,?,?,?,?)",
            collectedAt, symbol, p.chainId, p.pairAddress, Number(p.priceUsd), Number(p.liquidity?.usd || 0),
            Number(p.volume?.h24 || 0), Number(p.priceChange?.m5 ?? 0), Number(p.priceChange?.h1 ?? 0), Number(p.priceChange?.h24 ?? 0)
          );
          saved++;
        } catch (error) {
          errors.push(symbol + ": " + String(error.message || error));
        }
      }
      this.ctx.storage.sql.exec("DELETE FROM snapshots WHERE collected_at < ?", Date.now() - 7*24*60*60*1000);
      return json({ ok: true, collected_at: collectedAt, symbols_saved: saved, errors });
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