export interface Kline {
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  time?: number;
  openTime?: number;
  closeTime?: number;
  quoteVolume?: number;
  tradesCount?: number;
  takerBuyVolume?: number;
  takerBuyQuoteVolume?: number;
  isLive?: boolean;
}

export function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value));
}

export function wilderRsi(closes: number[] | Kline[], period = 14) {
  const values = closes.length && typeof closes[0] === "object"
    ? (closes as Kline[]).map((bar) => bar.close)
    : (closes as number[]);
  if (values.length < period + 1) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i] - values[i - 1];
    if (d >= 0) gain += d;
    else loss -= d;
  }
  let avgGain = gain / period;
  let avgLoss = loss / period;
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i] - values[i - 1];
    avgGain = (avgGain * (period - 1) + Math.max(d, 0)) / period;
    avgLoss = (avgLoss * (period - 1) + Math.max(-d, 0)) / period;
  }
  if (avgLoss === 0) return avgGain === 0 ? 50 : 100;
  const rs = avgGain / avgLoss;
  return Math.round(100 - 100 / (1 + rs));
}

export function moneyFlowIndex(kl: Kline[], period = 14) {
  if (kl.length < period + 1) return 50;
  const tp = kl.map((k) => (k.high + k.low + k.close) / 3);
  let positiveFlow = 0;
  let negativeFlow = 0;
  const start = kl.length - period;
  for (let i = start; i < kl.length; i++) {
    const flow = tp[i] * kl[i].volume;
    if (tp[i] > tp[i - 1]) positiveFlow += flow;
    else if (tp[i] < tp[i - 1]) negativeFlow += flow;
  }
  if (negativeFlow === 0) return 100;
  const ratio = positiveFlow / negativeFlow;
  return Math.round(100 - 100 / (1 + ratio));
}

export function findAnchoredVwapIndex(kl: Kline[], radius = 3) {
  const sample = kl.slice(-100);
  for (let i = sample.length - radius - 1; i >= radius; i--) {
    const low = sample[i].low;
    const high = sample[i].high;
    const isSwingLow = sample.slice(i - radius, i).every((x) => x.low > low) && sample.slice(i + 1, i + radius + 1).every((x) => x.low > low);
    const isSwingHigh = sample.slice(i - radius, i).every((x) => x.high < high) && sample.slice(i + 1, i + radius + 1).every((x) => x.high < high);
    if (isSwingLow || isSwingHigh) return i;
  }
  return 0;
}

export function anchoredVwapPos(kl: Kline[]) {
  const sample = kl.slice(-100);
  if (sample.length < 10) return "AT";
  const anchorIndex = findAnchoredVwapIndex(sample, 3);
  const anchored = sample.slice(anchorIndex);
  let pv = 0;
  let v = 0;
  anchored.forEach((k) => {
    const tp = (k.high + k.low + k.close) / 3;
    pv += tp * k.volume;
    v += k.volume;
  });
  const vw = v ? pv / v : anchored[anchored.length - 1].close;
  const last = anchored[anchored.length - 1].close;
  const d = (last - vw) / vw;
  return d > 0.005 ? "ABOVE" : d < -0.005 ? "BELOW" : "AT";
}

export function structureOf(kl: Kline[]): string {
  if (kl.length < 30) return "RANGE";
  const recent = kl.slice(-40);
  const last = recent[recent.length - 1];
  const prior = recent.slice(0, -5);
  if (!prior.length) return "RANGE";
  
  const prevHi = Math.max(...prior.map((k) => k.high));
  const prevLo = Math.min(...prior.map((k) => k.low));
  
  const breaksHigh = last.close > prevHi;
  const breaksLow = last.close < prevLo;
  
  if (!breaksHigh && !breaksLow) return "RANGE";
  
  // XÃ¡c Ä‘á»‹nh xu hÆ°á»›ng trÆ°á»›c khi phÃ¡ vá»¡ (Prior Trend) báº±ng cÃ¡ch so sÃ¡nh 20 náº¿n trÆ°á»›c Ä‘Ã³
  const lookbackIndex = Math.max(0, prior.length - 20);
  const priorTrendStart = prior[lookbackIndex].close;
  const priorTrendEnd = prior[prior.length - 1].close;
  const priorIsUptrend = priorTrendEnd > priorTrendStart;
  
  if (breaksHigh) {
    return priorIsUptrend ? "BOS_UP" : "CHOCH_UP";
  }
  if (breaksLow) {
    return !priorIsUptrend ? "BOS_DOWN" : "CHOCH_DOWN";
  }
  
  return "RANGE";
}

