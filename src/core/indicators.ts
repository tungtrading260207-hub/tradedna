// Bộ chỉ báo nâng cao: MFI, CMF, Bollinger, Ichimoku, Squat Bar
import type { Kline } from "./marketEngine";

export interface AdvancedIndicators {
  mfi: number;                    // Money Flow Index 14
  cmf: number;                    // Chaikin Money Flow 20
  bb: { upper: number; mid: number; lower: number; squeeze: boolean; pctB: number };
  ichimoku: { tenkan: number; kijun: number; senkouA: number; senkouB: number; aboveCloud: boolean };
  ma26: number;
  squatBar: boolean;              // Volume cực cao + biên độ nến nhỏ ⇒ hấp thụ
  squatStrength: number;          // 0-3
  adx: number;                    // Average Directional Index
}

export function computeMFI(kl: Kline[], period = 14): number {
  if (kl.length < period + 1) return 50;
  let pos = 0, neg = 0;
  for (let i = kl.length - period; i < kl.length; i++) {
    const tp = (kl[i].high + kl[i].low + kl[i].close) / 3;
    const tpPrev = (kl[i - 1].high + kl[i - 1].low + kl[i - 1].close) / 3;
    const flow = tp * kl[i].volume;
    if (tp > tpPrev) pos += flow;
    else if (tp < tpPrev) neg += flow;
  }
  if (neg === 0) return 100;
  const ratio = pos / neg;
  return Math.round(100 - 100 / (1 + ratio));
}

export function computeCMF(kl: Kline[], period = 20): number {
  if (kl.length < period) return 0;
  const slice = kl.slice(-period);
  let mfvSum = 0, volSum = 0;
  for (const k of slice) {
    const range = k.high - k.low;
    const mfm = range === 0 ? 0 : ((k.close - k.low) - (k.high - k.close)) / range;
    mfvSum += mfm * k.volume;
    volSum += k.volume;
  }
  return volSum === 0 ? 0 : parseFloat((mfvSum / volSum).toFixed(3));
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
  const squeeze = width < 0.04; // <4% — đợt thắt chặt
  const pctB = upper === lower ? 0.5 : (last - lower) / (upper - lower);
  return { upper, mid, lower, squeeze, pctB: parseFloat(pctB.toFixed(3)) };
}

export function computeIchimoku(kl: Kline[]) {
  const last = kl[kl.length - 1]?.close ?? 0;
  const hi = (n: number) => Math.max(...kl.slice(-n).map(k => k.high));
  const lo = (n: number) => Math.min(...kl.slice(-n).map(k => k.low));
  if (kl.length < 52) return { tenkan: last, kijun: last, senkouA: last, senkouB: last, aboveCloud: false };
  const tenkan = (hi(9) + lo(9)) / 2;
  const kijun = (hi(26) + lo(26)) / 2;
  const senkouA = (tenkan + kijun) / 2;
  const senkouB = (hi(52) + lo(52)) / 2;
  const cloudTop = Math.max(senkouA, senkouB);
  return { tenkan, kijun, senkouA, senkouB, aboveCloud: last > cloudTop };
}

export function computeMA(closes: number[], period = 26): number {
  if (closes.length < period) return closes[closes.length - 1] ?? 0;
  const slice = closes.slice(-period);
  return slice.reduce((s, x) => s + x, 0) / period;
}

// Squat Bar: nến gần nhất có Volume >> trung bình + biên độ thân nến << trung bình
export function detectSquatBar(kl: Kline[]): { squatBar: boolean; strength: number } {
  if (kl.length < 30) return { squatBar: false, strength: 0 };
  const last = kl[kl.length - 1];
  const prior = kl.slice(-21, -1);
  const avgVol = prior.reduce((s, k) => s + k.volume, 0) / prior.length;
  const avgRange = prior.reduce((s, k) => s + (k.high - k.low), 0) / prior.length;
  const lastRange = last.high - last.low;
  const volRatio = avgVol === 0 ? 0 : last.volume / avgVol;
  const rangeRatio = avgRange === 0 ? 1 : lastRange / avgRange;
  // Volume gấp ≥1.8 lần TB, biên độ ≤0.6 TB ⇒ squat bar (cá mập hấp thụ)
  let strength = 0;
  if (volRatio >= 1.8) strength += 1;
  if (volRatio >= 2.5) strength += 1;
  if (rangeRatio <= 0.6) strength += 1;
  return { squatBar: volRatio >= 1.8 && rangeRatio <= 0.7, strength };
}

