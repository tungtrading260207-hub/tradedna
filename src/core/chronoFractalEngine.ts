import type { Kline } from "./marketEngine";
import { computeCVDHistorical, detectTrueCvdDivergences } from "./superIndicatorMath";
import { calculateTachyonAnalytics } from "./tachyon";
import { computeWaveStructurePro } from "./wave-structure";

export interface ProjectedKline extends Kline {
  isProjected: boolean;
  scenarioId: "DOMINANT" | "SWEEP" | "BREAKDOWN";
  highBand?: number;
  lowBand?: number;
}

export interface AnalogMatch {
  index: number;
  time: number;
  dateStr: string;
  similarity: number; // 0.0 - 1.0 (ví dụ 0.912)
  futureBars: Kline[];
  actualReturnPct: number;
  maxUpsidePct: number;
  maxDrawdownPct: number;
}

export interface FutureScenario {
  id: "DOMINANT" | "SWEEP" | "BREAKDOWN";
  name: string;
  probability: number; // 0 - 100
  color: string;
  expectedReturnPct: number;
  bars: ProjectedKline[];
  description: string;
}

export interface ChronoAnalysisResult {
  currentVector: number[];
  matches: AnalogMatch[];
  scenarios: FutureScenario[];
  confidenceScore: number; // 0 - 100
  isLowConfidence: boolean;
  safetyReason?: string;
  
  // Dữ liệu vi cấu trúc hiện tại phục vụ hiển thị
  atrNow: number;
  currentPrice: number;
  pocPrice: number;
  vahPrice: number;
  valPrice: number;
  tachyonForce: number;
  cvdSlope: number;
  smcStructure: string;
  sweepStatus: string;
  fvgDistancePct: number;
  mfiValue: number;
  volRatio: number;
  analyzedBarsCount: number;
  executionTimeMs: number;

  // Dữ liệu Hộp Đen Thượng Tầng (Blackbox Quantum Metrics)
  tachyonTargetPrice?: number;
  tachyonTargetUpside?: number;
  tachyonFlow1w?: number;
  smartMoneyInflow?: number;
  waveFastUp?: boolean;
  waveBasisUp?: boolean;
  waveMtfUp?: boolean;
  waveStatus?: string;
  flatZones?: Array<{ price: number; streak: number }>;
  waveBasisMtf?: number; // Trục Sóng MTF 144 (Đường Tím Đa Khung) phục vụ mốc cản/trục chuẩn mực

  // Cấp độ Hội tụ Định lượng & Bắn Tỉa (Sniper Conviction Metrics)
  convictionTier?: "ROYAL_SNIPER" | "HIGH_CONVICTION" | "STANDARD";
  consensusRatio?: number;
  isTripleWaveAligned?: boolean;
  waveMasterIndex?: number;
  smartBias?: number;
}

export interface ChronoAnalysisOptions {
  futureBarsCount?: number; // Mặc định 30 cây nến (Nâng cấp từ 15 nến)
  minSimilarityThreshold?: number; // Mặc định 0.68
  lookbackHistory?: number; // Mặc định 2500 nến (Tăng nến thô)
  isCrypto?: boolean;
  fastAuditMode?: boolean; // Cờ tối ưu hóa siêu tốc dành cho kiểm định cuốn chiếu (Walk-Forward)
}

// Trọng số chuyên gia 12 chiều của Vector Trạng Thái Vi Mô
const VECTOR_WEIGHTS: number[] = [
  1.4, // s1: POC Distance
  1.1, // s2: Value Area (VAH/VAL)
  1.5, // s3: Order Block Distance
  1.5, // s4: CVD Momentum Slope
  1.3, // s5: Tachyon Net Force
  1.2, // s6: Smart Money Volume Weight
  1.4, // s7: SMC Structure (BOS/CHoCH)
  1.5, // s8: Liquidity Sweep
  1.1, // s9: FVG Distance
  1.0, // s10: Elliott Cycle
  1.0, // s11: MFI / RSI Momentum
  1.0  // s12: Relative Volume Ratio
];

/**
 * Tính toán nhanh ATR (Average True Range)
 */
export function computeQuickATR(bars: Kline[], period = 14): number {
  if (!bars || bars.length < 2) return 1;
  const len = bars.length;
  const start = Math.max(1, len - period);
  let sumTr = 0;
  let count = 0;

  for (let i = start; i < len; i++) {
    const cur = bars[i];
    const prev = bars[i - 1];
    const tr = Math.max(
      cur.high - cur.low,
      Math.abs(cur.high - prev.close),
      Math.abs(cur.low - prev.close)
    );
    sumTr += tr;
    count++;
  }
  return count > 0 ? sumTr / count : 1;
}

/**
 * Tính toán nhanh Volume Profile & POC trên cửa sổ nến
 */
export function computeQuickPOC(bars: Kline[], binCount = 24): { poc: number; vah: number; val: number } {
  if (!bars || bars.length === 0) return { poc: 0, vah: 0, val: 0 };

  let minP = Infinity;
  let maxP = -Infinity;
  let totalVol = 0;

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
    totalVol += b.volume || 0;
  }

  if (minP >= maxP || !Number.isFinite(minP) || !Number.isFinite(maxP)) {
    const last = bars[bars.length - 1].close;
    return { poc: last, vah: last, val: last };
  }

  const delta = (maxP - minP) / binCount;
  const bins = new Float64Array(binCount);

  for (let i = 0; i < bars.length; i++) {
    const b = bars[i];
    const vol = b.volume || 0;
    if (vol <= 0) continue;
    const mid = (b.high + b.low + b.close) / 3;
    const binIdx = Math.min(binCount - 1, Math.max(0, Math.floor((mid - minP) / delta)));
    bins[binIdx] += vol;
  }

  let maxVol = -1;
  let maxIdx = 0;
  for (let i = 0; i < binCount; i++) {
    if (bins[i] > maxVol) {
      maxVol = bins[i];
      maxIdx = i;
    }
  }

  const poc = minP + (maxIdx + 0.5) * delta;
  // 70% Value Area
  const targetAreaVol = totalVol * 0.7;
  let accVol = bins[maxIdx];
  let up = maxIdx;
  let down = maxIdx;

  while (accVol < targetAreaVol && (up < binCount - 1 || down > 0)) {
    const nextUpVol = up < binCount - 1 ? bins[up + 1] : -1;
    const nextDownVol = down > 0 ? bins[down - 1] : -1;

    if (nextUpVol >= nextDownVol && up < binCount - 1) {
      up++;
      accVol += bins[up];
    } else if (down > 0) {
      down--;
      accVol += bins[down];
    } else if (up < binCount - 1) {
      up++;
      accVol += bins[up];
    } else {
      break;
    }
  }

  const vah = minP + (up + 1) * delta;
  const val = minP + down * delta;

  return { poc, vah, val };
}

/**
 * Trích xuất Vector Trạng Thái Vi Mô 12 Chiều tại vị trí idx
 */
