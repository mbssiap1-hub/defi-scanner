// Autonomous virtual portfolio (BTC and ETH, trend following). No wallet, signer or live order.
import { TREND, trendSignal, rebalance, equityOf } from "./trend.mjs";
import { DAY, NETWORK, TOKENS, MAX_PRICE_GAP, dailyCloses, basePrice } from "./trend-data.mjs";
import { json } from "./market-state.js";

const INITIAL_CASH = 200;
const VALUATION_MS = 60_000;

export class TrendState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.sql = ctx.storage.sql;
    this.running = null;
    ctx.blockConcurrencyWhile(async () => {
      this.sql.exec(`CREATE TABLE IF NOT EXISTS trend_trades (id TEXT PRIMARY KEY, at INTEGER NOT NULL, day INTEGER NOT NULL,
        asset TEXT NOT NULL, side TEXT NOT NULL, units REAL NOT NULL, price REAL NOT NULL, amount REAL NOT NULL, fee REAL NOT NULL, pnl REAL)`);
      this.sql.exec("CREATE TABLE IF NOT EXISTS trend_equity (day INTEGER PRIMARY KEY, equity REAL NOT NULL, hold REAL NOT NULL)");
    });
  }

  async fetch(request) {
    const { pathname } = new URL(request.url);
    try {
      if (pathname === "/status" && request.method === "GET") return json(await this.status());
      if (request.method !== "POST") return json({ ok: false, error: "Méthode non autorisée" }, 405);
      if (pathname === "/start" || pathname === "/stop") {
        const enabled = pathname === "/start";
        const account = await this.ctx.storage.get("account") || { cash: INITIAL_CASH, holdings: {}, last_day: null, created_at: Date.now() };
        await this.ctx.storage.put("account", { ...account, enabled });
        return json(await this.status({ message: enabled ? "Robot virtuel activé. Aucun ordre réel." : "Robot arrêté. Les positions virtuelles sont conservées." }));
      }
      if (pathname === "/cycle") {
        // Simultaneous calls share one cycle, so a day can never be traded twice.
        this.running ??= this.cycle().finally(() => { this.running = null; });
        return json(await this.running);
      }
      return json({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      const text = String(error?.message || error);
      console.error("TrendState", pathname, text);
      if (pathname === "/cycle") await this.ctx.storage.put("last_error", { at: Date.now(), text });
      return json({ ok: false, error: text }, 503);
    }
  }

  async cycle() {
    if (!(await this.ctx.storage.get("account"))?.enabled) return this.status({ cycle: "disabled", message: "Robot arrêté : aucun cycle exécuté." });
    const previous = await this.ctx.storage.get("snapshot"), now = Date.now(), today = Math.floor(now / 1000 / DAY);
    if (previous && previous.day === today && now - previous.at < VALUATION_MS) return this.status({ cycle: "throttled", message: "Données actualisées il y a moins d'une minute." });

    const market = Object.fromEntries(await Promise.all(TREND.assets.map(async a => {
      const [history, price] = await Promise.all([dailyCloses(a, now / 1000, TREND.min_history + 1), basePrice(a).catch(e => ({ error: String(e?.message || e) }))]);
      // Base price unavailable (rate limit, outage): use the exchange's current price, as the backtest does.
      if (price.error) {
        if (!(history.spot > 0)) throw new Error(`Prix ${a} indisponible (${price.error})`);
        console.warn("TrendState", a, price.error, "- prix de secours", history.source);
        Object.assign(price, { usd: history.spot, source: history.source + " (secours)" });
      }
      if (history.spot && Math.abs(price.usd / history.spot - 1) > MAX_PRICE_GAP)
        throw new Error(`Prix ${a} incohérent : ${price.usd} sur Base, ${history.spot} sur ${history.source}`);
      return [a, { ...trendSignal(history.closes), source: history.source, price: price.usd, price_source: price.source, pool: price.pool ?? null, liquidity_usd: price.liquidity_usd ?? null }];
    })));
    const pick = key => Object.fromEntries(TREND.assets.map(a => [a, market[a][key]]));
    const prices = pick("price");

    // From this read to the last write nothing else can run: the cycle is atomic.
    const account = await this.ctx.storage.get("account");
    if (!account?.enabled) return this.status({ cycle: "disabled", message: "Robot arrêté pendant le cycle." });
    let trades = [];
    const due = account.last_day !== today;
    if (due) {
      const result = rebalance(account, prices, pick("exposure"));
      trades = result.trades;
      Object.assign(account, result.book, { last_day: today });
      // Reference: the same capital simply split between BTC and ETH on the first day.
      account.benchmark ??= Object.fromEntries(TREND.assets.map(a => [a, INITIAL_CASH / TREND.assets.length / prices[a]]));
      for (const t of trades) this.sql.exec("INSERT INTO trend_trades (id,at,day,asset,side,units,price,amount,fee,pnl) VALUES (?,?,?,?,?,?,?,?,?,?)",
        crypto.randomUUID(), now, today, t.asset, t.side, t.units, t.price, t.amount, t.fee, t.pnl);
    }
    const equity = equityOf(account, prices), hold = TREND.assets.reduce((s, a) => s + account.benchmark[a] * prices[a], 0);
    if (due) this.sql.exec("INSERT OR REPLACE INTO trend_equity (day,equity,hold) VALUES (?,?,?)", today, equity, hold);
    await Promise.all([this.ctx.storage.put("account", account), this.ctx.storage.put("snapshot", { at: now, day: today, market, equity, hold }),
      this.ctx.storage.put("last_error", null)]);
    return this.status({ cycle: due ? "traded" : "valued", trades: trades.length,
      message: due ? `Décision du jour prise : ${trades.length} ordre(s) virtuel(s).` : "Décision du jour déjà prise. Valeur actualisée." });
  }

  async status(extra = {}) {
    const account = await this.ctx.storage.get("account"), snapshot = await this.ctx.storage.get("snapshot") || null;
    const totals = this.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(pnl),0) AS pnl, COALESCE(SUM(fee),0) AS fees FROM trend_trades").toArray()[0];
    const cash = account?.cash ?? INITIAL_CASH, equity = snapshot?.equity ?? cash;
    return { ok: true, mode: "paper-trading", live_trading: false, network: NETWORK, strategy: "Suivi de tendance BTC + ETH", config: TREND,
      enabled: Boolean(account?.enabled), started_at: account?.created_at ?? null, initial_capital: INITIAL_CASH, cash, equity,
      return_pct: (equity / INITIAL_CASH - 1) * 100, hold_return_pct: snapshot ? (snapshot.hold / INITIAL_CASH - 1) * 100 : null,
      valued_at: snapshot?.at ?? null, last_decision_day: account?.last_day ? new Date(account.last_day * DAY * 1000).toISOString().slice(0, 10) : null,
      last_error: await this.ctx.storage.get("last_error") || null,
      positions: TREND.assets.map(a => {
        const h = account?.holdings?.[a] || { units: 0, cost: 0 }, m = snapshot?.market[a], value = m ? h.units * m.price : 0;
        return { asset: a, token: TOKENS[a].symbol, units: h.units, cost: h.cost, value, weight: equity ? value / equity : 0,
          unrealized_pnl: value - h.cost, signal: m ?? null };
      }),
      orders: this.sql.exec("SELECT * FROM trend_trades ORDER BY at DESC LIMIT 50").toArray(), trade_count: totals.n, realized_pnl: totals.pnl, fees_paid: totals.fees,
      history: this.sql.exec("SELECT * FROM trend_equity ORDER BY day DESC LIMIT 400").toArray().reverse(), ...extra };
  }
}