export function fvgInfo(kl: Kline[]) {
  const recent = kl.slice(-20);
  let bullish = false;
  let bearish = false;
  for (let i = 2; i < recent.length; i++) {
    const prev = recent[i - 2];
    const curr = recent[i];
    if (prev.high < curr.low) {
      const filled = recent.slice(i + 1).some((bar) => bar.low <= prev.high);
      if (!filled) bullish = true;
    }
    if (prev.low > curr.high) {
      const filled = recent.slice(i + 1).some((bar) => bar.high >= prev.low);
      if (!filled) bearish = true;
    }
  }
  return { bullish, bearish, any: bullish || bearish };
}

export function hasFVG(kl: Kline[]) {
  return fvgInfo(kl).any;
}

export function findStructureBounds(kl: Kline[]) {
  const prior = kl.slice(-80, -5);
  if (!prior.length) return { swingHigh: 0, swingLow: Infinity };
  return {
    swingHigh: Math.max(...prior.map((k) => k.high)),
    swingLow: Math.min(...prior.map((k) => k.low)),
  };
}

export function hasSweep(kl: Kline[]) {
  const last = kl.slice(-20);
  const { swingHigh, swingLow } = findStructureBounds(kl);
  if (swingHigh === 0 || swingLow === Infinity) return false;
  return last.some((k) => (k.high > swingHigh && k.close < swingHigh) || (k.low < swingLow && k.close > swingLow));
}

export function volumePressure(kl: Kline[]) {
  if (kl.length < 5) return false;
  const last5 = kl.slice(-5);
  return last5[4].volume > last5[3].volume && last5[3].volume > last5[2].volume && last5[2].volume > last5[1].volume;
}

export function anchoredVwapValue(kl: Kline[]): number {
  const sample = kl.slice(-100);
  if (sample.length < 10) return sample[sample.length - 1].close;
  const anchorIndex = findAnchoredVwapIndex(sample, 3);
  const anchored = sample.slice(anchorIndex);
  let pv = 0;
  let v = 0;
  anchored.forEach((k) => {
    const tp = (k.high + k.low + k.close) / 3;
    pv += tp * k.volume;
    v += k.volume;
  });
  return v ? pv / v : anchored[anchored.length - 1].close;
}

export interface FVGBounds {
  bullish: {
    top: number;
    bottom: number;
    midpoint: number;
    exists: boolean;
  };
  bearish: {
    top: number;
    bottom: number;
    midpoint: number;
    exists: boolean;
  };
}

export function fvgBounds(kl: Kline[]): FVGBounds {
  const recent = kl.slice(-20);
  const initial: FVGBounds = {
    bullish: { top: 0, bottom: 0, midpoint: 0, exists: false },
    bearish: { top: 0, bottom: 0, midpoint: 0, exists: false },
  };

  for (let i = 2; i < recent.length; i++) {
    const prev = recent[i - 2];
    const curr = recent[i];

    // Bullish FVG: prev.high < curr.low (gap up)
    if (prev.high < curr.low) {
      const filled = recent.slice(i + 1).some((bar) => bar.low <= prev.high);
      if (!filled) {
        initial.bullish = {
          top: curr.low,
          bottom: prev.high,
          midpoint: (curr.low + prev.high) / 2,
          exists: true,
        };
      }
    }

    // Bearish FVG: prev.low > curr.high (gap down)
    if (prev.low > curr.high) {
      const filled = recent.slice(i + 1).some((bar) => bar.high >= prev.low);
      if (!filled) {
        initial.bearish = {
          top: prev.low,
          bottom: curr.high,
          midpoint: (prev.low + curr.high) / 2,
          exists: true,
        };
      }
    }
  }

  return initial;
}

export interface SweepLevel {
  price: number;
  type: "bullish" | "bearish";
  exists: boolean;
}