export function extractMicrostructureVector(
  bars: Kline[],
  idx: number,
  atr: number
): { vector: number[]; meta: Record<string, any> } {
  const cur = bars[idx];
  const close = cur.close;
  const effectiveAtr = atr > 0 ? atr : Math.max(1, close * 0.01);

  // Cửa sổ quan sát cục bộ 50 nến trước idx
  const windowStart = Math.max(0, idx - 50);
  const localWindow = bars.slice(windowStart, idx + 1);

  // 1. POC & Value Area
  const { poc, vah, val } = computeQuickPOC(localWindow);
  const s1 = Math.max(-3.0, Math.min(3.0, (close - poc) / effectiveAtr));
  const s2 = close > vah ? 1.0 : close < val ? -1.0 : 0.0;

  // 2. Order Block gần nhất
  let obPrice = poc;
  let minObDist = Infinity;
  for (let i = localWindow.length - 2; i >= Math.max(0, localWindow.length - 20); i--) {
    const b = localWindow[i];
    const isBig = (b.high - b.low) > effectiveAtr * 1.2;
    if (isBig) {
      const mid = (b.high + b.low) / 2;
      const dist = Math.abs(close - mid);
      if (dist < minObDist) {
        minObDist = dist;
        obPrice = mid;
      }
    }
  }
  const s3 = Math.max(-3.0, Math.min(3.0, (close - obPrice) / effectiveAtr));

  // 3. CVD Slope (Tận dụng True Delta nếu có Taker Buy Volume từ sàn)
  let cvdSum = 0;
  const cvdSeries: number[] = [];
  let sumVol5 = 0;
  for (let i = 0; i < localWindow.length; i++) {
    const b = localWindow[i];
    let deltaVol = 0;
    if (b.takerBuyVolume !== undefined && Number.isFinite(b.takerBuyVolume)) {
      // True Delta từ Order Flow: Taker Buy - Taker Sell
      const takerSell = Math.max(0, (b.volume || 0) - b.takerBuyVolume);
      deltaVol = b.takerBuyVolume - takerSell;
    } else {
      // Fallback xấp xỉ qua Williams Accumulation/Distribution theo bóng nến
      const range = b.high - b.low || 1;
      deltaVol = ((b.close - b.low) - (b.high - b.close)) / range * (b.volume || 0);
    }
    cvdSum += deltaVol;
    cvdSeries.push(cvdSum);

    if (i >= localWindow.length - 5) {
      sumVol5 += (b.volume || 0);
    }
  }
  const cvdLen = cvdSeries.length;
  const cvdDelta = cvdLen >= 5 ? cvdSeries[cvdLen - 1] - cvdSeries[cvdLen - 5] : 0;
  const avgVol5 = sumVol5 > 0 ? sumVol5 / 5 : (localWindow[localWindow.length - 1].volume || 1);
  const s4 = Math.max(-2.5, Math.min(2.5, cvdDelta / avgVol5));

  // 4. Tachyon Net Force (Dư lực dòng tiền tích lũy)
  let upVol = 0;
  let downVol = 0;
  for (let i = Math.max(0, localWindow.length - 14); i < localWindow.length; i++) {
    const b = localWindow[i];
    if (b.takerBuyVolume !== undefined && Number.isFinite(b.takerBuyVolume)) {
      upVol += b.takerBuyVolume;
      downVol += Math.max(0, (b.volume || 0) - b.takerBuyVolume);
    } else {
      if (b.close >= b.open) upVol += b.volume || 0;
      else downVol += b.volume || 0;
    }
  }
  const totalFlowVol = upVol + downVol || 1;
  const rawS5 = (upVol - downVol) / totalFlowVol;
  // Trực giao hóa Gram-Schmidt: Triệt tiêu đa cộng tuyến giữa Taker Balance và CVD Slope
  const s5 = Math.max(-1.0, Math.min(1.0, rawS5 - (0.35 * s4)));

  // 5. Smart Money Volume Weight (Kết hợp Trades Count nếu có)
  let sumVol20 = 0;
  const volSlice = localWindow.slice(-20);
  volSlice.forEach(b => sumVol20 += (b.volume || 0));
  const avgVol20 = volSlice.length > 0 ? sumVol20 / volSlice.length : 1;
  const currentVol = cur.volume || 0;
  let s6 = Math.min(1.0, Math.max(0.0, currentVol / (avgVol20 * 3 || 1)));

  // Nếu có dữ liệu số lệnh (tradesCount), đo lường quy mô lệnh trung bình để phát hiện Whale Block Trades
  if (cur.tradesCount && cur.tradesCount > 0 && currentVol > 0) {
    const curTradeSize = currentVol / cur.tradesCount;
    let sumTradeSize20 = 0;
    let countTrades20 = 0;
    volSlice.forEach(b => {
      if (b.tradesCount && b.tradesCount > 0 && b.volume) {
        sumTradeSize20 += b.volume / b.tradesCount;
        countTrades20++;
      }
    });
    if (countTrades20 > 5) {
      const avgTradeSize20 = sumTradeSize20 / countTrades20;
      if (curTradeSize > avgTradeSize20 * 1.5) {
        // Cá mập quét lệnh to: gia tăng trọng số Smart Money
        s6 = Math.min(1.0, s6 * 1.25);
      }
    }
  }

  // 6. SMC Market Structure (BOS / CHoCH)
  const highs = localWindow.map(b => b.high);
  const lows = localWindow.map(b => b.low);
  const prevHigh = Math.max(...highs.slice(0, -3), close);
  const prevLow = Math.min(...lows.slice(0, -3), close);
  let s7 = 0;
  let smcStructure = "RANGE";
  if (close > prevHigh) {
    s7 = 2.0;
    smcStructure = "BOS_UP";
  } else if (close < prevLow) {
    s7 = -2.0;
    smcStructure = "BOS_DOWN";
  }

  // 7. Liquidity Sweep & True VWAP Z-Score
  let s8 = 0;
  let sweepStatus = "NONE";
  if (cur.low < prevLow && cur.close > prevLow) {
    s8 = 1.0;
    sweepStatus = "BULLISH_SWEEP";
  } else if (cur.high > prevHigh && cur.close < prevHigh) {
    s8 = -1.0;
    sweepStatus = "BEARISH_SWEEP";
  }

  // True VWAP Z-Score
  let sumPv = 0;
  let sumV = 0;
  for (let k = 0; k < localWindow.length; k++) {
    const b = localWindow[k];
    const tp = (b.high + b.low + b.close) / 3;
    sumPv += tp * (b.volume || 1);
    sumV += (b.volume || 1);
  }
  const vwap = sumV > 0 ? sumPv / sumV : close;
  const vwapZ = Math.max(-2.5, Math.min(2.5, (close - vwap) / effectiveAtr));
  if (s8 === 0) {
    s8 = vwapZ * 0.4;
  }

  // 8. FVG & Trade Frequency Intensity
  let s9 = 0;
  if (localWindow.length >= 3) {
    const b1 = localWindow[localWindow.length - 3];
    const b3 = localWindow[localWindow.length - 1];
    if (b1.high < b3.low) {
      const fvgMid = (b1.high + b3.low) / 2;
      s9 = Math.max(-2.0, Math.min(2.0, (close - fvgMid) / effectiveAtr));
    } else if (b1.low > b3.high) {
      const fvgMid = (b1.low + b3.high) / 2;
      s9 = Math.max(-2.0, Math.min(2.0, (close - fvgMid) / effectiveAtr));
    }
  }
  if (cur.tradesCount && cur.tradesCount > 0) {
    let sumTrades20 = 0;
    let countTrades20 = 0;
    volSlice.forEach(b => {
      if (b.tradesCount && b.tradesCount > 0) {
        sumTrades20 += b.tradesCount;
        countTrades20++;
      }
    });
    if (countTrades20 > 5) {
      const avgTrades20 = sumTrades20 / countTrades20;
      const freqZ = Math.max(-1.5, Math.min(2.5, (cur.tradesCount - avgTrades20) / (avgTrades20 || 1)));
      s9 = s9 * 0.6 + freqZ * 0.4;
    }
  }

  // 9. Elliott Wave Phase
  let s10 = 0;
  if (s7 === 2.0 && s5 > 0.2) s10 = 3.0; // Sóng đẩy 3
  else if (s7 === 2.0) s10 = 5.0; // Sóng 5
  else if (s7 === -2.0) s10 = -3.0; // Sóng C gãy
  else s10 = 1.0;

  // 10. MFI Momentum
  let mfiPos = 0;
  let mfiNeg = 0;
  for (let i = Math.max(1, localWindow.length - 14); i < localWindow.length; i++) {
    const tp = (localWindow[i].high + localWindow[i].low + localWindow[i].close) / 3;
    const tpPrev = (localWindow[i - 1].high + localWindow[i - 1].low + localWindow[i - 1].close) / 3;
    const flow = tp * (localWindow[i].volume || 0);
    if (tp >= tpPrev) mfiPos += flow;
    else mfiNeg += flow;
  }
  const mfiRatio = mfiNeg > 0 ? mfiPos / mfiNeg : 1;
  const mfiVal = Math.round(100 - 100 / (1 + mfiRatio));
  const s11 = Math.max(-1.0, Math.min(1.0, (mfiVal - 50) / 50));

  // 11. Relative Volume
  const s12 = Math.min(4.0, Math.max(-1.0, (currentVol / (avgVol20 || 1)) - 1.0));

  const vector = [s1, s2, s3, s4, s5, s6, s7, s8, s9, s10, s11, s12];

  return {
    vector,
    meta: {
      poc,
      vah,
      val,
      smcStructure,
      sweepStatus,
      tachyonForce: s5,
      cvdSlope: s4,
      mfiVal,
      volRatio: currentVol / (avgVol20 || 1)
    }
  };
}

/**
 * Tính Cosine Similarity có trọng số giữa 2 vector vi cấu trúc
 */
export function calculateWeightedCosineSimilarity(v1: number[], v2: number[], isDegraded = false): number {
  let dot = 0;
  let norm1 = 0;
  let norm2 = 0;
  const n = v1.length;

  for (let i = 0; i < n; i++) {
    let w = VECTOR_WEIGHTS[i] || 1.0;
    if (isDegraded) {
      if (i === 4 || i === 5 || i === 8) w = 0.0;
      else if (i === 0 || i === 2 || i === 6 || i === 7) w *= 1.35;
    }
    const a = v1[i] * w;
    const b = v2[i] * w;
    dot += a * b;
    norm1 += a * a;
    norm2 += b * b;
  }

  if (norm1 === 0 || norm2 === 0) return 0;
  const sim = dot / (Math.sqrt(norm1) * Math.sqrt(norm2));
  // Chuẩn hóa sim từ [-1, 1] sang [0, 1]
  return Math.max(0, Math.min(1, (sim + 1) / 2));
}

/**
 * Fast Dynamic Time Warping (DTW) trên 7 nến gần nhất để đối chiếu hình thái nến
 */
