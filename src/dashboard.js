// Dashboard served by the Worker. The page is a plain template literal: do not use
// backticks, "${" or backslashes inside it.
export const DASHBOARD_HTML = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#101827">
<title>DEFI SCANNER · Paper trading</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="data:,">
<style>
*{box-sizing:border-box}body{margin:0;background:#0b1220;color:#e8eef8;font:16px system-ui}header,main,footer{max-width:760px;margin:auto;padding:18px}
header{background:#101827;border-bottom:1px solid #29394e}h1{margin:3px 0;font-size:28px}h1 span,.ok{color:#52d6b2}h2{font-size:20px}h3{margin:22px 0 0}
.sub,.muted{color:#91a4bd;font-size:14px}.card{background:#142236;border:1px solid #29394e;border-radius:13px;padding:15px;margin:12px 0;overflow-wrap:anywhere}
.actions{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin:12px 0}button{background:#29415d;color:#eef;border:0;border-radius:8px;padding:13px 10px;min-height:48px;font-weight:700;font-size:15px;touch-action:manipulation}
button.main{background:#1f7a66;grid-column:1/-1}button:disabled{opacity:.55}.stop{background:#633744}
.line{display:flex;justify-content:space-between;gap:12px;padding:9px 0;border-bottom:1px solid #29394e}.line:last-child{border:0}.line>:last-child{text-align:right}
.warn{color:#f4c66b}.bad{color:#ff8f8f}#message{border-left:4px solid #52d6b2}#message.bad{border-left-color:#ff8f8f}#message.warn{border-left-color:#f4c66b}
footer{text-align:center;color:#8496ae;font-size:12px}
</style></head><body>
<header><div class="sub">ETHEREUM MAINNET · SIMULATION VIRTUELLE</div><h1>DEFI <span>SCANNER</span></h1><div class="sub">DOGE et PEPE · Bollinger 20 / 2,5σ · 4 h · sortie bande haute</div></header>
<main>
<div class="actions"><button id="tick" class="main">Exécuter un cycle</button><button id="start">Démarrer</button><button id="stop" class="stop">Arrêter</button><button id="marketRefresh">Actualiser le marché</button><button id="refresh">Actualiser l’affichage</button></div>
<div id="message" class="card" role="status" aria-live="polite">Chargement…</div>
<h2>Compte virtuel</h2><div id="status" class="card muted">Chargement du compte virtuel…</div>
<div id="market"></div><div id="positions"></div><div id="trades"></div><div id="diagnostics"></div>
<div class="card"><b>Règles de simulation</b><div class="line"><span>Mise / positions max.</span><b id="stake">–</b></div><div class="line"><span>Frais par côté</span><b id="gas">–</b></div><div class="line"><span>Hausse nécessaire pour couvrir les frais</span><b id="move">–</b></div></div>
<p class="muted">Un cycle automatique a lieu toutes les 30 minutes tant que la simulation est active. Aucun ordre réel. DOGE est suivi via WDOGE, un jeton ERC-20 sur Ethereum : ce n’est pas la monnaie native de la blockchain Dogecoin et son prix peut s’en écarter.</p>
</main><footer>DEFI SCANNER V10 · AUCUN PORTEFEUILLE CONNECTÉ</footer>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const eur=n=>n==null?'–':new Intl.NumberFormat('fr-FR',{style:'currency',currency:'EUR'}).format(n);
const usd=n=>n==null?'–':new Intl.NumberFormat('fr-FR',{style:'currency',currency:'USD',maximumFractionDigits:0}).format(n);
const px=n=>n==null?'–':new Intl.NumberFormat('fr-FR',{maximumSignificantDigits:6}).format(n)+' $';
const when=ms=>ms?new Date(ms).toLocaleString('fr-FR',{day:'2-digit',month:'2-digit',hour:'2-digit',minute:'2-digit'}):'–';
const age=ms=>{if(!ms)return 'jamais';const m=Math.max(0,Math.round((Date.now()-ms)/60000));return m<60?'il y a '+m+' min':m<2880?'il y a '+Math.round(m/60)+' h':'il y a '+Math.round(m/1440)+' j'};
const line=(label,value,cls)=>'<div class="line"><span>'+esc(label)+'</span><b class="'+(cls||'')+'">'+esc(value)+'</b></div>';
const card=(title,body)=>'<div class="card"><b>'+esc(title)+'</b>'+body+'</div>';
const section=(title,items,empty)=>'<h3>'+esc(title)+'</h3>'+(items.length?items.join(''):'<div class="card muted">'+esc(empty)+'</div>');
const pnlClass=n=>n>0?'ok':n<0?'bad':'';
function say(text,cls){const m=$('message');m.className='card '+(cls||'');m.textContent=new Date().toLocaleTimeString('fr-FR')+' · '+text}
async function api(path,method,timeout){
 const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),timeout);
 try{
  const r=await fetch(path,{method,cache:'no-store',headers:{accept:'application/json'},signal:controller.signal});
  let d;try{d=await r.json()}catch(e){if(e.name==='AbortError')throw e;throw Error('Réponse illisible du serveur (HTTP '+r.status+')')}
  if(!r.ok||!d.ok)throw Error(d.error||refreshErrors(d)||'Erreur HTTP '+r.status);
  return d;
 }catch(e){
  if(e.name==='AbortError')throw Error('Le serveur ne répond pas après '+Math.round(timeout/1000)+' secondes');
  if(e instanceof TypeError)throw Error('Connexion au serveur impossible');
  throw e;
 }finally{clearTimeout(timer)}
}
const refreshErrors=m=>m?[...(m.prices||[]),...(m.ohlcv||[])].filter(x=>x.error).map(x=>x.symbol+' ('+x.source+') : '+x.error).join(' ; ')||(m.ok===false?m.error||'':''):'';
function refreshText(m){
 if(!m)return '';
 if(m.throttled)return m.note;
 const errors=refreshErrors(m);
 const saved=(m.ohlcv||[]).map(x=>x.symbol+' +'+x.candles_saved+' bougie(s)').join(', ');
 return 'Marché : '+saved+(errors?'. Erreurs : '+errors:'');
}
function renderAccount(d){
 $('status').className='card';
 $('status').innerHTML=line('État',d.enabled?'SIMULATION ACTIVE':'ARRÊTÉE',d.enabled?'ok':'warn')+line('Solde disponible',eur(d.cash))+line('Capital réservé',eur(d.reserved_stake))+line('Résultat net réalisé',eur(d.realized_pnl),pnlClass(d.realized_pnl))+line('Positions ouvertes / trades clôturés',d.position_count+' / '+d.total_trades)+'<div class="muted">Capital de départ : '+eur(d.initial_capital)+'</div>';
 $('stake').textContent=eur(d.stake)+' / '+d.max_positions;$('gas').textContent='0,8 % + '+eur(d.gas.per_side)+' de gaz'+(d.gas.estimated?' (par défaut)':' (mesuré)');
 $('move').textContent='+'+String(d.required_move_pct).replace('.',',')+' %';
 $('positions').innerHTML=section('Positions virtuelles',d.open_positions.map(p=>card(p.symbol+' · '+p.timeframe+' · '+eur(p.stake)+(p.strategy?'':' · anciennes règles'),line('Ouverte',when(p.opened_at))+line('Prix d’entrée',px(p.entry_price))+line('Dernier prix',px(p.mark_price))+line('Cible de sortie',px(p.target_price))+line('Seuil de rentabilité',px(p.break_even_price))+line('Résultat net estimé',eur(p.unrealized_net_pnl),pnlClass(p.unrealized_net_pnl)))),'Aucune position ouverte.');
 $('trades').innerHTML=section('Historique des trades',d.closed_trades.slice(0,20).map(t=>card(t.symbol+' · '+t.timeframe,line('Ouvert / clôturé',when(t.opened_at)+' / '+when(t.closed_at))+line('Entrée / sortie',px(t.entry_price)+' / '+px(t.exit_price))+line('Frais',eur(t.entry_fee+t.exit_fee))+line('Résultat net',eur(t.pnl),pnlClass(t.pnl)))),'Aucun trade clôturé.');
 const x=d.diagnostics;
 $('diagnostics').innerHTML='<h3>Diagnostic du dernier cycle</h3>'+(x?'<div class="card">'+line('Exécuté',when(x.evaluated_at)+(x.duration_ms==null?'':' ('+x.duration_ms+' ms)'))+line('Pools reçus',x.pools_received)+line('Prix valides / absents / périmés',x.prices_available+' / '+x.prices_missing+' / '+x.stale_prices)+line('Bougies 10 min',x.candles_available)+line('Périodes exploitables',x.timeframes_ready)+line('Signaux / ambigus',x.signals_detected+' / '+x.signals_ambiguous)+line('Achats / ventes virtuels',x.opened+' / '+x.closed)+line('Refus',x.skipped)+'</div><div class="card"><b>Décisions</b>'+(x.decisions||[]).map(v=>'<div class="line"><span>'+esc(v.symbol)+' '+esc(v.timeframe||'')+'</span><span>'+esc(v.reason)+'</span></div>').join('')+'</div>':'<div class="card muted">Aucun cycle exécuté pour le moment.</div>');
}
function renderMarket(m){
 $('market').innerHTML=section('Données de marché',m.pools.filter(p=>p.followed||p.candles_10m).map(p=>{
  const fresh=p.price&&p.price_age_minutes<=20;
  return card(p.symbol+(p.followed?'':' · ancien pool'),line('Prix',px(p.price&&p.price.usd))+line('Âge du prix',age(p.price&&p.price.at),fresh?'ok':'warn')+line('Source du prix',p.price?p.price.source:'–')+line('Liquidité / volume 24 h',usd(p.liquidity_usd)+' / '+usd(p.volume_24h_usd))+line('Bougies 10 min',p.candles_10m)+line('Dernière bougie',p.last_candle?age((p.last_candle+600)*1000):'aucune')+line('Bougies 30m / 1h / 2h / 4h',Object.values(p.aggregated).join(' / '))+'<div class="muted">Pool '+esc(p.pool_address)+'</div>');
 }).concat((m.missing||[]).map(s=>'<div class="card warn">'+esc(s)+' : aucun pool Ethereum liquide connu.</div>')),'Aucune donnée. Appuyez sur « Actualiser le marché ».');
}
async function loadMarket(){
 try{renderMarket(await api('/api/market/status','GET',20000))}
 catch(e){$('market').innerHTML=section('Données de marché',[],'Indisponibles : '+e.message)}
}
// Each button is independent: it always ends re-enabled with a visible result.
function action(id,label,task){
 $(id).addEventListener('click',async()=>{
  const b=$(id),text=b.textContent;b.disabled=true;b.textContent=label;say(label);
  try{const [t,cls]=await task();say(t,cls)}catch(e){say('Erreur : '+e.message,'bad')}
  finally{b.disabled=false;b.textContent=text}
 });
}
const account=async(path,method,timeout)=>{const d=await api('/api/paper/'+path,method,timeout);renderAccount(d);return d};
action('start','Démarrage…',async()=>[(await account('start','POST',15000)).message]);
action('stop','Arrêt…',async()=>[(await account('stop','POST',15000)).message]);
action('tick','Cycle en cours…',async()=>{const d=await account('tick','POST',90000);await loadMarket();const bad=refreshErrors(d.market_refresh);return [d.message+' '+refreshText(d.market_refresh),d.tick!=='ok'||bad?'warn':'']});
action('marketRefresh','Collecte en cours…',async()=>{const m=await api('/api/paper/refresh-market','POST',90000);await loadMarket();return [refreshText(m),m.throttled||refreshErrors(m)?'warn':'']});
action('refresh','Actualisation…',async()=>{await Promise.all([account('status','GET',15000),loadMarket()]);return ['Affichage à jour.']});
account('status','GET',15000).then(()=>say('Prêt.')).catch(e=>say('Erreur : '+e.message,'bad'));
loadMarket();
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
</script></body></html>`;

export const DASHBOARD_MANIFEST = JSON.stringify({ name: "DEFI SCANNER", short_name: "DEFI SCANNER", start_url: "/",
  display: "standalone", background_color: "#0b1220", theme_color: "#101827", icons: [] });

// Network first for the page only. API calls never go through the cache.
export const DASHBOARD_SW = `const CACHE='defi-scanner-paper-v10';
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.add('/')).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(fetch(e.request).catch(async()=>(await caches.match('/'))||Response.error()))});`;