export function findSweepLevel(kl: Kline[]): SweepLevel {
  const last = kl.slice(-20);
  const { swingHigh, swingLow } = findStructureBounds(kl);

  // Bullish sweep: low < swingLow, then close > swingLow (liquidity grab from below)
  for (const k of last) {
    if (k.low < swingLow && k.close > swingLow) {
      return { price: k.high, type: "bullish", exists: true };
    }
  }

  // Bearish sweep: high > swingHigh, then close < swingHigh (liquidity grab from above)
  for (const k of last) {
    if (k.high > swingHigh && k.close < swingHigh) {
      return { price: k.low, type: "bearish", exists: true };
    }
  }

  return { price: 0, type: "bullish", exists: false };
}

export function score(args: {
  structure: string;
  fvgBullish: boolean;
  fvgBearish: boolean;
  sweep: boolean;
  rsi: number;
  mfi: number;
  vwap: string;
  change: number;
  noisy: boolean;
  volumePressure: boolean;
  dividendStrike?: boolean;
  moneySurge?: boolean;
  shakeout?: boolean;
  rangeSqueeze?: boolean;
}) {
  let s = 4.5;
  const bullish = args.structure === "BOS_UP" || args.structure === "CHOCH_UP";
  const bearish = args.structure === "BOS_DOWN" || args.structure === "CHOCH_DOWN";
  if (args.structure === "BOS_UP") s += 2.2;
  else if (args.structure === "CHOCH_UP") s += 1.2;
  else if (args.structure === "BOS_DOWN") s -= 2.5;
  else if (args.structure === "CHOCH_DOWN") s -= 1.2;
  if (args.fvgBullish && bullish) s += 0.8;
  if (args.fvgBearish) s -= 0.8;
  if (args.sweep && bullish) s += 0.9;
  if (args.sweep && bearish) s -= 0.7;
  if (args.vwap === "ABOVE" && bullish) s += 0.7;
  else if (args.vwap === "BELOW" && bearish) s -= 0.7;
  if (args.rsi > 90 && !bullish) s -= 0.5;
  if (args.rsi > 80 && bullish) s += 0.3;
  if (args.mfi > 80 && !bullish) s -= 0.3;
  if (args.mfi < 20 && bullish) s += 0.4;
  if (args.change > 5 && bullish) s += 0.3;
  if (args.change < -5) s -= 0.3;
  if (args.volumePressure) s += 0.2;
  if (args.noisy) s -= 1.0;
  if (args.dividendStrike) s += 1.4;
  if (args.moneySurge) s += 1.0;
  if (args.shakeout) s += 1.4;
  if (args.rangeSqueeze) s += 0.5;
  if (bearish) s = Math.min(s, 4.5);
  return clamp(parseFloat(s.toFixed(1)), 0, 10);
}

export function computeBollinger(closes: number[], period = 20, mult = 2) {
  if (closes.length < period) {
    const last = closes[closes.length - 1] ?? 0;
    return { upper: last, mid: last, lower: last, squeeze: false, pctB: 0.5 };
  }
  const slice = closes.slice(-period);
  const mid = slice.reduce((s, x) => s + x, 0) / period;
  const variance = slice.reduce((s, x) => s + (x - mid) ** 2, 0) / period;
  const sd = Math.sqrt(variance);
  const upper = mid + mult * sd;
  const lower = mid - mult * sd;
  const last = closes[closes.length - 1];
  const width = (upper - lower) / mid;
  const squeeze = width < 0.04;
  const pctB = upper === lower ? 0.5 : (last - lower) / (upper - lower);
  return { upper, mid, lower, squeeze, pctB: parseFloat(pctB.toFixed(3)) };
}

export function computeATR(kl: Kline[], period = 14): number {
  if (kl.length < 2) return 0;
  const trs = [];
  for (let i = 1; i < kl.length; i++) {
    const tr = Math.max(
      kl[i].high - kl[i].low,
      Math.abs(kl[i].high - kl[i - 1].close),
      Math.abs(kl[i].low - kl[i - 1].close)
    );
    trs.push(tr);
  }
  if (trs.length < period) return trs.reduce((a, b) => a + b, 0) / trs.length;
  // Simple moving average of TR for ATR
  return trs.slice(-period).reduce((a, b) => a + b, 0) / period;
}

