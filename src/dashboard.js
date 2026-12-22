// Dashboard served by the Worker. The page is a plain template literal: do not use
// backticks, "${" or backslashes inside it.
export const DASHBOARD_HTML = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="theme-color" content="#101827">
<title>DEFI SCANNER · Robot virtuel</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" href="data:,">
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
<header><div class="sub">ROBOT AUTONOME · SIMULATION VIRTUELLE</div><h1>DEFI <span>SCANNER</span></h1><div class="sub">BTC et ETH · suivi de tendance · réseau Base</div></header>
<main>
<div class="actions"><button id="cycle" class="main">Exécuter un cycle</button><button id="start">Démarrer</button><button id="stop" class="stop">Arrêter</button></div>
<div id="message" class="card" role="status" aria-live="polite">Chargement…</div>
<h2>Portefeuille virtuel</h2><div id="account" class="card muted">Chargement…</div>
<div id="positions"></div><div id="trades"></div>
<div class="card"><b>Fonctionnement</b><p class="muted">Une décision par jour, après minuit UTC. Pour chaque actif, le robot compare le dernier cours de clôture à ses moyennes de 50, 100, 150 et 200 jours. Plus il en dépasse, plus il investit, avec un maximum de la moitié du capital par actif. Il réduit la mise quand le marché est agité, vend quand la tendance casse, même à perte, puis attend en liquide.</p></div>
<div class="card"><b>Ce que montre le passé (2018 à 2026)</b><div class="line"><span>Années gagnantes</span><b>6 sur 9</b></div><div class="line"><span>Pire année</span><b class="bad">-18,7 %</b></div><div class="line"><span>Pire baisse depuis un sommet</span><b class="bad">-31,6 %</b></div><div class="line"><span>Mois gagnants</span><b>Environ 4 sur 10</b></div><p class="muted">Résultats simulés, frais inclus. Ils ne garantissent aucun gain futur. Des mois de perte ou sans aucun achat sont normaux.</p></div>
</main><footer>DEFI SCANNER V12 · AUCUN PORTEFEUILLE CONNECTÉ · AUCUN ORDRE RÉEL</footer>
<script>
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>'&#'+c.charCodeAt(0)+';');
const eur=n=>n==null?'–':new Intl.NumberFormat('fr-FR',{style:'currency',currency:'EUR'}).format(n);
const usd=n=>n==null?'–':new Intl.NumberFormat('fr-FR',{style:'currency',currency:'USD',maximumFractionDigits:0}).format(n);
const px=n=>n==null?'–':new Intl.NumberFormat('fr-FR',{style:'currency',currency:'USD'}).format(n);
const pct=n=>n==null?'–':(n>0?'+':'')+new Intl.NumberFormat('fr-FR',{minimumFractionDigits:1,maximumFractionDigits:1}).format(n)+' %';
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
  if(!r.ok||!d.ok)throw Error(d.error||'Erreur HTTP '+r.status);
  return d;
 }catch(e){
  if(e.name==='AbortError')throw Error('Le serveur ne répond pas après '+Math.round(timeout/1000)+' secondes');
  if(e instanceof TypeError)throw Error('Connexion au serveur impossible');
  throw e;
 }finally{clearTimeout(timer)}
}
function render(d){
 $('account').className='card';
 const late=d.enabled&&d.valued_at&&Date.now()-d.valued_at>3*3600000;
 $('account').innerHTML=line('État',d.enabled?'ACTIF':'ARRÊTÉ',d.enabled?'ok':'warn')+line('Valeur totale',eur(d.equity))+line('Résultat depuis le départ',pct(d.return_pct),pnlClass(d.return_pct))+line('BTC + ETH simplement conservés',pct(d.hold_return_pct))+line('Liquide',eur(d.cash))+line('Résultat réalisé / frais payés',eur(d.realized_pnl)+' / '+eur(d.fees_paid))+line('Dernière décision',d.last_decision_day||'aucune')+line('Valeur mise à jour',age(d.valued_at),late?'warn':'')+(d.last_error?'<div class="bad">Dernière erreur ('+esc(when(d.last_error.at))+') : '+esc(d.last_error.text)+'</div>':'')+'<div class="muted">Capital de départ : '+eur(d.initial_capital)+'</div>';
 $('positions').innerHTML=section('Actifs suivis',d.positions.map(p=>{
  const s=p.signal,held=p.units>0;
  return card(p.asset+' · '+(held?'investi':'en attente'),(held?line('Valeur',eur(p.value)+' ('+Math.round(p.weight*100)+' % du portefeuille)')+line('Résultat latent',eur(p.unrealized_pnl),pnlClass(p.unrealized_pnl)):'')+(s?line('Prix',px(s.price))+line('Source du prix',s.price_source||'–')+line('Moyennes dépassées',s.above+' sur '+s.averages.length)+line('Investissement visé',Math.round(s.exposure*50)+' % du portefeuille')+line('Moyennes 50 / 100 / 150 / 200 j',s.averages.map(usd).join(' / ')):'<div class="muted">Aucune analyse pour le moment.</div>'));
 }),'');
 $('trades').innerHTML=section('Derniers ordres virtuels',d.orders.length?d.orders.slice(0,20).map(t=>card((t.side==='BUY'?'Achat ':'Vente ')+t.asset,line('Date',when(t.at))+line('Montant',eur(t.amount))+line('Prix',px(t.price))+line('Frais',eur(t.fee))+(t.pnl==null?'':line('Résultat net',eur(t.pnl),pnlClass(t.pnl))))):[],'Aucun ordre pour le moment.');
}
// Each button is independent: it always ends re-enabled with a visible result.
function action(id,label,task){
 $(id).addEventListener('click',async()=>{
  const b=$(id),text=b.textContent;b.disabled=true;b.textContent=label;say(label);
  try{const [t,cls]=await task();say(t,cls)}catch(e){say('Erreur : '+e.message,'bad')}
  finally{b.disabled=false;b.textContent=text}
 });
}
const bot=async(path,method,timeout)=>{const d=await api('/api/bot/'+path,method,timeout);render(d);return d};
action('start','Démarrage…',async()=>[(await bot('start','POST',15000)).message]);
action('stop','Arrêt…',async()=>[(await bot('stop','POST',15000)).message]);
action('cycle','Cycle en cours…',async()=>{const d=await bot('cycle','POST',60000);return [d.message,d.cycle==='disabled'?'warn':'']});
bot('status','GET',15000).then(()=>say('Prêt.')).catch(e=>say('Erreur : '+e.message,'bad'));
if('serviceWorker' in navigator)navigator.serviceWorker.register('/sw.js').catch(()=>{});
</script></body></html>`;

export const DASHBOARD_MANIFEST = JSON.stringify({ name: "DEFI SCANNER", short_name: "DEFI SCANNER", start_url: "/",
  display: "standalone", background_color: "#0b1220", theme_color: "#101827", icons: [] });

// Network first for the page only. API calls never go through the cache.
export const DASHBOARD_SW = `const CACHE='defi-scanner-paper-v12';
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.add('/')).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim())));
self.addEventListener('fetch',e=>{if(e.request.mode==='navigate')e.respondWith(fetch(e.request).catch(async()=>(await caches.match('/'))||Response.error()))});`;