export function computeADX(kl: Kline[], period = 14): number {
  if (!kl || kl.length < period + 1) return 0;
  
  const n = kl.length;
  const trArr: number[] = new Array(n).fill(0);
  const pdmArr: number[] = new Array(n).fill(0);
  const ndmArr: number[] = new Array(n).fill(0);

  for (let i = 1; i < n; i++) {
    const cur = kl[i];
    const prev = kl[i - 1];

    trArr[i] = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );

    const upMove = cur.high - prev.high;
    const downMove = prev.low - cur.low;

    pdmArr[i] = (upMove > downMove && upMove > 0) ? upMove : 0;
    ndmArr[i] = (downMove > upMove && downMove > 0) ? downMove : 0;
  }

  // Khởi tạo tổng period đầu tiên
  let trSmooth = 0;
  let pdmSmooth = 0;
  let ndmSmooth = 0;

  const initLen = Math.min(n, period + 1);
  for (let i = 1; i < initLen; i++) {
    trSmooth += trArr[i];
    pdmSmooth += pdmArr[i];
    ndmSmooth += ndmArr[i];
  }

  if (n <= period + 1) {
    if (trSmooth === 0) return 0;
    const pdi = (pdmSmooth / trSmooth) * 100;
    const ndi = (ndmSmooth / trSmooth) * 100;
    const sumDi = pdi + ndi;
    return sumDi === 0 ? 0 : parseFloat((Math.abs(pdi - ndi) / sumDi * 100).toFixed(2));
  }

  // Chuỗi DX qua Wilder's Smoothing
  const dxSeries: number[] = [];
  
  // Nến thứ period
  let pdi = trSmooth === 0 ? 0 : (pdmSmooth / trSmooth) * 100;
  let ndi = trSmooth === 0 ? 0 : (ndmSmooth / trSmooth) * 100;
  let sumDi = pdi + ndi;
  dxSeries.push(sumDi === 0 ? 0 : (Math.abs(pdi - ndi) / sumDi) * 100);

  for (let i = period + 1; i < n; i++) {
    trSmooth = trSmooth - (trSmooth / period) + trArr[i];
    pdmSmooth = pdmSmooth - (pdmSmooth / period) + pdmArr[i];
    ndmSmooth = ndmSmooth - (ndmSmooth / period) + ndmArr[i];

    pdi = trSmooth === 0 ? 0 : (pdmSmooth / trSmooth) * 100;
    ndi = trSmooth === 0 ? 0 : (ndmSmooth / trSmooth) * 100;
    sumDi = pdi + ndi;
    dxSeries.push(sumDi === 0 ? 0 : (Math.abs(pdi - ndi) / sumDi) * 100);
  }

  if (dxSeries.length === 0) return 0;

  // Tính ADX bằng Wilder's Smoothing trên chuỗi DX
  if (dxSeries.length < period) {
    const avgDx = dxSeries.reduce((s, x) => s + x, 0) / dxSeries.length;
    return parseFloat(avgDx.toFixed(2));
  }

  let adx = dxSeries.slice(0, period).reduce((s, x) => s + x, 0) / period;
  for (let i = period; i < dxSeries.length; i++) {
    adx = ((adx * (period - 1)) + dxSeries[i]) / period;
  }

  return parseFloat(adx.toFixed(2));
}

export function computeAdvanced(kl: Kline[]): AdvancedIndicators {
  const closes = kl.map(k => k.close);
  const sq = detectSquatBar(kl);
  return {
    mfi: computeMFI(kl),
    cmf: computeCMF(kl),
    bb: computeBollinger(closes),
    ichimoku: computeIchimoku(kl),
    ma26: computeMA(closes, 26),
    squatBar: sq.squatBar,
    squatStrength: sq.strength,
    adx: computeADX(kl),
  };
}