export function computeADX(kl: Kline[], period = 14): number {
  if (kl.length < period * 2) return 0;
  const trs = [], pdms = [], ndms = [];
  for (let i = 1; i < kl.length; i++) {
    const tr = Math.max(
      kl[i].high - kl[i].low,
      Math.abs(kl[i].high - kl[i - 1].close),
      Math.abs(kl[i].low - kl[i - 1].close)
    );
    const upMove = kl[i].high - kl[i - 1].high;
    const downMove = kl[i - 1].low - kl[i].low;
    let pdm = 0, ndm = 0;
    if (upMove > downMove && upMove > 0) pdm = upMove;
    if (downMove > upMove && downMove > 0) ndm = downMove;
    trs.push(tr); pdms.push(pdm); ndms.push(ndm);
  }
  const smooth = (arr: number[], per: number) => {
    const smoothed = [arr.slice(0, per).reduce((a,b)=>a+b,0)];
    for (let i = per; i < arr.length; i++) {
      smoothed.push(smoothed[smoothed.length - 1] - (smoothed[smoothed.length - 1] / per) + arr[i]);
    }
    return smoothed;
  };
  const atr = smooth(trs, period);
  const spdm = smooth(pdms, period);
  const sndm = smooth(ndms, period);
  const dxs = [];
  for (let i = 0; i < atr.length; i++) {
    const diPlus = (spdm[i] / atr[i]) * 100 || 0;
    const diMinus = (sndm[i] / atr[i]) * 100 || 0;
    const dx = Math.abs(diPlus - diMinus) / (diPlus + diMinus) * 100 || 0;
    dxs.push(dx);
  }
  if (dxs.length < period) return 0;
  let adx = dxs.slice(0, period).reduce((a,b)=>a+b,0) / period;
  for (let i = period; i < dxs.length; i++) {
    adx = ((adx * (period - 1)) + dxs[i]) / period;
  }
  return adx;
}

export function wma(data: number[], period: number): number {
  if (data.length < period) return data[data.length - 1] || 0;
  const slice = data.slice(-period);
  let norm = 0;
  let sum = 0;
  for (let i = 0; i < period; i++) {
    const weight = (i + 1);
    norm += weight;
    sum += slice[i] * weight;
  }
  return sum / norm;
}

export function hullMovingAverage(closes: number[], period: number): number {
  if (closes.length < period) return closes[closes.length - 1] || 0;
  const halfLength = Math.floor(period / 2);
  const sqrtLength = Math.floor(Math.sqrt(period));
  const rawHma = [];
  for (let i = period; i <= closes.length; i++) {
    const subCloses = closes.slice(0, i);
    const wma1 = wma(subCloses, halfLength);
    const wma2 = wma(subCloses, period);
    rawHma.push(2 * wma1 - wma2);
  }
  return wma(rawHma, sqrtLength);
}

export function hmaSlope(closes: number[], period: number): number {
  if (closes.length < period + 1) return 0;
  const current = hullMovingAverage(closes, period);
  const prev = hullMovingAverage(closes.slice(0, -1), period);
  return current - prev;
}

export function anchoredVwapByOffset(kl: Kline[], offset: number): number {
  if (kl.length === 0) return 0;
  const startIndex = Math.max(0, kl.length - offset);
  const anchored = kl.slice(startIndex);
  let pv = 0;
  let v = 0;
  anchored.forEach((k) => {
    const tp = (k.high + k.low + k.close) / 3;
    pv += tp * k.volume;
    v += k.volume;
  });
  return v ? pv / v : anchored[anchored.length - 1].close;
}

export function isVolumeBreakout(kl: Kline[], period = 26): boolean {
  if (kl.length < period + 1) return false;
  const last = kl[kl.length - 1];
  const avgVol = kl.slice(-period - 1, -1).reduce((s, k) => s + k.volume, 0) / period;
  const bodySize = Math.abs(last.close - last.open);
  const range = last.high - last.low;
  const bodyPct = range === 0 ? 0 : bodySize / range;
  return last.volume > avgVol && bodyPct > 0.45;
}

