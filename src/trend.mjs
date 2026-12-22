// Trend-following portfolio on BTC and ETH. Pure functions: the live engine and the
// backtest (tools/backtest-trend.mjs) run exactly this code.
//
// Each day, per asset: exposure = share of the 50/100/150/200-day averages that the last
// daily close is above, reduced when volatility is high. Each asset may use half of the
// portfolio; the rest stays in cash. Long only, no leverage.

export const TREND = Object.freeze({
  assets: ["BTC", "ETH"],
  averages: [50, 100, 150, 200],
  vol_days: 30,
  vol_target: 0.40,     // annualised
  band: 0.10,           // trade only when the weight is off by 10% of the portfolio
  fee_rate: 0.003,      // per side: pool fee, slippage and margin
  gas: 0.05,            // per trade, EUR, on a layer-2 network
  min_history: 200
});

export function trendSignal(closes, config = TREND) {
  if (!Array.isArray(closes) || closes.length < config.min_history || closes.some(c => !(c > 0)))
    throw new Error(`Historique insuffisant ou invalide : ${closes?.length ?? 0} jours sur ${config.min_history}`);
  const last = closes.at(-1);
  const averages = config.averages.map(n => closes.slice(-n).reduce((s, x) => s + x, 0) / n);
  const above = averages.filter(a => last > a).length;
  const returns = closes.slice(-config.vol_days - 1).map((c, i, a) => i ? c / a[i - 1] - 1 : null).slice(1);
  const volatility = Math.sqrt(returns.reduce((s, r) => s + r * r, 0) / returns.length * 365);
  const scale = volatility > 0 ? Math.min(1, config.vol_target / volatility) : 1;
  return { close: last, averages, above, volatility, exposure: above / averages.length * scale };
}

export const equityOf = (book, prices) => book.cash + Object.entries(book.holdings)
  .reduce((s, [a, h]) => s + h.units * prices[a], 0);

// Moves the book toward the target weights. Returns the new book and the trades made;
// the input is not modified. Sells come first so that their cash can fund the buys.
export function rebalance(book, prices, exposures, config = TREND) {
  const next = { cash: book.cash, holdings: structuredClone(book.holdings) };
  for (const a of config.assets) {
    if (!(prices[a] > 0)) throw new Error("Prix manquant : " + a);
    if (!(exposures[a] >= 0 && exposures[a] <= 1)) throw new Error("Exposition invalide : " + a);
    next.holdings[a] ??= { units: 0, cost: 0 };
  }
  const equity = equityOf(book, prices), trades = [];
  const plan = config.assets.map(a => {
    const target = exposures[a] / config.assets.length, current = next.holdings[a].units * prices[a] / equity;
    return { a, target, current, delta: (target - current) * equity };
  }).filter(p => Math.abs(p.target - p.current) >= config.band || (p.target === 0 && p.current > 0))
    .sort((x, y) => x.delta - y.delta);
  for (const { a, target, delta } of plan) {
    const h = next.holdings[a], price = prices[a];
    if (delta < 0) {
      const units = target === 0 ? h.units : Math.min(h.units, -delta / price);
      const gross = units * price, fee = gross * config.fee_rate + config.gas;
      if (target > 0 && gross <= 5 * config.gas) continue;
      const cost = h.cost * units / h.units;
      next.cash += gross - fee;
      h.units = target === 0 ? 0 : h.units - units;
      h.cost = target === 0 ? 0 : h.cost - cost;
      trades.push({ asset: a, side: "SELL", units, price, amount: gross, fee, pnl: gross - fee - cost });
    } else {
      const amount = Math.min(delta, (next.cash - config.gas) / (1 + config.fee_rate));
      if (amount <= 5 * config.gas) continue;
      const fee = amount * config.fee_rate + config.gas;
      next.cash -= amount + fee;
      h.units += amount / price;
      h.cost += amount + fee; // fees are part of the cost basis
      trades.push({ asset: a, side: "BUY", units: amount / price, price, amount, fee, pnl: null });
    }
  }
  if (next.cash < 0 && next.cash > -1e-9) next.cash = 0;
  return { book: next, trades };
}