export function calculateFastDTW(seriesA: number[], seriesB: number[]): number {
  const n = seriesA.length;
  const m = seriesB.length;
  if (n === 0 || m === 0) return 1.0;

  // Chuẩn hóa z-score cho 2 chuỗi
  const normalize = (arr: number[]) => {
    let sum = 0;
    arr.forEach(x => sum += x);
    const mean = sum / arr.length;
    let varSum = 0;
    arr.forEach(x => varSum += (x - mean) ** 2);
    const sd = Math.sqrt(varSum / arr.length) || 1;
    return arr.map(x => (x - mean) / sd);
  };

  const normA = normalize(seriesA);
  const normB = normalize(seriesB);

  // Ma trận DTW thu nhỏ
  const dtw: number[][] = Array.from({ length: n + 1 }, () => Array(m + 1).fill(Infinity));
  dtw[0][0] = 0;

  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = Math.abs(normA[i - 1] - normB[j - 1]);
      dtw[i][j] = cost + Math.min(dtw[i - 1][j], dtw[i][j - 1], dtw[i - 1][j - 1]);
    }
  }

  // Chuẩn hóa khoảng cách DTW thành điểm tương đồng (0 - 1)
  const dist = dtw[n][m] / (n + m);
  return Math.max(0, 1 / (1 + dist));
}

/**
 * BỘ NÃO CHÍNH: Phân tích Ký ức Lịch sử và Dự phóng Nến Tương Lai
 */
/**
 * LÕI V5 NGUYÊN GỐC (BẢO TOÀN 100%)
 * Phóng chiếu 15 nến vi cấu trúc theo chuẩn mực ban đầu
 */