export function computeSqueeze(kl: Kline[]) {
  const bb_length = 20, bb_mult = 2.0;
  const kc_length = 20, kc_mult = 1.5;
  if (kl.length < bb_length) return { sqzOn: false };
  
  const closes = kl.slice(-bb_length).map(k => k.close);
  const sqz_basis = closes.reduce((a, b) => a + b, 0) / bb_length;
  
  let variance = 0;
  for (const c of closes) {
    variance += Math.pow(c - sqz_basis, 2);
  }
  const dev = bb_mult * Math.sqrt(variance / bb_length);
  const upperBB = sqz_basis + dev;
  const lowerBB = sqz_basis - dev;
  
  const kcCloses = kl.slice(-kc_length).map(k => k.close);
  const ma_kc = kcCloses.reduce((a, b) => a + b, 0) / kc_length;
  
  const ranges = kl.slice(-kc_length).map(k => k.high - k.low);
  const range_ema = ema(ranges, kc_length);
  
  const upperKC = ma_kc + range_ema * kc_mult;
  const lowerKC = ma_kc - range_ema * kc_mult;
  
  const sqzOn = (lowerBB > lowerKC) && (upperBB < upperKC);
  return { sqzOn, upperKC, lowerKC, upperBB, lowerBB };
}

export function sma(closes: number[], period: number): number {
  if (closes.length < period) return closes[closes.length - 1] || 0;
  return closes.slice(-period).reduce((a, b) => a + b, 0) / period;
}

export function ema(data: number[], period: number): number {
  if (data.length === 0) return 0;
  let res = data[0];
  const alpha = 2 / (period + 1);
  for (let i = 1; i < data.length; i++) {
    res = (data[i] - res) * alpha + res;
  }
  return res;
}

export function computeEfficiencyRatio(closes: number[], period: number): number {
  if (closes.length <= period) return 0;
  const change = Math.abs(closes[closes.length - 1] - closes[closes.length - 1 - period]);
  let volatility = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    volatility += Math.abs(closes[i] - closes[i - 1]);
  }
  return volatility === 0 ? 0 : (change / volatility) * 100;
}



export {
  computeWaveStructurePro as computeWaveStructure,
  computeWaveMomentumSeries,
  computeBasis26Series,
  type WaveStructureProResult,
  type MarketStructureInfo,
  type ValueAnchorInfo,
  type MarketSpecificInfo
} from "./wave-structure";


import { computeTachyonDnaWasmSync } from "./wasm-bridge";

export function computeTachyonDNA(kl: Kline[]) {
  let targetPrice = 0;
  let cumPercent = 0;
  
  try {
    const closes = kl.map(k => k.close);
    const highs = kl.map(k => k.high);
    const lows = kl.map(k => k.low);
    const vols = kl.map(k => k.volume);
    
    const wasmRes = computeTachyonDnaWasmSync(closes, highs, lows, vols);
    targetPrice = wasmRes.targetPrice;
    cumPercent = wasmRes.cumPercent;
  } catch (e) {
    console.error("WASM Tachyon DNA calculation failed", e);
  }
  
  return { targetPrice, cumPercent };
}

export function computeCVD(kl: Kline[]) {
  let cvd = 0;
  const cvdArr = [];
  for (const k of kl) {
    if (k.takerBuyVolume !== undefined) {
      const takerSellVolume = k.volume - k.takerBuyVolume;
      const delta = k.takerBuyVolume - takerSellVolume;
      cvd += delta;
    } else {
      if (k.close > k.open) cvd += k.volume;
      else if (k.close < k.open) cvd -= k.volume;
    }
    cvdArr.push(cvd);
  }
  return cvdArr;
}

export function findDivergences(kl: Kline[], mfiArr: number[], cvdArr: number[]) {
  if (kl.length < 15) return { bullDiv: false, bearDiv: false, hiddenBull: false, hiddenBear: false };
  
  const getPivotLow = (index: number) => {
    const p = kl[index].low;
    const left = kl.slice(index - 5, index).every(k => k.low >= p);
    const right = kl.slice(index + 1, index + 6).every(k => k.low > p);
    return left && right;
  };
  
  const getPivotHigh = (index: number) => {
    const p = kl[index].high;
    const left = kl.slice(index - 5, index).every(k => k.high <= p);
    const right = kl.slice(index + 1, index + 6).every(k => k.high < p);
    return left && right;
  };
  
  let lastLowPrc = Infinity, lastLowMfi = Infinity, lastLowCvd = Infinity;
  let lastHighPrc = -Infinity, lastHighMfi = -Infinity, lastHighCvd = -Infinity;
  let bullDiv = false, bearDiv = false, hiddenBull = false, hiddenBear = false;
  
  for (let i = 5; i < kl.length - 6; i++) {
    if (getPivotLow(i)) {
      if (lastLowPrc !== Infinity) {
        if (kl[i].low < lastLowPrc && (mfiArr[i] > lastLowMfi || cvdArr[i] > lastLowCvd)) bullDiv = true;
        if (kl[i].low > lastLowPrc && (mfiArr[i] < lastLowMfi || cvdArr[i] < lastLowCvd)) hiddenBull = true;
      }
      lastLowPrc = kl[i].low; lastLowMfi = mfiArr[i]; lastLowCvd = cvdArr[i];
    }
    
    if (getPivotHigh(i)) {
      if (lastHighPrc !== -Infinity) {
        if (kl[i].high > lastHighPrc && (mfiArr[i] < lastHighMfi || cvdArr[i] < lastHighCvd)) bearDiv = true;
        if (kl[i].high < lastHighPrc && (mfiArr[i] > lastHighMfi || cvdArr[i] > lastHighCvd)) hiddenBear = true;
      }
      lastHighPrc = kl[i].high; lastHighMfi = mfiArr[i]; lastHighCvd = cvdArr[i];
    }
  }
  
  return { bullDiv, bearDiv, hiddenBull, hiddenBear };
}

