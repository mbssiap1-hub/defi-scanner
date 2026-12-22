// Ethereum-only Bollinger cloud paper trading. No wallet, signer or live orders.
import { TIMEFRAMES, PRICE_MAX_AGE_MS, SOURCE_SECONDS, GAS_FALLBACK, aggregateAligned, checkWindow } from "./market-data.mjs";
import { ACTIVE, STRATEGIES, LEGACY_STRATEGY, bollingerBands, bollinger55Signal, bollinger55ExitPrice, breakEvenPrice, findBollinger55Exit, netResult } from "./bollinger55.mjs";

const INITIAL_CASH = 200;
const STAKE = ACTIVE.stake;
const MAX_POSITIONS = ACTIVE.max_positions;
const RULES = STRATEGIES[ACTIVE.strategy];
const ENTRY_TIMEFRAMES = TIMEFRAMES.filter(tf => ACTIVE.timeframes.includes(tf.label));
const rulesOf = position => STRATEGIES[position.strategy || LEGACY_STRATEGY];
const FEE_RATE = 0.008;
const MAX_ENTRY_DELAY = 3600; // seconds after the candle close, longest delay backtested
const MAX_PRICE_GAP = 0.10; // price vs last recent candle, guards against mismatched sources

export class PaperState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    this.sql = ctx.storage.sql;
    ctx.blockConcurrencyWhile(async () => {
      await this.createTables();
      // Additive migration: remembers which rules each position was bought with.
      if (await ctx.storage.get("paper_strategy_column")) return;
      for (const table of ["paper_positions_v2", "paper_trades_v2"])
        if (!this.sql.exec(`SELECT name FROM pragma_table_info('${table}') WHERE name='strategy'`).toArray().length)
          this.sql.exec(`ALTER TABLE ${table} ADD COLUMN strategy TEXT`);
      await ctx.storage.put("paper_strategy_column", true);
    });
  }

  async createTables() {
      if (await this.ctx.storage.get("paper_bollinger_v1")) return;
      this.sql.exec(`CREATE TABLE IF NOT EXISTS paper_account_v2 (
        id INTEGER PRIMARY KEY CHECK(id=1), cash REAL NOT NULL, enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS paper_positions_v2 (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, network TEXT NOT NULL, pool_address TEXT NOT NULL,
        timeframe TEXT NOT NULL, stake REAL NOT NULL, entry_price REAL NOT NULL,
        entry_fee REAL NOT NULL, opened_at INTEGER NOT NULL, entry_candle_time INTEGER NOT NULL
      )`);
      this.sql.exec(`CREATE TABLE IF NOT EXISTS paper_trades_v2 (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, network TEXT NOT NULL, pool_address TEXT NOT NULL,
        timeframe TEXT NOT NULL, stake REAL NOT NULL, entry_price REAL NOT NULL, exit_price REAL NOT NULL,
        entry_fee REAL NOT NULL, exit_fee REAL NOT NULL, pnl REAL NOT NULL, reason TEXT NOT NULL,
        opened_at INTEGER NOT NULL, closed_at INTEGER NOT NULL
      )`);
      await this.ctx.storage.put("paper_bollinger_v1", true);
  }

  async fetch(request) {
    const { pathname } = new URL(request.url), now = Date.now();
    try {
      if (pathname === "/status" && request.method === "GET") return await this.status();
      if (request.method !== "POST") return json({ ok: false, error: "Méthode non autorisée" }, 405);
      if (pathname === "/start") {
        this.sql.exec("INSERT OR IGNORE INTO paper_account_v2 VALUES (1,?,1,?,?)", INITIAL_CASH, now, now);
        this.sql.exec("UPDATE paper_account_v2 SET enabled=1,updated_at=? WHERE id=1", now);
        return await this.status({ message: "Simulation virtuelle activée. Aucun ordre réel." });
      }
      if (pathname === "/stop") {
        this.sql.exec("UPDATE paper_account_v2 SET enabled=0,updated_at=? WHERE id=1", now);
        return await this.status({ message: "Simulation arrêtée. Les positions virtuelles sont conservées." });
      }
      if (pathname === "/tick") return await this.tick();
      return json({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      const text = String(error?.message || error);
      console.error("PaperState", pathname, text);
      return json({ ok: false, error: text.includes("Exceeded allowed rows written")
        ? "Quota quotidien d'écritures Cloudflare atteint. Il est remis à zéro à 00:00 UTC." : text }, 503);
    }
  }

  account() { return this.sql.exec("SELECT * FROM paper_account_v2 WHERE id=1").toArray()[0]; }
  positions() { return this.sql.exec("SELECT * FROM paper_positions_v2 ORDER BY opened_at").toArray(); }

  async status(extra = {}) {
    const diagnostics = await this.ctx.storage.get("paper_last_tick_diagnostics") || null;
    const account = this.account(), positions = this.positions();
    const gas = diagnostics?.gas || { per_side: GAS_FALLBACK, estimated: true };
    const totals = this.sql.exec("SELECT COUNT(*) AS n, COALESCE(SUM(pnl),0) AS pnl FROM paper_trades_v2").toArray()[0];
    return json({ ok: true, mode: "paper-trading", network: "ethereum-mainnet", live_trading: false,
      enabled: Boolean(account?.enabled), initial_capital: INITIAL_CASH, cash: Number(account?.cash ?? INITIAL_CASH),
      reserved_stake: positions.reduce((s, p) => s + p.stake, 0),
      open_positions: positions.map(p => ({ ...p,
        break_even_price: breakEvenPrice({ stake: p.stake, entryPrice: p.entry_price, entryFee: p.entry_fee, feeRate: FEE_RATE, gasPerSide: gas.per_side }),
        ...(diagnostics?.marks?.[p.id] || {}) })),
      closed_trades: this.sql.exec("SELECT * FROM paper_trades_v2 ORDER BY closed_at DESC LIMIT 100").toArray(),
      realized_pnl: Number(totals.pnl.toFixed(6)), total_trades: totals.n, position_count: positions.length,
      updated_at: account?.updated_at ?? null, diagnostics,
      strategy: "Bollinger 20 / 2,5σ en 4h, achat au contact de la bande basse, sortie à la bande haute",
      stake: STAKE, max_positions: MAX_POSITIONS, gas,
      costs: "0,8 % par côté + gaz Ethereum mesuré",
      required_move_pct: Number(((breakEvenPrice({ stake: STAKE, entryPrice: 1, entryFee: STAKE * FEE_RATE + gas.per_side, feeRate: FEE_RATE, gasPerSide: gas.per_side }) - 1) * 100).toFixed(2)),
      ...extra });
  }

  async tick() {
    if (!this.account()?.enabled) return this.status({ tick: "disabled", message: "Simulation arrêtée : aucun cycle exécuté. Appuyez d'abord sur « Démarrer »." });
    const started = Date.now();
    const market = this.env.MARKET_STATE.get(this.env.MARKET_STATE.idFromName("global"));
    const response = await market.fetch("https://state/paper-data");
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error("Données de marché indisponibles : " + (data.error || "HTTP " + response.status));
    const signals = await this.ctx.storage.get("paper_last_signals") || {};
    // Everything below is synchronous until the final writes, so a cycle is atomic.
    const account = this.account();
    if (!account?.enabled) return this.status({ tick: "disabled", message: "Simulation arrêtée pendant le cycle." });
    const now = Date.now(), nowSeconds = Math.floor(now / 1000);
    const blank = () => ({ pools: 0, price_ok: 0, price_missing: 0, price_stale: 0, candles: 0, timeframes_ready: 0, signals: 0 });
    const d = { pools_received: 0, prices_available: 0, prices_missing: 0, stale_prices: 0, candles_available: 0,
      timeframes_ready: 0, signals_detected: 0, signals_ambiguous: 0, opened: 0, closed: 0, skipped: 0,
      by_symbol: { DOGE: blank(), PEPE: blank() }, pools: [], decisions: [], marks: {}, gas: data.gas || { per_side: GAS_FALLBACK, estimated: true } };
    const gasPerSide = d.gas.per_side;
    let cash = account.cash;

    const series = new Map();
    for (const pool of data.pools) for (const tf of TIMEFRAMES)
      series.set(pool.pool_address + ":" + tf.label, aggregateAligned(pool.candles, tf.seconds, pool.fetched_through));

    // Exits first. Only candles that start after the entry count: the candle in
    // progress at entry time may have reached the target before the purchase.
    for (const pos of this.positions()) {
      const candles = series.get(pos.pool_address + ":" + pos.timeframe) || [];
      const costs = { stake: pos.stake, entryPrice: pos.entry_price, entryFee: pos.entry_fee, feeRate: FEE_RATE, gasPerSide };
      const rules = rulesOf(pos);
      const from = candles.findIndex(c => c.time * 1000 >= pos.opened_at);
      const exit = from < 0 ? null : findBollinger55Exit(candles, from, candles.length - 1, costs, rules);
      const label = { symbol: pos.symbol, pool: pos.pool_address, timeframe: pos.timeframe };
      if (exit) {
        cash += pos.stake + exit.gross - exit.exitFee;
        this.sql.exec("INSERT INTO paper_trades_v2 (id,symbol,network,pool_address,timeframe,stake,entry_price,exit_price,entry_fee,exit_fee,pnl,reason,opened_at,closed_at,strategy) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
          crypto.randomUUID(), pos.symbol, pos.network, pos.pool_address, pos.timeframe, pos.stake, pos.entry_price, exit.exitPrice,
          pos.entry_fee, exit.exitFee, exit.net, "BOLLINGER_TARGET_NET_PROFIT", pos.opened_at, now, pos.strategy || LEGACY_STRATEGY);
        this.sql.exec("DELETE FROM paper_positions_v2 WHERE id=?", pos.id);
        d.closed++;
        d.decisions.push({ ...label, decision: "VIRTUAL_SELL", reason: "Cible atteinte avec un résultat net positif", exit_price: exit.exitPrice });
        continue;
      }
      const bands = candles.length ? bollingerBands(candles, candles.length - 1, rules.period, rules.standard_deviations) : null;
      const price = data.pools.find(p => p.pool_address === pos.pool_address)?.price;
      d.marks[pos.id] = { target_price: bands && bands.upper > bands.lower ? bollinger55ExitPrice("LONG", bands.lower, bands.upper, rules.exit_progress) : null,
        mark_price: price?.usd ?? null, mark_at: price?.at ?? null,
        unrealized_net_pnl: price ? netResult({ ...costs, exitPrice: price.usd }).net : null };
      d.decisions.push({ ...label, decision: "HOLD", reason: "Cible de sortie rentable non atteinte" });
    }

    // Positions bought with earlier rules must not block the current strategy.
    const open = this.positions().filter(p => p.strategy === ACTIVE.strategy);
    const held = new Set(open.map(p => p.pool_address + ":" + p.timeframe));
    for (const pool of data.pools) {
      const { symbol, pool_address: address, price } = pool, summary = d.by_symbol[symbol];
      const last = pool.candles.at(-1);
      d.pools_received++; summary.pools++;
      d.candles_available += pool.candles.length; summary.candles += pool.candles.length;
      d.pools.push({ symbol, pool_address: address, followed: pool.followed, price_usd: price?.usd ?? null, price_at: price?.at ?? null,
        price_source: price?.source ?? null, liquidity_usd: pool.liquidity_usd, candles_10m: pool.candles.length,
        last_candle: last?.time ?? null, checked_until: pool.fetched_through,
        aggregated: Object.fromEntries(TIMEFRAMES.map(tf => [tf.label, series.get(address + ":" + tf.label).length])) });
      const skip = (decision, reason) => { d.skipped++; d.decisions.push({ symbol, pool: address, decision, reason }); };
      const priceOk = price && price.usd > 0, fresh = priceOk && now - price.at <= PRICE_MAX_AGE_MS;
      if (!priceOk) { d.prices_missing++; summary.price_missing++; }
      else if (!fresh) { d.stale_prices++; summary.price_stale++; }
      else { d.prices_available++; summary.price_ok++; }
      if (!pool.followed) { skip("IGNORED", "Ancien pool, remplacé par un pool plus liquide"); continue; }
      if (!priceOk) { skip("IGNORED", "Aucun prix disponible pour ce pool"); continue; }
      if (!fresh) { skip("IGNORED", `Prix trop ancien : ${Math.round((now - price.at) / 60000)} min, maximum 20`); continue; }
      if (last && nowSeconds - last.time < 3 * SOURCE_SECONDS && Math.abs(price.usd / last.close - 1) > MAX_PRICE_GAP) {
        skip("MISMATCH", "Prix et bougies incohérents (écart supérieur à 10 %)"); continue;
      }
      for (const tf of ENTRY_TIMEFRAMES) {
        const key = address + ":" + tf.label, candles = series.get(key);
        const decide = (decision, reason, more = {}) => d.decisions.push({ symbol, pool: address, timeframe: tf.label, decision, reason, ...more });
        const window = checkWindow(candles, tf.seconds, nowSeconds);
        if (!window.ok) { decide(window.decision, window.reason); continue; }
        d.timeframes_ready++; summary.timeframes_ready++;
        const lastBar = candles.at(-1);
        const { signal, bands } = bollinger55Signal(candles, candles.length - 1, RULES);
        const levels = { candle_time: lastBar.time, low: lastBar.low, lower_band: bands.lower, upper_band: bands.upper };
        if (signal === "AMBIGUOUS_BOTH_BANDS") { d.signals_ambiguous++; decide("SKIP", "Bougie ambiguë, contact des deux bandes", levels); continue; }
        if (signal !== "BUY_LONG") { decide("NO_SIGNAL", "Pas de contact avec la bande basse", levels); continue; }
        d.signals_detected++; summary.signals++;
        const entryFee = STAKE * FEE_RATE + gasPerSide;
        const target = bollinger55ExitPrice("LONG", bands.lower, bands.upper, RULES.exit_progress);
        const refusal = held.has(key) ? "Position déjà ouverte sur cette période"
          : nowSeconds - (lastBar.time + tf.seconds) > MAX_ENTRY_DELAY ? "Signal trop ancien : bougie clôturée depuis plus d'une heure"
          : price.usd >= target ? "Rebond déjà passé : prix au-dessus de la cible de sortie"
          : signals[key] === lastBar.time ? "Signal déjà utilisé pour un achat"
          : netResult({ stake: STAKE, entryPrice: price.usd, entryFee, exitPrice: target, feeRate: FEE_RATE, gasPerSide }).net <= 0 ? "Cible trop proche pour couvrir les frais"
          : open.length + d.opened >= MAX_POSITIONS ? `Limite de ${MAX_POSITIONS} position atteinte`
          : cash < STAKE + entryFee ? "Solde insuffisant pour la mise et les frais" : null;
        if (refusal) { d.skipped++; decide("REJECTED", refusal, levels); continue; }
        cash -= STAKE + entryFee;
        const id = crypto.randomUUID();
        d.marks[id] = { target_price: target, mark_price: price.usd, mark_at: price.at,
          unrealized_net_pnl: netResult({ stake: STAKE, entryPrice: price.usd, entryFee, exitPrice: price.usd, feeRate: FEE_RATE, gasPerSide }).net };
        this.sql.exec("INSERT INTO paper_positions_v2 (id,symbol,network,pool_address,timeframe,stake,entry_price,entry_fee,opened_at,entry_candle_time,strategy) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
          id, symbol, pool.network, address, tf.label, STAKE, price.usd, entryFee, now, lastBar.time, ACTIVE.strategy);
        signals[key] = lastBar.time; held.add(key); d.opened++;
        decide("VIRTUAL_BUY", "Contact avec la bande basse", { ...levels, entry_price: price.usd });
      }
    }
    for (const symbol of data.missing || []) {
      d.skipped++;
      d.decisions.push({ symbol, decision: "NO_POOL", reason: "Aucun pool Ethereum liquide connu pour cet actif" });
    }
    if (d.opened || d.closed) this.sql.exec("UPDATE paper_account_v2 SET cash=?,updated_at=? WHERE id=1", cash, now);
    if (d.opened) this.ctx.storage.put("paper_last_signals", signals);
    Object.assign(d, { evaluated_at: now, duration_ms: Date.now() - started });
    await this.ctx.storage.put("paper_last_tick_diagnostics", d);
    return this.status({ tick: "ok", evaluated_at: now, opened: d.opened, closed: d.closed, skipped: d.skipped,
      message: `Cycle exécuté : ${d.signals_detected} signal(aux), ${d.opened} achat(s) et ${d.closed} vente(s) virtuels.`,
      note: "Simulation virtuelle uniquement. Spread et impact de marché non inclus." });
  }
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });
}