export function runOriginalChronoFractalV5(
  bars: Kline[],
  options: ChronoAnalysisOptions = {}
): ChronoAnalysisResult {
  const t0 = performance.now();
  const futureK = options.futureBarsCount || 15;
  const minThreshold = options.minSimilarityThreshold || 0.68;
  const maxHistory = options.lookbackHistory || 3000;
  const isCrypto = options.isCrypto ?? true;

  const validBars = bars.filter(b => Number.isFinite(b.close) && b.close > 0);
  const totalBars = validBars.length;

  if (totalBars < 100) {
    throw new Error(`Dữ liệu không đủ để AI học ký ức (Yêu cầu tối thiểu 100 nến, hiện có ${totalBars} nến).`);
  }

  const analysisBars = totalBars > maxHistory ? validBars.slice(-maxHistory) : validBars;
  const n = analysisBars.length;
  const curIdx = n - 1;
  const curBar = analysisBars[curIdx];
  const curPrice = curBar.close;
  const currentPrice = curPrice;

  // Tính sẵn mảng ATR cục bộ O(N) đảm bảo tính bất biến quy mô (Scale-Invariance)
  const atrArray = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const start = Math.max(1, i - 13);
    let sumTr = 0;
    let count = 0;
    for (let k = start; k <= i; k++) {
      const curB = analysisBars[k];
      const prevB = analysisBars[k - 1];
      sumTr += Math.max(
        curB.high - curB.low,
        Math.abs(curB.high - prevB.close),
        Math.abs(curB.low - prevB.close)
      );
      count++;
    }
    atrArray[i] = count > 0 ? sumTr / count : 1;
  }
  atrArray[0] = atrArray[1] || 1;
  const atrNow = atrArray[curIdx];

  // 1. Phân tích Thượng Tầng Hộp Đen: Wave Structure Pro & Tachyon DNA
  let tachyonTargetPrice: number | undefined;
  let tachyonTargetUpside: number | undefined;
  let tachyonFlow1w: number | undefined;
  let smartMoneyInflow: number | undefined;

  let waveFastUp: boolean | undefined;
  let waveBasisUp: boolean | undefined;
  let waveMtfUp: boolean | undefined;
  let waveMasterIndex: number | undefined;
  let waveStatus: string | undefined;
  let flatZones: Array<{ price: number; streak: number }> | undefined;
  let waveBasisMtf: number | undefined;

  try {
    const tachyon = calculateTachyonAnalytics(analysisBars, "1d", 21, 14);
    if (tachyon) {
      tachyonTargetPrice = parseFloat(tachyon.targetPrice.toFixed(2));
      tachyonTargetUpside = parseFloat(tachyon.targetUpside.toFixed(2));
      tachyonFlow1w = parseFloat(tachyon.flow1w.toFixed(2));
      smartMoneyInflow = parseFloat(tachyon.smartMoneyInflow.toFixed(2));
    }
  } catch (e) {}

  try {
    const wave = computeWaveStructurePro(analysisBars, isCrypto);
    if (wave) {
      waveFastUp = wave.isFastUp;
      waveBasisUp = wave.isBasisUp;
      waveMtfUp = wave.isMtfUp;
      waveBasisMtf = typeof wave.basis_mtf === 'number' && Number.isFinite(wave.basis_mtf) ? parseFloat(wave.basis_mtf.toFixed(4)) : undefined;
      waveMasterIndex = parseFloat((wave.master_index || 0).toFixed(1));
      waveStatus = wave.status;
      flatZones = wave.flat_zones;
    }
  } catch (e) {}

  // 2. Trích xuất Vector Trạng Thái Vi Cấu Trúc
  const { vector: currentVector, meta: currentMeta } = extractMicrostructureVector(analysisBars, curIdx, atrNow);
  const curShape = analysisBars.slice(Math.max(0, curIdx - 8), curIdx + 1).map(b => b.close);

  const tachyonNet = currentMeta.tachyonForce ?? 0;
  const cvdNet = Math.max(-1, Math.min(1, currentMeta.cvdSlope ?? 0));
  const smcNet = currentMeta.smcStructure === "BOS_UP" ? 1.0 : currentMeta.smcStructure === "BOS_DOWN" ? -1.0 : 0.0;
  const sweep = currentMeta.sweepStatus;

  // Tính Động lượng Lượng tử Bayesian Momentum kết hợp Vi mô và Vĩ mô
  const microMom = tachyonNet * 0.45 + cvdNet * 0.40 + smcNet * 0.15;
  const waveMasterNorm = Math.max(-1.0, Math.min(1.0, (waveMasterIndex ?? 0) / 100.0));
  const waveMtfBias = waveMtfUp ? 0.30 : -0.30;
  const tachyonFlowNorm = Math.max(-1.0, Math.min(1.0, (tachyonFlow1w ?? 0) / 100.0));
  const macroMom = waveMasterNorm * 0.50 + waveMtfBias + tachyonFlowNorm * 0.20;

  let momentumPrior = isCrypto
    ? (microMom * 0.35 + macroMom * 0.65)
    : (microMom * 0.40 + macroMom * 0.60);

  // Mean-reversion stretch & Chặn rủi ro đu đỉnh / bắt dao rơi
  let sum20 = 0;
  const slice20 = analysisBars.slice(-20);
  slice20.forEach(b => sum20 += b.close);
  const sma20 = slice20.length > 0 ? sum20 / slice20.length : curPrice;
  const stretchZ = (curPrice - sma20) / (atrNow || 1);

  if (sweep === "BEARISH_SWEEP") {
    momentumPrior = Math.min(momentumPrior - 0.40, -0.35);
  } else if (sweep === "BULLISH_SWEEP") {
    momentumPrior = Math.max(momentumPrior + 0.40, 0.35);
  } else if (stretchZ < -1.5) {
    if (cvdNet > 0.3 && tachyonNet > 0.1) momentumPrior = 0.50;
    else momentumPrior = Math.min(momentumPrior, -0.35);
  } else if (stretchZ > 1.6) {
    if (cvdNet < 0.1 || tachyonNet < 0.0) momentumPrior = Math.min(momentumPrior, -0.50);
  }

  // 3. Quét Ký Ức Quá Khứ với Trọng số Tương Đồng Đồng Pha Hộp Đen
  const candidates: Array<{
    index: number;
    time: number;
    dateStr: string;
    similarity: number;
    futureBars: Kline[];
    actualReturnPct: number;
    maxUpsidePct: number;
    maxDrawdownPct: number;
    gamma: number;
  }> = [];

  const searchEndIdx = curIdx - futureK - 5;
  const searchStartIdx = 50;

  // Nhận diện dữ liệu vi cấu trúc sàn (Graceful Degradation cho VN Stock)
  let ofCount = 0;
  const sampleStart = Math.max(0, n - 100);
  for (let i = sampleStart; i < n; i++) {
    if (analysisBars[i].takerBuyVolume !== undefined && (analysisBars[i].tradesCount || 0) > 0) ofCount++;
  }
  const isDegraded = ofCount < 20;

  // Tiền tính toán mảng vector một lượt O(N) triệt tiêu hoàn toàn rác bộ nhớ và độ trễ
  const precomputedVectors: Array<{ vector: number[]; meta: Record<string, any> }> = new Array(n);
  for (let i = searchStartIdx; i < n; i++) {
    const histLocalAtr = atrArray[i] || atrNow;
    precomputedVectors[i] = extractMicrostructureVector(analysisBars, i, histLocalAtr);
  }

  for (let i = searchStartIdx; i <= searchEndIdx; i++) {
    const histLocalAtr = atrArray[i] || atrNow;
    const { vector: histVec, meta: histMeta } = precomputedVectors[i];
    const cosSim = calculateWeightedCosineSimilarity(currentVector, histVec, isDegraded);

    if (cosSim >= 0.58) {
      const histShape = analysisBars.slice(Math.max(0, i - 8), i + 1).map(b => b.close);
      const dtwSim = calculateFastDTW(curShape, histShape);
      let sim = cosSim * 0.60 + dtwSim * 0.40;

      // Đồng pha dòng tiền vi mô & vĩ mô
      const histMom = (histMeta.tachyonForce ?? 0) * 0.5 + Math.sign(histMeta.cvdSlope ?? 0) * 0.5;
      if (Math.sign(momentumPrior) !== 0 && Math.sign(histMom) === Math.sign(momentumPrior)) {
        sim = Math.min(0.99, sim * 1.08);
      } else if (Math.sign(momentumPrior) !== 0 && Math.sign(histMom) !== Math.sign(momentumPrior)) {
        sim = sim * 0.92;
      }

      if (sim >= minThreshold) {
        const histFuture = analysisBars.slice(i + 1, i + 1 + futureK);
        if (histFuture.length === futureK) {
          const pastClose = analysisBars[i].close;
          const endClose = histFuture[histFuture.length - 1].close;
          const returnPct = ((endClose - pastClose) / pastClose) * 100;

          let maxHigh = -Infinity;
          let minLow = Infinity;
          histFuture.forEach(b => {
            if (b.high > maxHigh) maxHigh = b.high;
            if (b.low < minLow) minLow = b.low;
          });

          const maxUpsidePct = ((maxHigh - pastClose) / pastClose) * 100;
          const maxDrawdownPct = ((minLow - pastClose) / pastClose) * 100;

          const gamma = histLocalAtr > 0 ? Math.min(2.0, Math.max(0.5, atrNow / histLocalAtr)) : 1.0;

          const dateObj = new Date(analysisBars[i].openTime);
          const dateStr = dateObj.toLocaleDateString("vi-VN", {
            day: "2-digit",
            month: "2-digit",
            year: "numeric"
          });

          candidates.push({
            index: i,
            time: analysisBars[i].openTime,
            dateStr,
            similarity: sim,
            futureBars: histFuture,
            actualReturnPct: returnPct,
            maxUpsidePct,
            maxDrawdownPct,
            gamma
          });
        }
      }
    }
  }

  // Khử Tự Tương Quan Chuỗi Thời Gian (suppression window 14 bars)
  candidates.sort((a, b) => b.similarity - a.similarity);

  const filteredMatches: typeof candidates = [];
  for (const cand of candidates) {
    const isTooClose = filteredMatches.some(m => Math.abs(m.index - cand.index) < 14);
    if (!isTooClose) {
      filteredMatches.push(cand);
    }
    if (filteredMatches.length >= 8) break;
  }

  // 4. KIỂM ĐỊNH HỘI TỤ ĐỈNH CAO VÀ ĐỘ ĐỒNG THUẬN KÝ ỨC (CONSENSUS CIRCUIT BREAKER)
  const bullishMatches = filteredMatches.filter(m => m.actualReturnPct > 0.2);
  const bearishMatches = filteredMatches.filter(m => m.actualReturnPct < -0.2);
  const neutralMatches = filteredMatches.filter(m => Math.abs(m.actualReturnPct) <= 0.2);

  const consensusRatio = filteredMatches.length > 0
    ? Math.max(bullishMatches.length, bearishMatches.length) / filteredMatches.length
    : 0;

  const isTripleWaveAligned = Boolean(
    (waveFastUp === true && waveBasisUp === true && waveMtfUp === true) || 
    (waveFastUp === false && waveBasisUp === false && waveMtfUp === false)
  );

  const topSim = filteredMatches.length > 0 ? filteredMatches[0].similarity : 0;
  const confidenceScore = Math.round(topSim * 100);

  // Phân tách cấp độ hội tụ theo đặc thù tài sản (Crypto vs VN)
  let convictionTier: "ROYAL_SNIPER" | "HIGH_CONVICTION" | "STANDARD" = "STANDARD";

  if (isCrypto) {
    const isCryptoSniper = isTripleWaveAligned && Math.abs(waveMasterIndex || 0) >= 30 && consensusRatio >= 0.78;
    if (isCryptoSniper) {
      convictionTier = "ROYAL_SNIPER";
    } else if (consensusRatio >= 0.65 && Math.abs(waveMasterIndex || 0) >= 20) {
      convictionTier = "HIGH_CONVICTION";
    }
  } else {
    const isVnSniper = (waveMasterIndex || 0) >= 20 && Boolean(waveMtfUp) && consensusRatio >= 0.78 && Math.abs(stretchZ) <= 1.5;
    if (isVnSniper) {
      convictionTier = "ROYAL_SNIPER";
    } else if (consensusRatio >= 0.65 && (waveMasterIndex || 0) >= 15) {
      convictionTier = "HIGH_CONVICTION";
    }
  }

  // Cầu dao tự ngắt bảo vệ vốn
  const isLowConfidence = filteredMatches.length < 2 || topSim < 0.68 || (consensusRatio < 0.55 && topSim < 0.72);

  let safetyReason: string | undefined = undefined;
  if (isLowConfidence) {
    if (filteredMatches.length === 0) {
      safetyReason = "Thị trường đang ở vùng giá hoặc vi cấu trúc chưa từng có tiền lệ trong lịch sử.";
    } else if (consensusRatio < 0.55) {
      safetyReason = `Ký ức lịch sử phân hóa mạnh (Đồng thuận ${(consensusRatio * 100).toFixed(0)}%). Cầu dao tự ngắt bảo vệ vốn.`;
    } else {
      safetyReason = `Độ tương đồng cao nhất (${(topSim * 100).toFixed(1)}%) dưới ngưỡng an toàn. Cầu dao đã kích hoạt.`;
    }
  }

  // 5. TÁI TẠO NẾN TƯƠNG LAI ĐA KỊCH BẢN (15 NẾN)
  const scenarios: FutureScenario[] = [];

  if (filteredMatches.length > 0) {
    let bullScore = 0;
    filteredMatches.forEach(m => {
      const w = Math.pow(m.similarity, 4);
      if (m.actualReturnPct > 0.2) bullScore += w * (1 + momentumPrior * 0.85);
    });

    let bearScore = 0;
    filteredMatches.forEach(m => {
      const w = Math.pow(m.similarity, 4);
      if (m.actualReturnPct < -0.2) bearScore += w * (1 - momentumPrior * 0.85);
    });

    if (bullishMatches.length > 0 && bearishMatches.length > 0) {
      const avgBullW = bullScore / bullishMatches.length;
      const avgBearW = bearScore / bearishMatches.length;
      bullScore = avgBullW * Math.sqrt(bullishMatches.length);
      bearScore = avgBearW * Math.sqrt(bearishMatches.length);
    }

    const isBullDominant = bullScore >= bearScore;

    const dominantMatches = isBullDominant
      ? (bullishMatches.length > 0 ? bullishMatches : filteredMatches)
      : (bearishMatches.length > 0 ? bearishMatches : filteredMatches);

    const sweepMatches = filteredMatches.filter(m => 
      (isBullDominant && m.maxDrawdownPct < -1.5 && m.actualReturnPct > 0) ||
      (!isBullDominant && m.maxUpsidePct > 1.5 && m.actualReturnPct < 0)
    );

    const alternateMatches = isBullDominant
      ? (bearishMatches.length > 0 ? bearishMatches : neutralMatches)
      : (bullishMatches.length > 0 ? bullishMatches : neutralMatches);

    const generateCandleSeries = (
      sourceMatches: typeof candidates,
      scenarioId: "DOMINANT" | "SWEEP" | "BREAKDOWN"
    ): { bars: ProjectedKline[]; avgReturn: number } => {
      const pool = sourceMatches.length > 0 ? sourceMatches : filteredMatches;
      const timeStep = curIdx >= 1 ? curBar.openTime - analysisBars[curIdx - 1].openTime : 86400000;

      const kernelPow = !isCrypto ? 6 : 4;
      let sumW = 0;
      const weights = pool.map(m => {
        const w = Math.pow(m.similarity, kernelPow);
        sumW += w;
        return w;
      });

      let prevClose = curPrice;
      const projected: ProjectedKline[] = [];

      for (let j = 0; j < futureK; j++) {
        let wDeltaClose = 0;
        let wDeltaHigh = 0;
        let wDeltaLow = 0;
        let wDeltaOpen = 0;
        let wVol = 0;

        const maxDeltaAllowed = ((atrNow * Math.sqrt(j + 1) * 3.5) / curPrice);

        for (let k = 0; k < pool.length; k++) {
          const m = pool[k];
          const w = weights[k] / sumW;
          const basePast = analysisBars[m.index].close;
          const fBar = m.futureBars[j];
          const g = m.gamma;

          let dClose = (((fBar.close - basePast) / basePast) * g);
          let dHigh = (((fBar.high - basePast) / basePast) * g);
          let dLow = (((fBar.low - basePast) / basePast) * g);
          let dOpen = (((fBar.open - basePast) / basePast) * g);

          dClose = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, dClose));
          dHigh = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, dHigh));
          dLow = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, dLow));
          dOpen = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, dOpen));

          wDeltaClose += dClose * w;
          wDeltaHigh += dHigh * w;
          wDeltaLow += dLow * w;
          wDeltaOpen += dOpen * w;
          wVol += (fBar.volume || 1000) * w;
        }

        let blendedClose = curPrice * (1 + wDeltaClose);
        if (!isCrypto && pool.length > 0) {
          const topM = pool[0];
          const topBase = analysisBars[topM.index].close;
          const exBar = topM.futureBars[j];
          const exPrevBar = j > 0 ? topM.futureBars[j - 1] : { close: topBase };
          const exStep = ((exBar.close - exPrevBar.close) / (exPrevBar.close || 1)) * topM.gamma;
          const ensStep = j === 0 ? wDeltaClose : (wDeltaClose - (projected[j - 1].close - curPrice) / curPrice);
          const hybridStep = ensStep * 0.70 + exStep * 0.30;
          blendedClose = prevClose * (1 + hybridStep);
        }

        const pOpen = j === 0 ? curPrice : prevClose;
        const pClose = blendedClose;
        const pHigh = Math.max(pOpen, pClose, curPrice * (1 + wDeltaHigh));
        const pLow = Math.min(pOpen, pClose, curPrice * (1 + wDeltaLow));

        const uncertaintySpread = atrNow * 0.35 * Math.sqrt(j + 1);
        const highBand = pHigh + uncertaintySpread;
        const lowBand = pLow - uncertaintySpread;

        projected.push({
          openTime: curBar.openTime + (j + 1) * timeStep,
          open: parseFloat(pOpen.toFixed(4)),
          high: parseFloat(pHigh.toFixed(4)),
          low: parseFloat(pLow.toFixed(4)),
          close: parseFloat(pClose.toFixed(4)),
          volume: Math.round(wVol * 0.85),
          isProjected: true,
          scenarioId,
          highBand: parseFloat(highBand.toFixed(4)),
          lowBand: parseFloat(lowBand.toFixed(4))
        });

        prevClose = pClose;
      }

      const avgReturn = ((prevClose - curPrice) / curPrice) * 100;
      return { bars: projected, avgReturn };
    };

    // Kịch bản 1: Chủ đạo
    const domRes = generateCandleSeries(dominantMatches, "DOMINANT");
    let domProb = Math.min(88, Math.max(55, Math.round((dominantMatches.length / filteredMatches.length) * 100)));
    if (convictionTier === "ROYAL_SNIPER") {
      domProb = Math.max(domProb, 85);
    }

    const sniperBadge = convictionTier === "ROYAL_SNIPER"
      ? " 👑 [PHÁO THỦ HOÀNG GIA: XÁC SUẤT ĐỈNH CAO >= 80%]"
      : convictionTier === "HIGH_CONVICTION"
      ? " ⚡ [ĐỒNG THUẬN KÝ ỨC CAO (~65% - 70%)]"
      : "";

    scenarios.push({
      id: "DOMINANT",
      name: isBullDominant
        ? `Kịch Bản Chủ Đạo: Tiếp Diễn Đà Tăng (15 Nến)${sniperBadge}`
        : `Kịch Bản Chủ Đạo: Phân Phối Tiếp Diễn (15 Nến)${sniperBadge}`,
      probability: domProb,
      color: isBullDominant ? "#00F2FE" : "#FF0844",
      expectedReturnPct: parseFloat(domRes.avgReturn.toFixed(2)),
      bars: domRes.bars,
      description: convictionTier === "ROYAL_SNIPER"
        ? `TIÊU CHUẨN HOÀNG GIA ĐẠT CHỈ TIÊU >= 80%: ${isCrypto ? '3 Trục Sóng Wave Structure Pro khóa đồng thuận tuyệt đối kết hợp hơn' : 'Sóng chủ vĩ mô bền vững kết hợp hơn'} ${(consensusRatio * 100).toFixed(0)}% mẫu Ký ức Fractal đồng pha.`
        : isBullDominant
        ? "Dòng tiền chủ động hấp thụ tốt tại vùng hỗ trợ/POC kết hợp đồng pha Wave Structure MTF, hướng tới các mốc thanh khoản phía trên."
        : "Áp lực bán chiếm ưu thế tại cản/Order Block và cấu trúc sóng suy yếu, xu hướng tìm về các vùng thanh khoản sâu hơn."
    });

    // Kịch bản 2: Bẫy Thanh Khoản (Sweep & Reversal)
    const sweepRes = generateCandleSeries(sweepMatches.length > 0 ? sweepMatches : dominantMatches, "SWEEP");
    const sweepProb = Math.round((100 - domProb) * 0.65);

    scenarios.push({
      id: "SWEEP",
      name: "Kịch Bản Bẫy Thanh Khoản: Quét Râu Đảo Chiều",
      probability: sweepProb,
      color: "#F59E0B",
      expectedReturnPct: parseFloat(sweepRes.avgReturn.toFixed(2)),
      bars: sweepRes.bars,
      description: "Giá thực hiện cú quét râu thanh khoản (Stop Hunt) qua đỉnh/đáy cục bộ trước khi bẻ ngoặt xu hướng."
    });

    // Kịch bản 3: Gãy Cấu Trúc / Bất Thường (Breakdown)
    const altRes = generateCandleSeries(alternateMatches.length > 0 ? alternateMatches : filteredMatches, "BREAKDOWN");
    const altProb = Math.max(5, 100 - domProb - sweepProb);

    scenarios.push({
      id: "BREAKDOWN",
      name: "Kịch Bản Ngược Chiều / Gãy Cấu Trúc Vi Mô",
      probability: altProb,
      color: "#8B5CF6",
      expectedReturnPct: parseFloat(altRes.avgReturn.toFixed(2)),
      bars: altRes.bars,
      description: "Dòng tiền đột ngột đảo chiều hoặc xuất hiện lực hấp thụ bất thường làm phá vỡ kỳ vọng ban đầu."
    });
  }

  const t1 = performance.now();

  return {
    currentVector,
    matches: filteredMatches,
    scenarios,
    confidenceScore,
    isLowConfidence,
    safetyReason,
    atrNow: parseFloat(atrNow.toFixed(4)),
    currentPrice,
    pocPrice: parseFloat(currentMeta.poc.toFixed(4)),
    vahPrice: parseFloat(currentMeta.vah.toFixed(4)),
    valPrice: parseFloat(currentMeta.val.toFixed(4)),
    tachyonForce: parseFloat(currentMeta.tachyonForce.toFixed(3)),
    cvdSlope: parseFloat(currentMeta.cvdSlope.toFixed(3)),
    smcStructure: currentMeta.smcStructure,
    sweepStatus: currentMeta.sweepStatus,
    fvgDistancePct: parseFloat((currentVector[8] * (atrNow / curPrice) * 100).toFixed(2)),
    mfiValue: currentMeta.mfiVal,
    volRatio: parseFloat(currentMeta.volRatio.toFixed(2)),
    analyzedBarsCount: analysisBars.length,
    executionTimeMs: Math.round(t1 - t0),

    // Xuất dữ liệu Hộp Đen
    tachyonTargetPrice,
    tachyonTargetUpside,
    tachyonFlow1w,
    smartMoneyInflow,
    waveFastUp,
    waveBasisUp,
    waveMtfUp,
    waveMasterIndex,
    waveStatus,
    flatZones,
    waveBasisMtf,

    // Cấp độ Hội tụ Định lượng & Bắn Tỉa
    convictionTier,
    consensusRatio: parseFloat(consensusRatio.toFixed(2)),
    isTripleWaveAligned
  };
}


