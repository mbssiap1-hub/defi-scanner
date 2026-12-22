// Ethereum-only Bollinger 55% cloud paper trading. No wallet, signer or live orders.
import { aggregateCandles } from "./strategy.mjs";
import { bollingerBands, bollinger55ExitPrice } from "./bollinger55.mjs";

const INITIAL_CASH = 200;
const STAKE = 25;
const FEE_RATE = 0.008;
const ETHEREUM_NETWORK = "ethereum";
const TIMEFRAMES = [{label:"30m",seconds:1800},{label:"1h",seconds:3600},{label:"2h",seconds:7200},{label:"4h",seconds:14400}];

export class PaperState {
  constructor(ctx, env) {
    this.ctx=ctx; this.env=env;
    this.ready=ctx.blockConcurrencyWhile(async()=>{
      if(await ctx.storage.get("paper_bollinger_v1")) return;
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS paper_account_v2 (
        id INTEGER PRIMARY KEY CHECK(id=1), cash REAL NOT NULL, enabled INTEGER NOT NULL,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS paper_positions_v2 (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, network TEXT NOT NULL, pool_address TEXT NOT NULL,
        timeframe TEXT NOT NULL, stake REAL NOT NULL, entry_price REAL NOT NULL,
        entry_fee REAL NOT NULL, opened_at INTEGER NOT NULL, entry_candle_time INTEGER NOT NULL
      )`);
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS paper_trades_v2 (
        id TEXT PRIMARY KEY, symbol TEXT NOT NULL, network TEXT NOT NULL, pool_address TEXT NOT NULL,
        timeframe TEXT NOT NULL, stake REAL NOT NULL, entry_price REAL NOT NULL, exit_price REAL NOT NULL,
        entry_fee REAL NOT NULL, exit_fee REAL NOT NULL, pnl REAL NOT NULL, reason TEXT NOT NULL,
        opened_at INTEGER NOT NULL, closed_at INTEGER NOT NULL
      )`);
      await ctx.storage.put("paper_bollinger_v1",true);
    });
  }
  async fetch(request) {
    await this.ready;
    const url=new URL(request.url), now=Date.now();
    if(url.pathname==="/status"&&request.method==="GET") return this.status();
    if(url.pathname==="/start"&&request.method==="POST") {
      this.ctx.storage.sql.exec("INSERT OR IGNORE INTO paper_account_v2 VALUES (1,?,1,?,?)",INITIAL_CASH,now,now);
      this.ctx.storage.sql.exec("UPDATE paper_account_v2 SET enabled=1,updated_at=? WHERE id=1",now);
      return this.status({message:"Paper trading activé. Aucun ordre réel."});
    }
    if(url.pathname==="/stop"&&request.method==="POST") {
      this.ctx.storage.sql.exec("UPDATE paper_account_v2 SET enabled=0,updated_at=? WHERE id=1",now);
      return this.status({message:"Paper trading arrêté. Les positions virtuelles sont conservées."});
    }
    if(url.pathname==="/tick"&&request.method==="POST") return this.tick(now);
    return json({ok:false,error:"Not found"},404);
  }
  async status(extra={}) {
    const account=this.ctx.storage.sql.exec("SELECT * FROM paper_account_v2 WHERE id=1").toArray()[0];
    const positions=this.ctx.storage.sql.exec("SELECT * FROM paper_positions_v2 ORDER BY opened_at").toArray();
    const trades=this.ctx.storage.sql.exec("SELECT * FROM paper_trades_v2 ORDER BY closed_at DESC LIMIT 100").toArray();
    const realized=trades.reduce((s,t)=>s+Number(t.pnl),0);
    const lastTick=await this.ctx.storage.get("paper_last_tick_diagnostics");
    return json({ok:true,mode:"paper-trading",network:"ethereum-mainnet",live_trading:false,
      enabled:Boolean(account?.enabled),initial_capital:INITIAL_CASH,cash:Number(account?.cash??INITIAL_CASH),
      reserved_stake:positions.reduce((s,p)=>s+Number(p.stake),0),open_positions:positions,
      closed_trades:trades,realized_pnl:Number(realized.toFixed(6)),
      total_trades:trades.length,position_count:positions.length,updated_at:account?.updated_at??null,
      diagnostics:lastTick||null,
      strategy:"Bollinger 20 / 2σ, achat au contact de la bande basse, sortie à 55 % du couloir",
      costs:"0,8 % par côté + estimation gaz Ethereum de 3 € par côté",...extra});
  }
  async tick(now) {
    const account=this.ctx.storage.sql.exec("SELECT * FROM paper_account_v2 WHERE id=1").toArray()[0];
    if(!account?.enabled) return this.status({tick:"disabled"});
    const market=this.env.MARKET_STATE.get(this.env.MARKET_STATE.idFromName("global"));
    const marketResponse=await market.fetch("https://state/paper-data");
    if(!marketResponse.ok) throw new Error("Market data HTTP "+marketResponse.status);
    const marketData=await marketResponse.json();
    const prices=new Map((marketData.assets||[]).filter(x=>String(x.chain_id).toLowerCase()==="ethereum")
      .map(x=>[String(x.pair_address).toLowerCase(),x]));
    const candleSets=new Map((marketData.pools||[]).map(pool=>[
      String(pool.network)+":"+String(pool.pool_address),
      (pool.candles||[]).map(r=>({time:Number(r.candle_time),open:Number(r.open),high:Number(r.high),low:Number(r.low),close:Number(r.close),volume:Number(r.volume)}))
    ]));
    const positions=this.ctx.storage.sql.exec("SELECT * FROM paper_positions_v2").toArray();
    let closed=0,opened=0,skipped=0;
    const diagnostics={pools_received:(marketData.pools||[]).length,prices_available:0,prices_missing:0,stale_prices:0,candles_available:0,timeframes_ready:0,signals_detected:0,signals_ambiguous:0,by_symbol:{DOGE:{pools:0,price_ok:0,price_missing:0,candles:0,timeframes_ready:0,signals:0},PEPE:{pools:0,price_ok:0,price_missing:0,candles:0,timeframes_ready:0,signals:0}},decisions:[]};
    for(const pos of positions) {
      const base=candleSets.get(String(pos.network)+":"+String(pos.pool_address))||[];
      const tf=TIMEFRAMES.find(x=>x.label===pos.timeframe);
      if(!tf) continue;
      const candles=tf.seconds===600?base:aggregateCandles(base,600,tf.seconds);
      const last=candles[candles.length-1];
      if(!last||last.time<=Number(pos.entry_candle_time)) continue;
      const bands=bollingerBands(candles,candles.length-1,20,2);
      if(!bands) continue;
      const target=bollinger55ExitPrice("LONG",bands.lower,bands.upper,0.55);
      if(last.high<target) continue;
      const gross=Number(pos.stake)*(target/Number(pos.entry_price)-1);
      const entryFee=Number(pos.entry_fee),exitFee=Math.max(0,Number(pos.stake)+gross)*FEE_RATE+3;
      const pnl=gross-entryFee-exitFee;
      if(pnl<=0) continue;
      this.ctx.storage.sql.exec("UPDATE paper_account_v2 SET cash=cash+?,updated_at=? WHERE id=1",Number(pos.stake)+gross-exitFee,now);
      this.ctx.storage.sql.exec("INSERT INTO paper_trades_v2 VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        crypto.randomUUID(),pos.symbol,pos.network,pos.pool_address,pos.timeframe,pos.stake,pos.entry_price,target,
        entryFee,exitFee,pnl,"BOLLINGER_55_NET_PROFIT",pos.opened_at,now);
      this.ctx.storage.sql.exec("DELETE FROM paper_positions_v2 WHERE id=?",pos.id); closed++;
    }
    const current=this.ctx.storage.sql.exec("SELECT * FROM paper_positions_v2").toArray();
    const known=new Set(current.map(p=>p.network+":"+p.pool_address+":"+p.timeframe));
    const pools=marketData.pools||[];
    for(const pool of pools) {
      const symbol=String(pool.symbol||"").toUpperCase();
      const summary=diagnostics.by_symbol[symbol];
      if(summary) summary.pools++;
      const price=prices.get(String(pool.pool_address).toLowerCase());
      if(!price||!Number(price.price_usd)) {
        diagnostics.prices_missing++; if(summary) summary.price_missing++;
        diagnostics.decisions.push({symbol,pool:pool.pool_address,decision:"IGNORED",reason:"Prix Ethereum introuvable pour cette adresse de pool"});
        skipped++;continue;
      }
      if(now-Number(price.last_seen||0)>20*60*1000) {
        diagnostics.stale_prices++; diagnostics.decisions.push({symbol,pool:pool.pool_address,decision:"IGNORED",reason:"Prix trop ancien, plus de 20 minutes"});
        skipped++;continue;
      }
      diagnostics.prices_available++; if(summary) summary.price_ok++;
      const base=(pool.candles||[]).map(r=>({time:Number(r.candle_time),open:Number(r.open),high:Number(r.high),low:Number(r.low),close:Number(r.close),volume:Number(r.volume)}));
      diagnostics.candles_available+=base.length; if(summary) summary.candles+=base.length;
      for(const tf of TIMEFRAMES) {
        const candles=aggregateCandles(base,600,tf.seconds);
        if(candles.length<21) { diagnostics.decisions.push({symbol,pool:pool.pool_address,timeframe:tf.label,decision:"NOT_READY",reason:"Moins de 21 bougies agrégées"}); continue; }
        diagnostics.timeframes_ready++; if(summary) summary.timeframes_ready++;
        const key=pool.network+":"+pool.pool_address+":"+tf.label;
        if(known.has(key)) continue;
        const i=candles.length-1,last=candles[i],prev=candles[i-1];
        // Use the last fully closed aggregate candle only. Do not trade on a partial bucket.
        if(now-last.time*1000<tf.seconds*1000) { diagnostics.decisions.push({symbol,pool:pool.pool_address,timeframe:tf.label,decision:"WAIT",reason:"Dernière bougie non clôturée"}); continue; }
        const bands=bollingerBands(candles,i,20,2);
        if(!bands) continue;
        const lowerTouch=last.low<=bands.lower&&last.high>=bands.lower;
        const upperTouch=last.low<=bands.upper&&last.high>=bands.upper;
        if(lowerTouch&&upperTouch) { diagnostics.signals_ambiguous++; diagnostics.decisions.push({symbol,pool:pool.pool_address,timeframe:tf.label,decision:"SKIP",reason:"Bougie ambiguë, contact des deux bandes"}); continue; }
        if(!lowerTouch) { diagnostics.decisions.push({symbol,pool:pool.pool_address,timeframe:tf.label,decision:"NO_SIGNAL",reason:"Pas de contact avec la bande basse"}); continue; }
        diagnostics.signals_detected++; if(summary) summary.signals++;
        const entry=Number(price.price_usd),stake=STAKE,entryFee=stake*FEE_RATE+3;
        const cash=Number(this.ctx.storage.sql.exec("SELECT cash FROM paper_account_v2 WHERE id=1").toArray()[0]?.cash??0);
        if(cash<stake+entryFee||current.length+opened>=4) {skipped++; diagnostics.decisions.push({symbol,pool:pool.pool_address,timeframe:tf.label,decision:"REJECTED",reason:cash<stake+entryFee?"Solde insuffisant pour la mise et les frais":"Limite de 4 positions atteinte"}); continue;}
        this.ctx.storage.sql.exec("UPDATE paper_account_v2 SET cash=cash-?,updated_at=? WHERE id=1",stake+entryFee,now);
        this.ctx.storage.sql.exec("INSERT INTO paper_positions_v2 VALUES (?,?,?,?,?,?,?,?,?,?)",
          crypto.randomUUID(),pool.symbol,pool.network,pool.pool_address,tf.label,stake,entry,entryFee,now,last.time);
        known.add(key);opened++;
        diagnostics.decisions.push({symbol,pool:pool.pool_address,timeframe:tf.label,decision:"VIRTUAL_BUY",reason:"Contact avec la bande basse",entry_price:entry});
      }
    }
    Object.assign(diagnostics,{opened,closed,skipped,evaluated_at:now});
    await this.ctx.storage.put("paper_last_tick_diagnostics",diagnostics);
    return this.status({tick:"ok",evaluated_at:now,opened,closed,skipped,
      note:"Simulation virtuelle uniquement. Frais estimés : 0,8 % par côté et 3 € de gaz par côté. Spread et impact de marché non inclus."});
  }
}
function json(data,status=200){return new Response(JSON.stringify(data),{status,headers:{"content-type":"application/json; charset=utf-8","cache-control":"no-store"}});}
