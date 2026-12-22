// Public, keyless price sources for the trend bot. Read-only.
export const DAY = 86400;
export const NETWORK = "base";
export const TOKENS = {
  BTC: { symbol: "cbBTC", address: "0xcbb7c0000ab88b473b1f5afd9ef808440eed33bf", coinbase: "BTC-USD", kraken: "XBTUSD" },
  ETH: { symbol: "WETH", address: "0x4200000000000000000000000000000000000006", coinbase: "ETH-USD", kraken: "ETHUSD" }
};
const QUOTES = ["USDC", "WETH"], MIN_LIQUIDITY_USD = 1_000_000;
export const MAX_PRICE_GAP = 0.015; // Base price vs exchange price

async function getJson(url) {
  const r = await fetch(url, { headers: { accept: "application/json", "user-agent": "paper-trading-bot" }, signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error(new URL(url).host + " HTTP " + r.status);
  return r.json();
}

// Keeps closed UTC days only. Yesterday must be present and the last `need` days contiguous.
export function closedDays(rows, nowSeconds, need) {
  const today = Math.floor(nowSeconds / DAY) * DAY;
  const byTime = new Map(rows.map(r => [Number(r.time), Number(r.close)]));
  const closes = [];
  for (let t = today - need * DAY; t < today; t += DAY) {
    const c = byTime.get(t);
    if (!(c > 0)) throw new Error("Clôture quotidienne manquante : " + new Date(t * 1000).toISOString().slice(0, 10));
    closes.push(c);
  }
  return { closes, spot: byTime.get(today) ?? null, day: today / DAY };
}

export async function dailyCloses(asset, nowSeconds, need) {
  const token = TOKENS[asset], errors = [];
  const sources = {
    Coinbase: async () => (await getJson(`https://api.exchange.coinbase.com/products/${token.coinbase}/candles?granularity=86400`))
      .map(r => ({ time: r[0], close: r[4] })),
    Kraken: async () => {
      const d = await getJson(`https://api.kraken.com/0/public/OHLC?pair=${token.kraken}&interval=1440`);
      if (d.error?.length) throw new Error("Kraken " + d.error.join(", "));
      return Object.values(d.result).find(Array.isArray).map(r => ({ time: r[0], close: r[4] }));
    }
  };
  for (const [source, load] of Object.entries(sources)) {
    try { return { source, ...closedDays(await load(), nowSeconds, need) }; }
    catch (e) { errors.push(source + " : " + String(e?.message || e)); }
  }
  throw new Error(`Historique ${asset} indisponible (${errors.join(" ; ")})`);
}

// Price of the most liquid Base pool where the pinned contract is the base token.
export function selectBasePool(pairs, address) {
  return (Array.isArray(pairs) ? pairs : []).filter(p => p.chainId === NETWORK && p.baseToken?.address?.toLowerCase() === address &&
    QUOTES.includes(p.quoteToken?.symbol) && p.liquidity?.usd >= MIN_LIQUIDITY_USD && Number(p.priceUsd) > 0)
    .sort((a, b) => b.liquidity.usd - a.liquidity.usd)[0] || null;
}
export async function basePrice(asset) {
  const pool = selectBasePool(await getJson(`https://api.dexscreener.com/token-pairs/v1/${NETWORK}/${TOKENS[asset].address}`), TOKENS[asset].address);
  if (!pool) throw new Error("Aucun pool Base liquide pour " + asset);
  return { usd: Number(pool.priceUsd), source: "DexScreener", pool: pool.pairAddress, liquidity_usd: pool.liquidity.usd };
}
