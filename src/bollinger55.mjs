// Pure Bollinger 55% engine for DOGE and PEPE.
// Signals use closed candles. Backtests enter at the next candle open to avoid look-ahead.
// No exchange execution, wallet, signing or live orders are implemented here.

export const BOLLINGER_55_CONFIG = Object.freeze({
  symbols: ["DOGE", "PEPE"],
  period: 20,
  standard_deviations: 2,
  exit_progress: 0.55,
  fee_rate_per_side: 0.008,
  max_holding_candles: 0 // 0 = no time exit; stop-loss is intentionally not invented.
});

// Rules used by the paper engine since 2026-12-22, chosen on 5.5 months of PEPE data
// (see README). Positions opened earlier keep the rules they were bought with.
export const STRATEGIES = Object.freeze({
  "B20-2-55": BOLLINGER_55_CONFIG,
  "B20-2.5-100": Object.freeze({ ...BOLLINGER_55_CONFIG, standard_deviations: 2.5, exit_progress: 1 })
});
export const LEGACY_STRATEGY = "B20-2-55";
export const ACTIVE = Object.freeze({ strategy: "B20-2.5-100", timeframes: ["4h"], stake: 100, max_positions: 1 });

function validateCandles(candles) {
  if (!Array.isArray(candles)) throw new Error("candles must be an array");
  return candles.map((c, i) => {
    const out = { time:Number(c.time), open:Number(c.open), high:Number(c.high),
      low:Number(c.low), close:Number(c.close), volume:Number(c.volume ?? 0) };
    if (!Number.isFinite(out.time) ||
        ![out.open,out.high,out.low,out.close,out.volume].every(Number.isFinite) ||
        out.open <= 0 || out.low <= 0 || out.high < out.low ||
        out.high < Math.max(out.open,out.close) || out.low > Math.min(out.open,out.close) ||
        out.volume < 0) throw new Error("Invalid OHLCV candle at index " + i);
    return out;
  });
}

export function bollingerBands(candles, index, period = 20, deviations = 2) {
  if (!Number.isInteger(period) || period < 2 || !Number.isFinite(deviations) || deviations <= 0)
    throw new Error("Invalid Bollinger configuration");
  if (index + 1 < period) return null;
  const closes = candles.slice(index + 1 - period, index + 1).map(c => c.close);
  const mean = closes.reduce((s,x)=>s+x,0) / period;
  const variance = closes.reduce((s,x)=>s+(x-mean)**2,0) / period;
  const sd = Math.sqrt(variance);
  return { middle:mean, upper:mean+deviations*sd, lower:mean-deviations*sd };
}

export function bollinger55Signal(candles, index, config = BOLLINGER_55_CONFIG) {
  const bands = bollingerBands(candles,index,config.period,config.standard_deviations);
  if (!bands) return { ready:false, signal:"NONE", bands:null };
  const candle = candles[index];
  const lowerTouch = candle.low <= bands.lower;
  const upperTouch = candle.high >= bands.upper;
  // A single OHLC candle touching both bands does not reveal which came first.
  if (lowerTouch && upperTouch) return { ready:true, signal:"AMBIGUOUS_BOTH_BANDS", bands };
  return { ready:true, signal:lowerTouch ? "BUY_LONG" : "NONE", bands };
}

export function bollinger55ExitPrice(side, lower, upper, progress = 0.55) {
  if (!["LONG","SHORT"].includes(side) || !(upper > lower) ||
      !Number.isFinite(progress) || progress <= 0 || progress > 1)
    throw new Error("Invalid Bollinger exit parameters");
  return side === "LONG"
    ? lower + progress * (upper-lower)
    : upper - progress * (upper-lower);
}

export function netResult({ stake, entryPrice, entryFee, exitPrice, feeRate, gasPerSide }) {
  const gross = stake * (exitPrice / entryPrice - 1);
  const exitFee = Math.max(0, stake + gross) * feeRate + gasPerSide;
  return { gross, exitFee, net: gross - entryFee - exitFee };
}

// Lowest exit price that pays back every cost of the position.
export function breakEvenPrice({ stake, entryPrice, entryFee, feeRate, gasPerSide }) {
  return entryPrice * (entryFee + gasPerSide + stake) / (stake * (1 - feeRate));
}

// Finds the first candle in [from, to] that reaches the 55% target with a positive
// net result. The target active during candle j comes from the bands of candle j-1:
// using candle j's own close would be look-ahead, since its high may precede it.
export function findBollinger55Exit(candles, from, to, position, config = BOLLINGER_55_CONFIG) {
  for (let j = Math.max(1, from); j <= to; j++) {
    const bands = bollingerBands(candles, j - 1, config.period, config.standard_deviations);
    if (!bands || !(bands.upper > bands.lower)) continue;
    const exitPrice = bollinger55ExitPrice("LONG", bands.lower, bands.upper, config.exit_progress);
    if (candles[j].high < exitPrice) continue;
    const result = netResult({ ...position, exitPrice });
    if (result.net > 0) return { index: j, exitPrice, ...result };
  }
  return null;
}

