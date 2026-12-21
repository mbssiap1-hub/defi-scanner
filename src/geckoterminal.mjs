// GeckoTerminal public OHLCV adapter. Read-only, no trading or wallet access.
const BASE = "https://api.geckoterminal.com/api/v2";
const NETWORKS = Object.freeze({
  ethereum: "eth", eth: "eth",
  solana: "solana",
  base: "base",
  arbitrum: "arbitrum",
  optimism: "optimism",
  polygon: "polygon_pos",
  bsc: "bsc",
  avalanche: "avax"
});

export function geckoNetwork(chainId) {
  const network = NETWORKS[String(chainId || "").toLowerCase()];
  if (!network) throw new Error("Unsupported GeckoTerminal network: " + chainId);
  return network;
}

export function parseGeckoOhlcv(payload) {
  const rows = payload?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(rows)) throw new Error("Invalid GeckoTerminal OHLCV response");
  return rows.map(row => {
    if (!Array.isArray(row) || row.length < 6) throw new Error("Invalid OHLCV row");
    const [time, open, high, low, close, volume] = row.map(Number);
    return { time, open, high, low, close, volume };
  }).filter(c => [c.time,c.open,c.high,c.low,c.close,c.volume].every(Number.isFinite))
    .sort((a,b) => a.time-b.time);
}

// GeckoTerminal minute candles support aggregate=1,5,15. Fetch 5m candles,
// discard the still-open candle, then combine pairs into 10m candles.
export async function fetchPoolCandles10m(chainId, poolAddress, options = {}) {
  if (!/^0x[a-fA-F0-9]{40}$/.test(poolAddress) && !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(poolAddress)) {
    throw new Error("Invalid pool address");
  }
  const network = geckoNetwork(chainId);
  const limit = Math.min(1000, Math.max(100, Number(options.limit) || 1000));
  const url = new URL(BASE + "/networks/" + network + "/pools/" + encodeURIComponent(poolAddress) + "/ohlcv/minute");
  url.searchParams.set("aggregate", "5");
  url.searchParams.set("limit", String(limit));
  url.searchParams.set("currency", "usd");
  url.searchParams.set("token", "base");
  const response = await (options.fetchImpl || fetch)(url, {
    headers: { accept: "application/json;version=20230203" },
    signal: options.signal
  });
  if (!response.ok) throw new Error("GeckoTerminal HTTP " + response.status);
  const payload = await response.json();
  const interval = 300;
  const now = Math.floor((options.now ?? Date.now()) / 1000);
  const closed = parseGeckoOhlcv(payload).filter(c => c.time + interval <= now);
  const unique = [...new Map(closed.map(c => [c.time,c])).values()];
  const result = [];
  let group = [];
  for (const candle of unique) {
    if (group.length && candle.time !== group[group.length-1].time + interval) group = [];
    group.push(candle);
    if (group.length === 2) {
      result.push({
        time: group[0].time,
        open: group[0].open,
        high: Math.max(group[0].high,group[1].high),
        low: Math.min(group[0].low,group[1].low),
        close: group[1].close,
        volume: group[0].volume+group[1].volume
      });
      group = [];
    }
  }
  if (result.length < 150) throw new Error("Insufficient closed OHLCV history: need 150 ten-minute candles, received " + result.length);
  return {
    network, poolAddress, source: "GeckoTerminal public API",
    sourceTimeframe: "5m", timeframe: "10m",
    candles: result,
    diagnostics: {
      received5m: unique.length,
      returned10m: result.length,
      discardedIncomplete5m: parseGeckoOhlcv(payload).length - closed.length,
      firstTime: result[0]?.time ?? null,
      lastTime: result.at(-1)?.time ?? null
    }
  };
}
