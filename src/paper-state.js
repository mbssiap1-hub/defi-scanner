// Cloud-persistent paper trading. No wallet, signing, or live orders.
const INITIAL_CASH = 200;
const STAKE = 25;
const MAX_POSITIONS = 4;
const FEE_RATE_PER_SIDE = 0.008;
const COOLDOWN_MS = 30 * 60 * 1000;
const MAX_HOLD_MS = 4 * 60 * 60 * 1000;

export class PaperState {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // Create SQLite tables once per Durable Object, not on every instantiation.
    this.ready = ctx.blockConcurrencyWhile(async () => {
      if (await ctx.storage.get("paper_schema_v1")) return;
          this.ctx = ctx;
          this.env = env;
          ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS paper_account (
            id INTEGER PRIMARY KEY CHECK(id=1), cash REAL NOT NULL, enabled INTEGER NOT NULL,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
          )`);
          ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS paper_positions (
            id TEXT PRIMARY KEY, symbol TEXT NOT NULL, network TEXT NOT NULL, pool_address TEXT NOT NULL,
            side TEXT NOT NULL, stake REAL NOT NULL, entry_price REAL NOT NULL, entry_fee REAL NOT NULL,
            stop_price REAL NOT NULL, target_price REAL NOT NULL, opened_at INTEGER NOT NULL
          )`);
          ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS paper_trades (
            id TEXT PRIMARY KEY, symbol TEXT NOT NULL, network TEXT NOT NULL, pool_address TEXT NOT NULL,
            side TEXT NOT NULL, stake REAL NOT NULL, entry_price REAL NOT NULL, exit_price REAL NOT NULL,
            entry_fee REAL NOT NULL, exit_fee REAL NOT NULL, pnl REAL NOT NULL, reason TEXT NOT NULL,
            opened_at INTEGER NOT NULL, closed_at INTEGER NOT NULL
          )`);
          ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS paper_cooldowns (
            pool_address TEXT PRIMARY KEY, until_at INTEGER NOT NULL
          )`);
      await ctx.storage.put("paper_schema_v1", true);
    });
  }
  async fetch(request) {
    await this.ready;
    // One-time safety migration: stop any previously enabled paper account
    // without deleting cash, positions, trades, or cooldown history.
    const safetyMigration = await this.ctx.storage.get("paper_default_off_v1");
    if (!safetyMigration) {
      this.ctx.storage.sql.exec("UPDATE paper_account SET enabled=0 WHERE id=1");
      await this.ctx.storage.put("paper_default_off_v1", true);
    }
    const url = new URL(request.url);
    const now = Date.now();
    if (url.pathname === "/status" && request.method === "GET") return this.status();
    if (url.pathname === "/start" && request.method === "POST") {
      // The paper account is created only after an explicit user start action.
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO paper_account (id,cash,enabled,created_at,updated_at) VALUES (1,?,?,?,?)",
        INITIAL_CASH, 1, now, now
      );
      this.ctx.storage.sql.exec("UPDATE paper_account SET enabled=1,updated_at=? WHERE id=1", now);
      return this.status();
    }
    if (url.pathname === "/stop" && request.method === "POST") {
      this.ctx.storage.sql.exec("UPDATE paper_account SET enabled=0,updated_at=? WHERE id=1", now);
      return this.status();
    }
    if (url.pathname === "/tick" && request.method === "POST") return this.tick(now);
    return json({error:"Not found"},404);
  }

  status(extra={}) {
    const account = this.ctx.storage.sql.exec("SELECT * FROM paper_account WHERE id=1").toArray()[0];
    const positions = this.ctx.storage.sql.exec("SELECT * FROM paper_positions ORDER BY opened_at").toArray();
    const trades = this.ctx.storage.sql.exec("SELECT * FROM paper_trades ORDER BY closed_at DESC LIMIT 100").toArray();
    const marketValue = positions.reduce((sum,p)=>sum+Number(p.stake),0);
    return json({
      ok:true, mode:"cloud-paper-only", live_trading:false, enabled:Boolean(account?.enabled),
      initial_capital:INITIAL_CASH, cash:Number(account?.cash??INITIAL_CASH),
      open_positions:positions, closed_trades:trades,
      realized_pnl:trades.reduce((sum,t)=>sum+Number(t.pnl),0),
      position_count:positions.length, reserved_stake:marketValue,
      updated_at:account?.updated_at??null, ...extra
    });
  }

  async tick(now) {
    const account = this.ctx.storage.sql.exec("SELECT * FROM paper_account WHERE id=1").toArray()[0];
    if (!account?.enabled) return this.status({tick:"disabled"});
    const marketId = this.env.MARKET_STATE.idFromName("global");
    const market = this.env.MARKET_STATE.get(marketId);
    const [strategyResponse, analysisResponse] = await Promise.all([
      market.fetch("https://state/strategy-data"),
      market.fetch("https://state/analysis")
    ]);
    if (!strategyResponse.ok || !analysisResponse.ok) {
      return this.status({tick:"market_data_error",error:"Impossible de lire les données du marché"});
    }
    const strategy = await strategyResponse.json();
    const analysis = await analysisResponse.json();
    const prices = new Map((analysis.assets||[]).map(x=>[
      String(x.chain_id).toLowerCase()+":"+String(x.pair_address).toLowerCase(),x
    ]));
    let closed=0, opened=0;
    const positions = this.ctx.storage.sql.exec("SELECT * FROM paper_positions").toArray();
    for (const pos of positions) {
      const live = prices.get(String(pos.network).toLowerCase()+":"+String(pos.pool_address).toLowerCase());
      if (!live || !Number(live.price_usd)) continue;
      const price=Number(live.price_usd), ratio=price/Number(pos.entry_price);
      let reason="";
      if (pos.side==="long" && price<=Number(pos.stop_price)) reason="stop ATR V2 atteint";
      else if (pos.side==="short" && price>=Number(pos.stop_price)) reason="stop ATR V2 atteint";
      else if (pos.side==="long" && price>=Number(pos.target_price)) reason="objectif ATR V2 atteint";
      else if (pos.side==="short" && price<=Number(pos.target_price)) reason="objectif ATR V2 atteint";
      else if (now-Number(pos.opened_at)>=MAX_HOLD_MS) reason="durée maximale de 4 heures";
      if (!reason) continue;
      const gross=Number(pos.stake)*(pos.side==="long"?ratio:Math.max(0,2-ratio));
      const exitFee=gross*FEE_RATE_PER_SIDE;
      const pnl=gross-exitFee-Number(pos.stake)-Number(pos.entry_fee);
      this.ctx.storage.sql.exec("UPDATE paper_account SET cash=cash+?,updated_at=? WHERE id=1",
        gross-exitFee,now);
      this.ctx.storage.sql.exec(
        "INSERT INTO paper_trades VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        crypto.randomUUID(),pos.symbol,pos.network,pos.pool_address,pos.side,pos.stake,
        pos.entry_price,price,pos.entry_fee,exitFee,pnl,reason,pos.opened_at,now
      );
      this.ctx.storage.sql.exec("DELETE FROM paper_positions WHERE id=?",pos.id);
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO paper_cooldowns VALUES (?,?)",
        pos.pool_address,now+COOLDOWN_MS);
      closed++;
    }

    const remaining=this.ctx.storage.sql.exec("SELECT * FROM paper_positions").toArray();
    const cooldownRows=this.ctx.storage.sql.exec("SELECT * FROM paper_cooldowns WHERE until_at>?",now).toArray();
    const cooling=new Set(cooldownRows.map(x=>String(x.pool_address).toLowerCase()));
    const candidates=[];
    for (const item of strategy.analyses||[]) {
      if (!item.ready || !item.analysis || !["LONG","SHORT"].includes(item.direction)) continue;
      const candleTime=Number(item.aggregation_diagnostics?.last_candle_time||0)*1000;
      if (!candleTime || now-candleTime>30*60*1000) continue;
      const key=String(item.network).toLowerCase()+":"+String(item.pool_address).toLowerCase();
      const live=prices.get(key);
      if (!live || !Number(live.price_usd) || now-Number(live.last_seen||0)>5*60*1000) continue;
      if (remaining.some(p=>String(p.pool_address).toLowerCase()===String(item.pool_address).toLowerCase())) continue;
      if (cooling.has(String(item.pool_address).toLowerCase())) continue;
      const risk=item.analysis.risk_distances,entry=Number(live.price_usd);
      const stopDistance=Number(risk?.stopDistance),targetDistance=Number(risk?.targetDistance);
      if (!(entry>0&&stopDistance>0&&targetDistance>0)) continue;
      const side=item.direction==="LONG"?"long":"short";
      const stop=side==="long"?entry-stopDistance:entry+stopDistance;
      const target=side==="long"?entry+targetDistance:entry-targetDistance;
      if (!(stop>0&&target>0)) continue;
      candidates.push({item,live,side,entry,stop,target});
    }
    candidates.sort((a,b)=>Number(b.live.liquidity_usd||0)-Number(a.live.liquidity_usd||0));
    let cash=Number(this.ctx.storage.sql.exec("SELECT cash FROM paper_account WHERE id=1").toArray()[0]?.cash??0);
    for (const c of candidates) {
      if (remaining.length+opened>=MAX_POSITIONS) break;
      const entryFee=STAKE*FEE_RATE_PER_SIDE, required=STAKE+entryFee;
      if (cash<required) break;
      this.ctx.storage.sql.exec("UPDATE paper_account SET cash=cash-?,updated_at=? WHERE id=1",required,now);
      this.ctx.storage.sql.exec(
        "INSERT INTO paper_positions VALUES (?,?,?,?,?,?,?,?,?,?,?)",
        crypto.randomUUID(),c.item.symbol,c.item.network,c.item.pool_address,c.side,
        STAKE,c.entry,entryFee,c.stop,c.target,now
      );
      cash-=required; opened++;
    }
    return this.status({tick:"ok",evaluated_at:now,opened,closed,
      strategy_source:strategy.source||"cloud strategy",price_source:analysis.data_source||"cloud snapshots",
      note:"Simulation only. Fees modelisées à 0,8 % par côté. Gaz, spread et impact de marché non inclus."});
  }
}

function json(data,status=200) {
  return new Response(JSON.stringify(data),{status,headers:{
    "content-type":"application/json; charset=utf-8",
    "access-control-allow-origin":"*","cache-control":"no-store"
  }});
}