export function findOrderBlocks(kl: Kline[]) {
  const obLookback = 5;
  if (kl.length < obLookback * 2 + 1) return { resistance: [], support: [] };
  
  const resistance = [];
  const support = [];
  
  for (let i = obLookback; i < kl.length - obLookback; i++) {
    const p = kl[i];
    const isHigh = kl.slice(i - obLookback, i).every(k => k.high <= p.high) && kl.slice(i + 1, i + obLookback + 1).every(k => k.high <= p.high);
    const isLow = kl.slice(i - obLookback, i).every(k => k.low >= p.low) && kl.slice(i + 1, i + obLookback + 1).every(k => k.low >= p.low);
    
    if (isHigh) {
      const top = p.high;
      const bot = Math.max(p.open, p.close);
      if (top !== bot) resistance.push({ top, bot, index: i });
    }
    if (isLow) {
      const bot = p.low;
      const top = Math.min(p.open, p.close);
      if (top !== bot) support.push({ top, bot, index: i });
    }
  }
  
  const validRes = resistance.filter(r => !kl.slice(r.index + 1).some(k => k.high > r.top)).slice(-5);
  const validSup = support.filter(s => !kl.slice(s.index + 1).some(k => k.low < s.bot)).slice(-5);
  
  return { resistance: validRes, support: validSup };
}

export function computeOIFlow(oiHist: any[], kl: Kline[]) {
  if (!oiHist || oiHist.length < 2 || kl.length < 3) return { isGomLong: false, isGomShort: false, isShortCover: false, isLongLiq: false };
  
  // Náº¿n hiá»‡n táº¡i chÆ°a Ä‘Ã³ng lÃ  kl.length - 1. Náº¿n Ä‘Ã£ Ä‘Ã³ng gáº§n nháº¥t lÃ  kl.length - 2.
  const targetCandle = kl[kl.length - 2];
  const prevCandle = kl[kl.length - 3];
  const priceChange = targetCandle.close - prevCandle.close;
  
  const currentOI = parseFloat(oiHist[oiHist.length - 1].sumOpenInterest);
  const prevOI = parseFloat(oiHist[oiHist.length - 2].sumOpenInterest);
  const oiChange = currentOI - prevOI;
  
  const isGomLong = priceChange > 0 && oiChange > 0;
  const isGomShort = priceChange < 0 && oiChange > 0;
  const isShortCover = priceChange > 0 && oiChange < 0;
  const isLongLiq = priceChange < 0 && oiChange < 0;
  
  return { isGomLong, isGomShort, isShortCover, isLongLiq };
}

export function computeLiquidationMap(kl: Kline[]) {
  const { swingHigh: pH, swingLow: pL } = findStructureBounds(kl);
  
  const shortLiqs = pH > 0 ? [
    { type: '100x', price: pH * 1.01 },
    { type: '50x', price: pH * 1.02 },
    { type: '25x', price: pH * 1.04 },
    { type: '10x', price: pH * 1.10 }
  ] : [];
  
  const longLiqs = pL !== Infinity ? [
    { type: '100x', price: pL * 0.99 },
    { type: '50x', price: pL * 0.98 },
    { type: '25x', price: pL * 0.96 },
    { type: '10x', price: pL * 0.90 }
  ] : [];
  
  return { longLiqs, shortLiqs, pH, pL };
}