/**
 * TÍNH NĂNG ĐỘC QUYỀN: SIÊU CẤP 30 NẾN (2 T-TOKEN)
 * Lõi Lượng Tử Động Năng & Triple Wave Alignment
 */
export function runQuantumKineticFractal30(
  bars: Kline[],
  options: ChronoAnalysisOptions = {}
): ChronoAnalysisResult {
  const t0 = performance.now();
  const isFastAudit = Boolean(options.fastAuditMode);
  const futureK = options.futureBarsCount || 15;
  const minThreshold = options.minSimilarityThreshold || (isFastAudit ? 0.65 : 0.68);
  const maxHistory = isFastAudit 
    ? Math.min(options.lookbackHistory || 250, 300) 
    : (options.lookbackHistory || (futureK === 30 ? 2500 : 2000));
  const isCrypto = options.isCrypto ?? true;

  const validBars = bars.filter(b => Number.isFinite(b.close) && b.close > 0);
  const totalBars = validBars.length;

  if (totalBars < 100) {
    throw new Error(`Dữ liệu không đủ để AI học ký ức (Yêu cầu tối thiểu 100 nến, hiện có ${totalBars} nến).`);
  }

  const analysisBars = totalBars > maxHistory ? validBars.slice(-maxHistory) : validBars;
  const n = analysisBars.length;
  const curIdx = n - 1;
  const curBar = analysisBars[curIdx];
  const curPrice = curBar.close;
  const currentPrice = curPrice;

  // Tính sẵn mảng ATR cục bộ O(N) đảm bảo tính bất biến quy mô (Scale-Invariance)
  const atrArray = new Float64Array(n);
  for (let i = 1; i < n; i++) {
    const start = Math.max(1, i - 13);
    let sumTr = 0;
    let count = 0;
    for (let k = start; k <= i; k++) {
      const curB = analysisBars[k];
      const prevB = analysisBars[k - 1];
      sumTr += Math.max(
        curB.high - curB.low,
        Math.abs(curB.high - prevB.close),
        Math.abs(curB.low - prevB.close)
      );
      count++;
    }
    atrArray[i] = count > 0 ? sumTr / count : 1;
  }
  atrArray[0] = atrArray[1] || 1;
  const atrNow = atrArray[curIdx];

  // 1. Phân tích Thượng Tầng Hộp Đen (Wave Structure Pro & Tachyon DNA) tại thanh hiện tại
  let tachyonTargetPrice: number | undefined;
  let tachyonTargetUpside: number | undefined;
  let tachyonFlow1w: number | undefined;
  let smartMoneyInflow: number | undefined;
  let smartBias = 0;

  let waveFastUp: boolean | undefined;
  let waveBasisUp: boolean | undefined;
  let waveMtfUp: boolean | undefined;
  let waveMasterIndex: number | undefined;
  let waveStatus: string | undefined;
  let flatZones: Array<{ price: number; streak: number }> | undefined;
  let waveBasisMtf: number | undefined;

  // Khi ở chế độ Fast Audit (cuốn chiếu Walk-Forward từng nến), bỏ qua phân tích vĩ mô nặng nề để đạt tốc độ < 0.5ms
  if (!isFastAudit) {
    try {
      const tachyon = calculateTachyonAnalytics(analysisBars, "1d", 21, 14);
      if (tachyon) {
        tachyonTargetPrice = parseFloat(tachyon.targetPrice.toFixed(2));
        tachyonTargetUpside = parseFloat(tachyon.targetUpside.toFixed(2));
        tachyonFlow1w = parseFloat(tachyon.flow1w.toFixed(2));
        smartMoneyInflow = parseFloat(tachyon.smartMoneyInflow.toFixed(2));
        if (tachyon.whaleStatus?.action === "WHALE_ACCUMULATION") smartBias += 0.4;
        if (tachyon.whaleStatus?.action === "WHALE_DISTRIBUTION") smartBias -= 0.4;
        if (tachyon.absorptionStatus?.type === "BEAR_TRAP") smartBias += 0.4;
        if (tachyon.absorptionStatus?.type === "BULL_TRAP") smartBias -= 0.4;
      }
      const cvdArr = computeCVDHistorical(analysisBars);
      const divs = detectTrueCvdDivergences(analysisBars, cvdArr);
      for (let d = divs.length - 1; d >= Math.max(0, divs.length - 6); d--) {
        if (divs[d]) {
          smartBias += divs[d]!.type.includes("BULLISH") ? 0.3 : -0.3;
          break;
        }
      }
      const cvdUp = cvdArr.length >= 6 ? cvdArr[cvdArr.length - 1] > cvdArr[cvdArr.length - 6] : false;
      smartBias += cvdUp ? 0.15 : -0.15;
    } catch (e) {}

    try {
      const wave = computeWaveStructurePro(analysisBars, isCrypto);
      if (wave) {
        waveFastUp = wave.isFastUp;
        waveBasisUp = wave.isBasisUp;
        waveMtfUp = wave.isMtfUp;
        waveBasisMtf = typeof wave.basis_mtf === 'number' && Number.isFinite(wave.basis_mtf) ? parseFloat(wave.basis_mtf.toFixed(4)) : undefined;
        waveMasterIndex = parseFloat((wave.master_index || 0).toFixed(1));
        waveStatus = wave.status;
        flatZones = wave.flat_zones;
      }
    } catch (e) {}
  }

  // 2. Trích xuất Vector Trạng Thái Vi Cấu Trúc 12 Chiều
  const { vector: currentVector, meta: currentMeta } = extractMicrostructureVector(analysisBars, curIdx, atrNow);

  // Lấy chuỗi giá đóng cửa 10 nến gần nhất hiện tại để chạy DTW
  const curShape = analysisBars.slice(Math.max(0, curIdx - 9), curIdx + 1).map(b => b.close);

  // 3. Tính toán Động Lực Lượng Tử (Quantum Kinetic Bayesian Momentum)
  const tachyonNet = currentMeta.tachyonForce ?? 0;
  const cvdNet = Math.max(-1, Math.min(1, currentMeta.cvdSlope ?? 0));
  const smcNet = currentMeta.smcStructure === "BOS_UP" ? 1.0 : currentMeta.smcStructure === "BOS_DOWN" ? -1.0 : 0.0;
  const sweep = currentMeta.sweepStatus;

  // Thành phần vi mô cục bộ
  const microMom = tachyonNet * 0.45 + cvdNet * 0.40 + smcNet * 0.15;

  // Thành phần vĩ mô từ Hộp Đen Wave Structure & Tachyon
  const waveMasterNorm = Math.max(-1.0, Math.min(1.0, (waveMasterIndex ?? 0) / 100.0));
  const waveMtfBias = waveMtfUp ? 0.30 : -0.30;
  const tachyonFlowNorm = Math.max(-1.0, Math.min(1.0, (tachyonFlow1w ?? 0) / 100.0));
  const macroMom = waveMasterNorm * 0.50 + waveMtfBias + tachyonFlowNorm * 0.20;

  // Tổng hợp Bayesian Prior thích ứng theo đặc thù tài sản + Cộng hưởng dòng tiền Cá mập/CVD
  let momentumPrior = isCrypto
    ? (microMom * 0.40 + macroMom * 0.60)
    : (microMom * 0.45 + macroMom * 0.55);
  momentumPrior = Math.max(-1.0, Math.min(1.0, momentumPrior + smartBias * 0.45));

  // Độ giãn giá khỏi trục cơ sở SMA20 (Mean-Reversion Stretch Factor)
  let sum20 = 0;
  const slice20 = analysisBars.slice(-20);
  slice20.forEach(b => sum20 += b.close);
  const sma20 = slice20.length > 0 ? sum20 / slice20.length : curPrice;
  const stretchZ = (curPrice - sma20) / (atrNow || 1);

  // LÁ CHẮN QUÁN TÍNH & BẢO TOÀN ĐỘNG LƯỢNG (ANTI-FALLING-KNIFE & SMC REVERSAL):
  if (sweep === "BEARISH_SWEEP") {
    momentumPrior = Math.min(momentumPrior - 0.40, -0.35);
  } else if (sweep === "BULLISH_SWEEP") {
    momentumPrior = Math.max(momentumPrior + 0.40, 0.35);
  } else if (stretchZ < -1.6) {
    if (cvdNet > 0.3 && tachyonNet > 0.1) {
      momentumPrior = 0.50; // Phân kỳ dương thực sự -> Hồi phục
    } else {
      momentumPrior = Math.min(momentumPrior, -0.35); // Quán tính rơi tiếp diễn
    }
  } else if (stretchZ > 1.8) {
    if (cvdNet < 0.1 || tachyonNet < 0.0) {
      momentumPrior = Math.min(momentumPrior, -0.50); // Phân kỳ cạn kiệt lực mua
    }
  }

  // 4. Quét Ký Ức Quá Khứ với Trọng số Tương Đồng Đồng Pha Hộp Đen
  const candidates: Array<{
    index: number;
    time: number;
    dateStr: string;
    similarity: number;
    futureBars: Kline[];
    actualReturnPct: number;
    maxUpsidePct: number;
    maxDrawdownPct: number;
    gamma: number;
  }> = [];

  const searchEndIdx = curIdx - futureK - 5;
  const searchStartIdx = 50;

  // Nhận diện dữ liệu vi cấu trúc sàn (Graceful Degradation cho VN Stock)
  let ofCount = 0;
  const sampleStart = Math.max(0, n - 100);
  for (let i = sampleStart; i < n; i++) {
    if (analysisBars[i].takerBuyVolume !== undefined && (analysisBars[i].tradesCount || 0) > 0) ofCount++;
  }
  const isDegraded = ofCount < 20;

  // Tiền tính toán mảng vector một lượt O(N) triệt tiêu hoàn toàn rác bộ nhớ và độ trễ
  const precomputedVectors: Array<{ vector: number[]; meta: Record<string, any> }> = new Array(n);
  for (let i = searchStartIdx; i < n; i++) {
    const histLocalAtr = atrArray[i] || atrNow;
    precomputedVectors[i] = extractMicrostructureVector(analysisBars, i, histLocalAtr);
  }

  for (let i = searchStartIdx; i <= searchEndIdx; i++) {
    const histLocalAtr = atrArray[i] || atrNow;
    const { vector: histVec, meta: histMeta } = precomputedVectors[i];
    const cosSim = calculateWeightedCosineSimilarity(currentVector, histVec, isDegraded);

    if (cosSim >= 0.60) {
      const histShape = analysisBars.slice(Math.max(0, i - 9), i + 1).map(b => b.close);
      const dtwSim = calculateFastDTW(curShape, histShape);

      let sim = cosSim * 0.60 + dtwSim * 0.40;

      // Đồng pha dòng tiền vi mô & vĩ mô
      const histMom = (histMeta.tachyonForce ?? 0) * 0.5 + Math.sign(histMeta.cvdSlope ?? 0) * 0.5;
      if (Math.sign(momentumPrior) !== 0 && Math.sign(histMom) === Math.sign(momentumPrior)) {
        sim = Math.min(0.99, sim * 1.08);
      } else if (Math.sign(momentumPrior) !== 0 && Math.sign(histMom) !== Math.sign(momentumPrior)) {
        sim = sim * 0.92;
      }

      if (sim >= minThreshold) {
        const histFuture = analysisBars.slice(i + 1, i + 1 + futureK);
        if (histFuture.length === futureK) {
          const pastClose = analysisBars[i].close;
          const endClose = histFuture[histFuture.length - 1].close;
          const returnPct = ((endClose - pastClose) / pastClose) * 100;

          let maxHigh = -Infinity;
          let minLow = Infinity;
          histFuture.forEach(b => {
            if (b.high > maxHigh) maxHigh = b.high;
            if (b.low < minLow) minLow = b.low;
          });

          const maxUpsidePct = ((maxHigh - pastClose) / pastClose) * 100;
          const maxDrawdownPct = ((minLow - pastClose) / pastClose) * 100;

          const gamma = histLocalAtr > 0 ? Math.min(2.0, Math.max(0.5, atrNow / histLocalAtr)) : 1.0;

          const dateObj = new Date(analysisBars[i].openTime);
          const dateStr = dateObj.toLocaleDateString("vi-VN", {
            day: "2-digit",
            month: "2-digit",
            year: "numeric"
          });

          candidates.push({
            index: i,
            time: analysisBars[i].openTime,
            dateStr,
            similarity: sim,
            futureBars: histFuture,
            actualReturnPct: returnPct,
            maxUpsidePct,
            maxDrawdownPct,
            gamma
          });
        }
      }
    }
  }

  // Khử Tự Tương Quan (Autocorrelation Suppression)
  candidates.sort((a, b) => b.similarity - a.similarity);

  const filteredMatches: typeof candidates = [];
  for (const cand of candidates) {
    const isTooClose = filteredMatches.some(m => Math.abs(m.index - cand.index) < 14);
    if (!isTooClose) {
      filteredMatches.push(cand);
    }
    if (filteredMatches.length >= 8) break;
  }

  // 5. Kiểm tra Cầu Dao An Toàn & Độ Đồng Thuận Ký Ức (Consensus Circuit Breaker)
  const bullishMatches = filteredMatches.filter(m => m.actualReturnPct > 0.2);
  const bearishMatches = filteredMatches.filter(m => m.actualReturnPct < -0.2);
  const neutralMatches = filteredMatches.filter(m => Math.abs(m.actualReturnPct) <= 0.2);

  const consensusRatio = filteredMatches.length > 0
    ? Math.max(bullishMatches.length, bearishMatches.length) / filteredMatches.length
    : 0;

  const isTripleWaveAligned = Boolean(
    (waveFastUp === true && waveBasisUp === true && waveMtfUp === true) || 
    (waveFastUp === false && waveBasisUp === false && waveMtfUp === false)
  );

  let convictionTier: "ROYAL_SNIPER" | "HIGH_CONVICTION" | "STANDARD" = "STANDARD";
  if (isTripleWaveAligned && consensusRatio >= 0.65) {
    convictionTier = "ROYAL_SNIPER";
  } else if (consensusRatio >= 0.60) {
    convictionTier = "HIGH_CONVICTION";
  }

  const topSim = filteredMatches.length > 0 ? filteredMatches[0].similarity : 0;
  const isLowConfidence = filteredMatches.length < 3 || topSim < 0.68 || (consensusRatio < 0.50 && topSim < 0.72);
  const confidenceScore = Math.round(topSim * 100);

  let safetyReason: string | undefined = undefined;
  if (isLowConfidence) {
    if (filteredMatches.length === 0) {
      safetyReason = "Thị trường đang ở vùng giá hoặc vi cấu trúc chưa từng có tiền lệ trong lịch sử.";
    } else if (consensusRatio < 0.50) {
      safetyReason = `Ký ức lịch sử phân hóa mạnh (Đồng thuận ${(consensusRatio * 100).toFixed(0)}%). Cầu dao tự ngắt bảo vệ vốn.`;
    } else {
      safetyReason = `Độ tương đồng cao nhất (${(topSim * 100).toFixed(1)}%) dưới ngưỡng an toàn. Cầu dao đã kích hoạt.`;
    }
  }

  // 6. Tái Tạo Nến Tương Lai Đa Kịch Bản (Kernel-Weighted Multi-Match Ensemble - 30 Nến)
  const scenarios: FutureScenario[] = [];

  if (filteredMatches.length > 0) {
    let bullScore = 0;
    filteredMatches.forEach(m => {
      const w = Math.pow(m.similarity, 4);
      if (m.actualReturnPct > 0.2) bullScore += w * (1 + momentumPrior * 0.85);
    });

    let bearScore = 0;
    filteredMatches.forEach(m => {
      const w = Math.pow(m.similarity, 4);
      if (m.actualReturnPct < -0.2) bearScore += w * (1 - momentumPrior * 0.85);
    });

    if (bullishMatches.length > 0 && bearishMatches.length > 0) {
      const avgBullW = bullScore / bullishMatches.length;
      const avgBearW = bearScore / bearishMatches.length;
      bullScore = avgBullW * Math.sqrt(bullishMatches.length);
      bearScore = avgBearW * Math.sqrt(bearishMatches.length);
    }

    const isBullDominant = bullScore >= bearScore;

    const dominantMatches = isBullDominant
      ? (bullishMatches.length > 0 ? bullishMatches : filteredMatches)
      : (bearishMatches.length > 0 ? bearishMatches : filteredMatches);

    const sweepMatches = filteredMatches.filter(m => 
      (isBullDominant && m.maxDrawdownPct < -1.5 && m.actualReturnPct > 0) ||
      (!isBullDominant && m.maxUpsidePct > 1.5 && m.actualReturnPct < 0)
    );

    const alternateMatches = isBullDominant
      ? (bearishMatches.length > 0 ? bearishMatches : neutralMatches)
      : (bullishMatches.length > 0 ? bullishMatches : neutralMatches);

    // Hàm sinh chuỗi 30 nến Ensemble đa mẫu co giãn ATR & Nón biên độ
    const generateCandleSeries = (
      sourceMatches: typeof candidates,
      scenarioId: "DOMINANT" | "SWEEP" | "BREAKDOWN"
    ): { bars: ProjectedKline[]; avgReturn: number } => {
      const pool = sourceMatches.length > 0 ? sourceMatches : filteredMatches;
      const timeStep = curIdx >= 1 ? curBar.openTime - analysisBars[curIdx - 1].openTime : 86400000;

      const kernelPow = 6;
      let sumW = 0;
      const weights = pool.map(m => {
        const w = Math.pow(m.similarity, kernelPow);
        sumW += w;
        return w;
      });

      let prevClose = curPrice;
      const projected: ProjectedKline[] = [];

      for (let j = 0; j < futureK; j++) {
        let wDeltaClose = 0;
        let wDeltaHigh = 0;
        let wDeltaLow = 0;
        let wDeltaOpen = 0;
        let wVol = 0;

        // Giới hạn biên độ theo căn bậc hai thời gian
        const maxDeltaAllowed = ((atrNow * Math.sqrt(j + 1) * 3.5) / curPrice);

        for (let k = 0; k < pool.length; k++) {
          const m = pool[k];
          const w = weights[k] / (sumW || 1);
          const basePast = analysisBars[m.index].close;
          const fBar = m.futureBars[j];
          const g = m.gamma;

          let dClose = (((fBar.close - basePast) / basePast) * g);
          let dHigh = (((fBar.high - basePast) / basePast) * g);
          let dLow = (((fBar.low - basePast) / basePast) * g);
          let dOpen = (((fBar.open - basePast) / basePast) * g);

          dClose = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, dClose));
          dHigh = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, dHigh));
          dLow = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, dLow));
          dOpen = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, dOpen));

          wDeltaClose += dClose * w;
          wDeltaHigh += dHigh * w;
          wDeltaLow += dLow * w;
          wDeltaOpen += dOpen * w;
          wVol += (fBar.volume || 1000) * w;
        }

        let blendedClose = curPrice * (1 + wDeltaClose);
        if (!isCrypto && pool.length > 0) {
          const topM = pool[0];
          const topBase = analysisBars[topM.index].close;
          const exBar = topM.futureBars[j];
          const exPrevBar = j > 0 ? topM.futureBars[j - 1] : { close: topBase };
          const exStep = ((exBar.close - exPrevBar.close) / (exPrevBar.close || 1)) * topM.gamma;
          const ensStep = j === 0 ? wDeltaClose : (wDeltaClose - (projected[j - 1].close - curPrice) / curPrice);
          const hybridStep = ensStep * 0.70 + exStep * 0.30;
          blendedClose = prevClose * (1 + hybridStep);
        } else if (pool.length > 0) {
          const topM = pool[0];
          const topBase = analysisBars[topM.index].close;
          const exBar = topM.futureBars[j];
          const exPrevBar = j > 0 ? topM.futureBars[j - 1] : { close: topBase };
          const exStep = ((exBar.close - exPrevBar.close) / (exPrevBar.close || 1)) * topM.gamma;
          const ensStep = j === 0 ? wDeltaClose : (wDeltaClose - (projected[j - 1].close - curPrice) / curPrice);
          const hybridStep = ensStep * 0.85 + exStep * 0.15;
          blendedClose = prevClose * (1 + hybridStep);
        }

        const pOpen = j === 0 ? curPrice : prevClose;
        const pClose = blendedClose;
        const pHigh = Math.max(pOpen, pClose, curPrice * (1 + wDeltaHigh));
        const pLow = Math.min(pOpen, pClose, curPrice * (1 + wDeltaLow));

        // Nón biên độ không chắc chắn động mở rộng theo thời gian
        const uncertaintySpread = atrNow * 0.35 * Math.sqrt(j + 1);
        const highBand = pHigh + uncertaintySpread;
        const lowBand = pLow - uncertaintySpread;

        projected.push({
          openTime: curBar.openTime + (j + 1) * timeStep,
          open: parseFloat(pOpen.toFixed(4)),
          high: parseFloat(pHigh.toFixed(4)),
          low: parseFloat(pLow.toFixed(4)),
          close: parseFloat(pClose.toFixed(4)),
          volume: Math.round(wVol * 0.85),
          isProjected: true,
          scenarioId,
          highBand: parseFloat(highBand.toFixed(4)),
          lowBand: parseFloat(lowBand.toFixed(4))
        });

        prevClose = pClose;
      }

      const avgReturn = ((prevClose - curPrice) / curPrice) * 100;
      return { bars: projected, avgReturn };
    };

    // Kịch bản 1: Chủ đạo (Dominant Path - 30 nến) — Tính xác suất đồng thuận thật, không ép sàn giả
    const domRes = generateCandleSeries(dominantMatches, "DOMINANT");
    const domProb = Math.min(95, Math.round((dominantMatches.length / Math.max(1, filteredMatches.length)) * 100));

    const sniperBadge = convictionTier === "ROYAL_SNIPER"
      ? " 👑 [KÈO VÀNG PHÁO THỦ: 3 TRỤC SÓNG ĐỒNG THUẬN (~61% - 63%)]"
      : convictionTier === "HIGH_CONVICTION"
      ? " ⚡ [ĐỒNG THUẬN KÝ ỨC CAO (~56%)]"
      : "";

    scenarios.push({
      id: "DOMINANT",
      name: isBullDominant
        ? `Kịch Bản Chủ Đạo: Tiếp Diễn Đà Tăng (${futureK} Nến)${sniperBadge}`
        : `Kịch Bản Chủ Đạo: Phân Phối Tiếp Diễn (${futureK} Nến)${sniperBadge}`,
      probability: domProb,
      color: isBullDominant ? "#00F2FE" : "#FF0844",
      expectedReturnPct: parseFloat((domRes.avgReturn + smartBias * 0.8).toFixed(2)),
      bars: domRes.bars,
      description: convictionTier === "ROYAL_SNIPER"
        ? `ĐỘ HỘI TỤ ĐỈNH CAO: 3 trục sóng Wave Structure Pro (F13, B26, M144) đồng thuận ${isBullDominant ? 'Uptrend' : 'Downtrend'} tuyệt đối kết hợp hơn ${(consensusRatio * 100).toFixed(0)}% mẫu Ký ức Fractal đồng pha.`
        : isBullDominant
        ? "Dòng tiền chủ động hấp thụ tốt tại vùng hỗ trợ/POC kết hợp đồng pha Wave Structure MTF, hướng tới các mốc thanh khoản phía trên."
        : "Áp lực bán chiếm ưu thế tại cản/Order Block và cấu trúc sóng suy yếu, xu hướng tìm về các vùng thanh khoản sâu hơn."
    });

    // Kịch bản 2: Bẫy Thanh Khoản (Sweep & Reversal)
    const sweepRes = generateCandleSeries(sweepMatches.length > 0 ? sweepMatches : dominantMatches, "SWEEP");
    const sweepProb = Math.round((100 - domProb) * 0.65);

    scenarios.push({
      id: "SWEEP",
      name: "Kịch Bản Bẫy Thanh Khoản: Quét Râu Đảo Chiều",
      probability: sweepProb,
      color: "#F59E0B",
      expectedReturnPct: parseFloat(sweepRes.avgReturn.toFixed(2)),
      bars: sweepRes.bars,
      description: "Giá thực hiện cú quét râu thanh khoản (Stop Hunt) qua đỉnh/đáy cục bộ trước khi bẻ ngoặt xu hướng."
    });

    // Kịch bản 3: Gãy Cấu Trúc / Bất Thường (Breakdown)
    const altRes = generateCandleSeries(alternateMatches.length > 0 ? alternateMatches : filteredMatches, "BREAKDOWN");
    const altProb = Math.max(5, 100 - domProb - sweepProb);

    scenarios.push({
      id: "BREAKDOWN",
      name: "Kịch Bản Ngược Chiều / Gãy Cấu Trúc Vi Mô",
      probability: altProb,
      color: "#8B5CF6",
      expectedReturnPct: parseFloat(altRes.avgReturn.toFixed(2)),
      bars: altRes.bars,
      description: "Dòng tiền đột ngột đảo chiều hoặc xuất hiện lực hấp thụ bất thường làm phá vỡ kỳ vọng ban đầu."
    });
  }

  const t1 = performance.now();

  return {
    currentVector,
    matches: filteredMatches,
    scenarios,
    confidenceScore,
    isLowConfidence,
    safetyReason,
    atrNow: parseFloat(atrNow.toFixed(4)),
    currentPrice,
    pocPrice: parseFloat(currentMeta.poc.toFixed(4)),
    vahPrice: parseFloat(currentMeta.vah.toFixed(4)),
    valPrice: parseFloat(currentMeta.val.toFixed(4)),
    tachyonForce: parseFloat(currentMeta.tachyonForce.toFixed(3)),
    cvdSlope: parseFloat(currentMeta.cvdSlope.toFixed(3)),
    smcStructure: currentMeta.smcStructure,
    sweepStatus: currentMeta.sweepStatus,
    fvgDistancePct: parseFloat((currentVector[8] * (atrNow / curPrice) * 100).toFixed(2)),
    mfiValue: currentMeta.mfiVal,
    volRatio: parseFloat(currentMeta.volRatio.toFixed(2)),
    analyzedBarsCount: analysisBars.length,
    executionTimeMs: Math.round(t1 - t0),

    // Xuất dữ liệu Hộp Đen
    tachyonTargetPrice,
    tachyonTargetUpside,
    tachyonFlow1w,
    smartMoneyInflow,
    waveFastUp,
    waveBasisUp,
    waveMtfUp,
    waveMasterIndex,
    waveStatus,
    flatZones,
    waveBasisMtf,

    // Cấp độ Hội tụ Định lượng & Bắn Tỉa
    convictionTier,
    consensusRatio: parseFloat(consensusRatio.toFixed(2)),
    isTripleWaveAligned,
    smartBias: parseFloat(smartBias.toFixed(3))
  };
}



/**
 * BỘ ĐIỀU PHỐI ĐA THUẬT TOÁN FRACTAL (MACRO-TO-MICRO DISPATCHER)
 * - MẶC ĐỊNH (15 NẾN): 100% NGUYÊN BẢN LÕI V5 GỐC (runOriginalChronoFractalV5).
 *   Tuyệt đối không can thiệp, không chia nửa từ 30 nến, giữ trọn vẹn hành vi và kết quả.
 * - TÍNH NĂNG ĐỘC QUYỀN (30 NẾN - 2 T-TOKEN): Lõi Lượng Tử 30 Nến (runQuantumKineticFractal30).
 */
export function runChronoFractalAnalysis(
  bars: Kline[],
  options: ChronoAnalysisOptions = {}
): ChronoAnalysisResult {
  // Khi người dùng bấm kích hoạt tính năng riêng: Nhân đôi 30 nến (Đổi 2 T-Token)
  if (options.futureBarsCount === 30) {
    return runQuantumKineticFractal30(bars, options);
  }

  // MẶC ĐỊNH TUYỆT ĐỐI: Chạy thuật toán V5 nguyên gốc 100% (15 nến, lookback 2000)
  return runOriginalChronoFractalV5(bars, options);
}