export function backtestBollinger55(inputCandles, options = {}) {
  const candles = validateCandles(inputCandles);
  const config = { ...BOLLINGER_55_CONFIG, ...options };
  const initialCapital = Number(config.initialCapital ?? 200);
  const stake = Number(config.stake ?? 25);
  const feeRate = Number(config.feeRatePerSide ?? config.fee_rate_per_side);
  const gasPerSide = Number(config.gasPerSide ?? 0);
  const maxHolding = Number(config.maxHoldingCandles ?? config.max_holding_candles);
  if (!(initialCapital > 0 && stake > 0) || feeRate < 0 || gasPerSide < 0 ||
      !Number.isFinite(feeRate) || !Number.isFinite(gasPerSide) ||
      !Number.isInteger(maxHolding) || maxHolding < 0) throw new Error("Invalid backtest options");

  let equity = initialCapital, peak = initialCapital, maxDrawdown = 0;
  const trades = [];
  let openUnclosed = 0, entrySignals = 0, positionsOpened = 0;
  let missedEntries = 0, insufficientCapitalSignals = 0, ambiguousCandles = 0;
  let unclosedPosition = null;
  let i = config.period - 1;
  while (i < candles.length - 1) {
    const signal = bollinger55Signal(candles,i,config);
    if (signal.signal === "AMBIGUOUS_BOTH_BANDS") ambiguousCandles++;
    if (!signal.ready || signal.signal !== "BUY_LONG") { i++; continue; }
    entrySignals++;
    const entryIndex = i + 1;
    const entry = candles[entryIndex].open;
    const side = "LONG";
    // The rebound already happened: the exit target is not above the entry any more.
    if (entry >= bollinger55ExitPrice(side, signal.bands.lower, signal.bands.upper, config.exit_progress)) { missedEntries++; i++; continue; }
    const entryFee = stake * feeRate + gasPerSide;
    if (equity < stake + entryFee) { insufficientCapitalSignals++; break; }
    positionsOpened++;

    const lastIndex = maxHolding > 0 ? Math.min(candles.length-1,entryIndex+maxHolding) : candles.length-1;
    const exit = findBollinger55Exit(candles, entryIndex, lastIndex,
      { stake, entryPrice: entry, entryFee, feeRate, gasPerSide }, config);
    if (!exit) {
      openUnclosed = 1;
      const last = candles[candles.length-1];
      const markGross = stake * (last.close/entry - 1);
      const markExitFee = Math.max(0,stake+markGross)*feeRate+gasPerSide;
      unclosedPosition = {
        entry_time:candles[entryIndex].time, entry_price:entry,
        last_mark_time:last.time, last_mark_price:last.close,
        estimated_unrealized_net_pnl:Number((markGross-entryFee-markExitFee).toFixed(6)),
        holding_candles:candles.length-1-entryIndex,
        reason:"Aucun contact avec la cible de sortie à 55 % avant la fin de l'historique"
      };
      break;
    } // one unresolved position blocks overlapping entries
    const { index: exitIndex, exitPrice, gross, exitFee, net } = exit;
    const reason = "BOLLINGER_55_NET_PROFIT";
    equity += net;
    peak = Math.max(peak,equity);
    maxDrawdown = Math.max(maxDrawdown,peak>0?(peak-equity)/peak*100:0);
    trades.push({
      side, entry_time:candles[entryIndex].time, exit_time:candles[exitIndex].time,
      entry_price:entry, exit_price:exitPrice, exit_reason:reason,
      gross_pnl:Number(gross.toFixed(6)), fees_estimated:Number((entryFee+exitFee).toFixed(6)),
      net_pnl:Number(net.toFixed(6)), net_return_pct:Number((net/stake*100).toFixed(4)),
      holding_candles:exitIndex-entryIndex, equity_after:Number(equity.toFixed(6))
    });
    i=exitIndex+1;
  }
  const wins=trades.filter(t=>t.net_pnl>0).length;
  const losses=trades.filter(t=>t.net_pnl<0).length;
  const gains=trades.filter(t=>t.net_pnl>0).reduce((s,t)=>s+t.net_pnl,0);
  const loss= -trades.filter(t=>t.net_pnl<0).reduce((s,t)=>s+t.net_pnl,0);
  return {
    strategy:`Bollinger ${config.period} / ${config.standard_deviations}σ / ${config.exit_progress*100}% net-positive exit`,
    initial_capital:initialCapital, final_equity:Number(equity.toFixed(2)),
    net_pnl:Number((equity-initialCapital).toFixed(2)), trades:trades.length,wins,losses,
    win_rate_pct:trades.length?Number((wins/trades.length*100).toFixed(2)):null,
    average_net_return_pct:trades.length?Number((trades.reduce((s,t)=>s+t.net_return_pct,0)/trades.length).toFixed(4)):null,
    average_holding_candles:trades.length?Number((trades.reduce((s,t)=>s+t.holding_candles,0)/trades.length).toFixed(2)):null,
    profit_factor:loss>0?Number((gains/loss).toFixed(3)):null,
    max_drawdown_pct:Number(maxDrawdown.toFixed(2)),
    entry_signals:entrySignals,
    positions_opened:positionsOpened,
    closed_trades:trades.length,
    open_unclosed_signal_count:openUnclosed,
    unclosed_position:unclosedPosition,
    missed_entries:missedEntries,
    insufficient_capital_signals:insufficientCapitalSignals,
    ambiguous_candles_skipped:ambiguousCandles,
    assumptions:{period:config.period,standard_deviations:config.standard_deviations,
      exit_progress:config.exit_progress,entry:"band touch on closed candle, next candle open",
      exit:"target from lower to upper band of the previous closed candle, only if estimated net P&L is positive",
      fee_rate_per_side_pct:feeRate*100,gas_per_side:gasPerSide,
      max_holding_candles:maxHolding||null,ambiguous_candle:"skip if both bands touched",
      execution:"long-only spot simulation, no short selling"},
    trade_log:trades
  };
}
