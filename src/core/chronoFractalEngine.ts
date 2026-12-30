import type { Kline } from "./marketEngine";
import { computeCVDHistorical, detectTrueCvdDivergences } from "./superIndicatorMath";
import { calculateTachyonAnalytics } from "./tachyon";
import { computeWaveStructurePro } from "./wave-structure";

/**
 * Tính Volume trung bình cửa sổ ngắn tại vị trí idx để quy đổi tỷ lệ thanh khoản.
 */
function computeAvgVolAt(bars: Kline[], idx: number, windowSize = 20): number {
  const start = Math.max(0, idx - windowSize + 1);
  let sum = 0;
  let cnt = 0;
  for (let i = start; i <= idx; i++) {
    const v = bars[i]?.volume || 0;
    if (v > 0) {
      sum += v;
      cnt++;
    }
  }
  return cnt > 0 ? sum / cnt : 0;
}

function computeVolScales(bars: Kline[], curIdx: number, pool: Array<{ index: number }>): number[] {
  const avgVolNow = computeAvgVolAt(bars, curIdx, 20);
  return pool.map((m) => {
    const avgVolPast = computeAvgVolAt(bars, m.index, 20);
    const ratio = avgVolPast > 0 && avgVolNow > 0 ? avgVolNow / avgVolPast : 1;
    return Math.max(0.25, Math.min(4.0, ratio));
  });
}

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
  timeframe?: string; // Khung thời gian thực tế ("1d", "4h", "1h", "5m")
  htfBars?: Kline[]; // Nến khung lớn hơn (1H cho 5M, 1D cho 1H) để lọc đồng pha vĩ mô (0% lookahead)
  cacheKey?: string; // Khóa cache lũy tiến theo (symbol:interval) để tái sử dụng vector nến đã đóng
  fastAuditMode?: boolean; // Cờ tối ưu hóa siêu tốc dành cho kiểm định cuốn chiếu (Walk-Forward)
}

interface CachedBarVector {
  atr: number;
  vector: number[];
  meta: Record<string, any>;
}

const INCREMENTAL_VECTOR_CACHE = new Map<string, Map<number, CachedBarVector>>();
const MAX_CACHE_KEYS = 240;
const MAX_CACHED_BARS_PER_KEY = 3000;

function getOrCreateVectorCache(cacheKey?: string): Map<number, CachedBarVector> | null {
  if (!cacheKey) return null;
  let barMap = INCREMENTAL_VECTOR_CACHE.get(cacheKey);
  if (!barMap) {
    if (INCREMENTAL_VECTOR_CACHE.size >= MAX_CACHE_KEYS) {
      const oldestKey = INCREMENTAL_VECTOR_CACHE.keys().next().value;
      if (oldestKey !== undefined) INCREMENTAL_VECTOR_CACHE.delete(oldestKey);
    }
    barMap = new Map();
    INCREMENTAL_VECTOR_CACHE.set(cacheKey, barMap);
  } else {
    // LRU touch
    INCREMENTAL_VECTOR_CACHE.delete(cacheKey);
    INCREMENTAL_VECTOR_CACHE.set(cacheKey, barMap);
  }
  return barMap;
}

/**
 * Làm tròn giá thích ứng theo thang giá tài sản (bảo toàn micro-price < 0.01)
 */
export function roundByPricePrecision(value: number, refPrice: number): number {
  if (!Number.isFinite(value)) return 0;
  const p = Math.abs(refPrice || value);
  let decimals = 4;
  if (p > 0 && p < 0.0001) decimals = 8;
  else if (p < 0.001) decimals = 7;
  else if (p < 0.01) decimals = 6;
  else if (p < 0.1) decimals = 5;
  return parseFloat(value.toFixed(decimals));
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
const SHARED_POC_BINS = new Float64Array(24);

/**
 * Tính toán nhanh Volume Profile & POC trên cửa sổ nến [startIdx..endIdx] (Zero-Allocation)
 */
export function computeQuickPOCRange(bars: Kline[], startIdx: number, endIdx: number, binCount = 24): { poc: number; vah: number; val: number } {
  if (!bars || endIdx < startIdx) return { poc: 0, vah: 0, val: 0 };

  let minP = Infinity;
  let maxP = -Infinity;
  let totalVol = 0;

  for (let i = startIdx; i <= endIdx; i++) {
    const b = bars[i];
    if (b.low < minP) minP = b.low;
    if (b.high > maxP) maxP = b.high;
    totalVol += b.volume || 0;
  }

  if (minP >= maxP || !Number.isFinite(minP) || !Number.isFinite(maxP)) {
    const last = bars[endIdx].close;
    return { poc: last, vah: last, val: last };
  }

  const delta = (maxP - minP) / binCount;
  const bins = binCount === 24 ? SHARED_POC_BINS : new Float64Array(binCount);
  bins.fill(0);

  for (let i = startIdx; i <= endIdx; i++) {
    const b = bars[i];
    const typical = (b.high + b.low + b.close) / 3;
    let binIdx = Math.floor((typical - minP) / delta);
    if (binIdx < 0) binIdx = 0;
    if (binIdx >= binCount) binIdx = binCount - 1;
    bins[binIdx] += b.volume || 1;
  }

  let pocBin = 0;
  let maxBinVol = -1;
  for (let i = 0; i < binCount; i++) {
    if (bins[i] > maxBinVol) {
      maxBinVol = bins[i];
      pocBin = i;
    }
  }

  const poc = minP + (pocBin + 0.5) * delta;
  const targetVaVol = totalVol * 0.70;
  let currentVaVol = bins[pocBin];
  let left = pocBin;
  let right = pocBin;

  while (currentVaVol < targetVaVol && (left > 0 || right < binCount - 1)) {
    const leftVol = left > 0 ? bins[left - 1] : -1;
    const rightVol = right < binCount - 1 ? bins[right + 1] : -1;
    if (leftVol >= rightVol && left > 0) {
      left--;
      currentVaVol += bins[left];
    } else if (right < binCount - 1) {
      right++;
      currentVaVol += bins[right];
    } else {
      break;
    }
  }

  const val = minP + left * delta;
  const vah = minP + (right + 1) * delta;
  return { poc, vah, val };
}

export function computeQuickPOC(bars: Kline[], binCount = 24): { poc: number; vah: number; val: number } {
  return computeQuickPOCRange(bars, 0, (bars?.length || 0) - 1, binCount);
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

  // Cửa sổ quan sát cục bộ 50 nến trước idx (Zero-Allocation: dùng chỉ số trực tiếp, không slice)
  const windowStart = Math.max(0, idx - 50);
  const winLen = idx - windowStart + 1;

  // 1. POC & Value Area (chuẩn hóa thang [-1.5, 1.5])
  const { poc, vah, val } = computeQuickPOCRange(bars, windowStart, idx);
  const s1 = Math.max(-1.5, Math.min(1.5, ((close - poc) / effectiveAtr) * 0.5));
  const s2 = close > vah ? 1.0 : close < val ? -1.0 : 0.0;

  // 2. Order Block gần nhất (chuẩn hóa thang [-1.5, 1.5])
  let obPrice = poc;
  let minObDist = Infinity;
  const obMinIdx = Math.max(windowStart, idx - 19);
  for (let i = idx - 1; i >= obMinIdx; i--) {
    const b = bars[i];
    if ((b.high - b.low) > effectiveAtr * 1.2) {
      const mid = (b.high + b.low) / 2;
      const dist = Math.abs(close - mid);
      if (dist < minObDist) {
        minObDist = dist;
        obPrice = mid;
      }
    }
  }
  const s3 = Math.max(-1.5, Math.min(1.5, ((close - obPrice) / effectiveAtr) * 0.5));

  // 3. CVD Slope & 4. Tachyon Net Force & 5. Vol20 & 6. High/Low & 7. VWAP (Gộp một lượt duyệt O(W))
  let cvdSum = 0;
  let cvdAtMinus5 = 0;
  let sumVol5 = 0;
  let upVol = 0;
  let downVol = 0;
  let sumVol20 = 0;
  let countVol20 = 0;
  let sumTradeSize20 = 0;
  let countTradeSize20 = 0;
  let sumTrades20 = 0;
  let countTrades20 = 0;
  let prevHigh = close;
  let prevLow = close;
  let sumPv = 0;
  let sumV = 0;
  let mfiPos = 0;
  let mfiNeg = 0;

  const vol20Start = Math.max(windowStart, idx - 19);
  const flow14Start = Math.max(windowStart, idx - 13);
  const mfiStart = Math.max(windowStart + 1, idx - 13);
  const prevExclEnd = idx - 3;

  for (let i = windowStart; i <= idx; i++) {
    const b = bars[i];
    const bVol = b.volume || 0;
    let deltaVol = 0;
    if (b.takerBuyVolume !== undefined && Number.isFinite(b.takerBuyVolume)) {
      const takerSell = Math.max(0, bVol - b.takerBuyVolume);
      deltaVol = b.takerBuyVolume - takerSell;
    } else {
      const range = b.high - b.low || 1;
      deltaVol = ((b.close - b.low) - (b.high - b.close)) / range * bVol;
    }
    cvdSum += deltaVol;
    if (i === idx - 5) cvdAtMinus5 = cvdSum;
    if (i > idx - 5) sumVol5 += bVol;

    if (i >= flow14Start) {
      if (b.takerBuyVolume !== undefined && Number.isFinite(b.takerBuyVolume)) {
        upVol += b.takerBuyVolume;
        downVol += Math.max(0, bVol - b.takerBuyVolume);
      } else {
        if (b.close >= b.open) upVol += bVol;
        else downVol += bVol;
      }
    }

    if (i >= vol20Start) {
      sumVol20 += bVol;
      countVol20++;
      if (b.tradesCount && b.tradesCount > 0) {
        sumTrades20 += b.tradesCount;
        countTrades20++;
        if (bVol > 0) {
          sumTradeSize20 += bVol / b.tradesCount;
          countTradeSize20++;
        }
      }
    }

    if (i <= prevExclEnd) {
      if (b.high > prevHigh) prevHigh = b.high;
      if (b.low < prevLow) prevLow = b.low;
    }

    const tp = (b.high + b.low + b.close) / 3;
    sumPv += tp * (bVol || 1);
    sumV += (bVol || 1);

    if (i >= mfiStart) {
      const prevB = bars[i - 1];
      const tpPrev = (prevB.high + prevB.low + prevB.close) / 3;
      const flow = tp * bVol;
      if (tp >= tpPrev) mfiPos += flow;
      else mfiNeg += flow;
    }
  }

  const cvdDelta = winLen >= 5 ? cvdSum - cvdAtMinus5 : 0;
  const avgVol5 = sumVol5 > 0 ? sumVol5 / 5 : (cur.volume || 1);
  const s4 = Math.max(-1.5, Math.min(1.5, (cvdDelta / avgVol5) * 0.6));

  const totalFlowVol = upVol + downVol || 1;
  const rawS5 = (upVol - downVol) / totalFlowVol;
  const s5 = Math.max(-1.0, Math.min(1.0, rawS5 - (0.35 * s4)));

  const avgVol20 = countVol20 > 0 ? sumVol20 / countVol20 : 1;
  const currentVol = cur.volume || 0;
  let s6 = Math.min(1.0, Math.max(0.0, currentVol / (avgVol20 * 3 || 1)));
  if (cur.tradesCount && cur.tradesCount > 0 && currentVol > 0 && countTradeSize20 > 5) {
    const curTradeSize = currentVol / cur.tradesCount;
    const avgTradeSize20 = sumTradeSize20 / countTradeSize20;
    if (curTradeSize > avgTradeSize20 * 1.5) {
      s6 = Math.min(1.0, s6 * 1.25);
    }
  }

  let s7 = 0;
  let smcStructure = "RANGE";
  if (close > prevHigh) {
    s7 = 1.2;
    smcStructure = "BOS_UP";
  } else if (close < prevLow) {
    s7 = -1.2;
    smcStructure = "BOS_DOWN";
  }

  let s8 = 0;
  let sweepStatus = "NONE";
  if (cur.low < prevLow && cur.close > prevLow) {
    s8 = 1.0;
    sweepStatus = "BULLISH_SWEEP";
  } else if (cur.high > prevHigh && cur.close < prevHigh) {
    s8 = -1.0;
    sweepStatus = "BEARISH_SWEEP";
  }

  const vwap = sumV > 0 ? sumPv / sumV : close;
  const vwapZ = Math.max(-2.5, Math.min(2.5, (close - vwap) / effectiveAtr));
  if (s8 === 0) s8 = vwapZ * 0.4;

  let s9 = 0;
  if (winLen >= 3) {
    const b1 = bars[idx - 2];
    const b3 = cur;
    if (b1.high < b3.low) {
      const fvgMid = (b1.high + b3.low) / 2;
      s9 = Math.max(-2.0, Math.min(2.0, (close - fvgMid) / effectiveAtr));
    } else if (b1.low > b3.high) {
      const fvgMid = (b1.low + b3.high) / 2;
      s9 = Math.max(-2.0, Math.min(2.0, (close - fvgMid) / effectiveAtr));
    }
  }
  if (cur.tradesCount && cur.tradesCount > 0 && countTrades20 > 5) {
    const avgTrades20 = sumTrades20 / countTrades20;
    const freqZ = Math.max(-1.5, Math.min(2.5, (cur.tradesCount - avgTrades20) / (avgTrades20 || 1)));
    s9 = s9 * 0.6 + freqZ * 0.4;
  }

  let s10 = 0;
  const erLookback = Math.min(14, winLen - 1);
  if (erLookback >= 3) {
    const startIdxEr = idx - erLookback;
    const netMove = close - bars[startIdxEr].close;
    let pathSum = 0;
    for (let i = startIdxEr + 1; i <= idx; i++) {
      pathSum += Math.abs(bars[i].close - bars[i - 1].close);
    }
    const er = pathSum > 0 ? netMove / pathSum : 0;
    s10 = Math.max(-1.2, Math.min(1.2, er * 1.2));
  }

  const mfiRatio = mfiNeg > 0 ? mfiPos / mfiNeg : 1;
  const mfiVal = Math.round(100 - 100 / (1 + mfiRatio));
  const s11 = Math.max(-1.0, Math.min(1.0, (mfiVal - 50) / 50));
  const s12 = Math.max(-1.0, Math.min(1.5, Math.tanh(((currentVol / (avgVol20 || 1)) - 1.0) * 0.5) * 1.5));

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

  // Tính sẵn mảng ATR cục bộ O(N) & Xu hướng nội khung EMA20/EMA50 O(N)
  const atrArray = new Float64Array(n);
  const intraTrendArray = new Float64Array(n);
  let iEma20 = analysisBars[0].close;
  let iEma50 = analysisBars[0].close;
  const ik20 = 2 / 21;
  const ik50 = 2 / 51;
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

    const c = analysisBars[i].close;
    iEma20 = c * ik20 + iEma20 * (1 - ik20);
    iEma50 = c * ik50 + iEma50 * (1 - ik50);
    intraTrendArray[i] = iEma50 > 0 ? ((iEma20 - iEma50) / iEma50) * 100 : 0;
  }
  atrArray[0] = atrArray[1] || 1;
  const atrNow = atrArray[curIdx];
  const curIntraTrend = intraTrendArray[curIdx];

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

  // Tiền tính toán trạng thái xu hướng Khung Lớn (HTF Regime) O(M) nếu có htfBars (0% lookahead)
  const htfTimeline: Array<{ time: number; regime: number }> = [];
  if (options.htfBars && options.htfBars.length >= 25) {
    const hBars = options.htfBars;
    let ema20 = hBars[0].close;
    let ema50 = hBars[0].close;
    const k20 = 2 / 21;
    const k50 = 2 / 51;
    let prevEma20 = ema20;
    for (let h = 0; h < hBars.length; h++) {
      const c = hBars[h].close;
      prevEma20 = ema20;
      ema20 = c * k20 + ema20 * (1 - k20);
      ema50 = c * k50 + ema50 * (1 - k50);
      const spreadPct = ema50 > 0 ? ((ema20 - ema50) / ema50) * 100 : 0;
      const slopePct = prevEma20 > 0 ? ((ema20 - prevEma20) / prevEma20) * 100 : 0;
      const regime = Math.max(-1, Math.min(1, spreadPct * 0.25 + slopePct * 0.8));
      htfTimeline.push({ time: hBars[h].openTime, regime });
    }
  }

  const getHtfRegimeAt = (ts: number): number => {
    if (htfTimeline.length === 0) return 0;
    let lo = 0;
    let hi = htfTimeline.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (htfTimeline[mid].time <= ts) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans >= 0 ? htfTimeline[ans].regime : 0;
  };
  const curHtfRegime = getHtfRegimeAt(curBar.openTime);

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
      let sim = cosSim * 0.50 + dtwSim * 0.50;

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
      const w = Math.pow(m.similarity, 6);
      if (m.actualReturnPct > 0.2) bullScore += w;
    });

    let bearScore = 0;
    filteredMatches.forEach(m => {
      const w = Math.pow(m.similarity, 6);
      if (m.actualReturnPct < -0.2) bearScore += w;
    });

    if (bullishMatches.length > 0 && bearishMatches.length > 0) {
      const avgBullW = bullScore / bullishMatches.length;
      const avgBearW = bearScore / bearishMatches.length;
      bullScore = avgBullW * Math.sqrt(bullishMatches.length);
      bearScore = avgBearW * Math.sqrt(bearishMatches.length);
    }

    const isBullDominant = bullScore >= bearScore;

    // Khi đồng thuận chưa áp đảo (< 65%), trộn toàn bộ filteredMatches theo kernelPow để phản ánh kỳ vọng trung thực
    const dominantMatches = consensusRatio >= 0.65
      ? (isBullDominant
        ? (bullishMatches.length > 0 ? bullishMatches : filteredMatches)
        : (bearishMatches.length > 0 ? bearishMatches : filteredMatches))
      : filteredMatches;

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
      const volScales = computeVolScales(analysisBars, curIdx, pool);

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
          wVol += (fBar.volume || 1000) * volScales[k] * w;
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
          open: roundByPricePrecision(pOpen, curPrice),
          high: roundByPricePrecision(pHigh, curPrice),
          low: roundByPricePrecision(pLow, curPrice),
          close: roundByPricePrecision(pClose, curPrice),
          volume: Math.round(wVol * 0.85),
          isProjected: true,
          scenarioId,
          highBand: roundByPricePrecision(highBand, curPrice),
          lowBand: roundByPricePrecision(lowBand, curPrice)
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
    atrNow: roundByPricePrecision(atrNow, currentPrice),
    currentPrice,
    pocPrice: roundByPricePrecision(currentMeta.poc, currentPrice),
    vahPrice: roundByPricePrecision(currentMeta.vah, currentPrice),
    valPrice: roundByPricePrecision(currentMeta.val, currentPrice),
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
  const isDailyTf = options.timeframe === "1d";
  const futureK = options.futureBarsCount || 15;
  const minThreshold = options.minSimilarityThreshold || (isFastAudit ? 0.65 : (isDailyTf ? 0.70 : 0.68));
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

  // Tính sẵn mảng ATR cục bộ O(N) & Xu hướng nội khung EMA20/EMA50 O(N)
  const atrArray = new Float64Array(n);
  const intraTrendArray = new Float64Array(n);
  let iEma20 = analysisBars[0].close;
  let iEma50 = analysisBars[0].close;
  const ik20 = 2 / 21;
  const ik50 = 2 / 51;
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

    const c = analysisBars[i].close;
    iEma20 = c * ik20 + iEma20 * (1 - ik20);
    iEma50 = c * ik50 + iEma50 * (1 - ik50);
    intraTrendArray[i] = iEma50 > 0 ? ((iEma20 - iEma50) / iEma50) * 100 : 0;
  }
  atrArray[0] = atrArray[1] || 1;
  const atrNow = atrArray[curIdx];
  const curIntraTrend = intraTrendArray[curIdx];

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
      const tf = options.timeframe || "1d";
      const tachyon = calculateTachyonAnalytics(analysisBars, tf, 21, 14);
      if (tachyon) {
        tachyonTargetPrice = roundByPricePrecision(tachyon.targetPrice, curPrice);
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

  // Lấy chuỗi giá đóng cửa 16 nến gần nhất hiện tại để chạy DTW (bắt trọn nhịp sóng thay vì 10 nến nhiễu)
  const curShape = analysisBars.slice(Math.max(0, curIdx - 15), curIdx + 1).map(b => b.close);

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

  // Tiền tính toán trạng thái xu hướng Khung Lớn (HTF Regime) O(M) nếu có htfBars (0% lookahead)
  const htfTimeline: Array<{ time: number; regime: number }> = [];
  if (options.htfBars && options.htfBars.length >= 25) {
    const hBars = options.htfBars;
    let ema20 = hBars[0].close;
    let ema50 = hBars[0].close;
    const k20 = 2 / 21;
    const k50 = 2 / 51;
    let prevEma20 = ema20;
    for (let h = 0; h < hBars.length; h++) {
      const c = hBars[h].close;
      prevEma20 = ema20;
      ema20 = c * k20 + ema20 * (1 - k20);
      ema50 = c * k50 + ema50 * (1 - k50);
      const spreadPct = ema50 > 0 ? ((ema20 - ema50) / ema50) * 100 : 0;
      const slopePct = prevEma20 > 0 ? ((ema20 - prevEma20) / prevEma20) * 100 : 0;
      const regime = Math.max(-1, Math.min(1, spreadPct * 0.25 + slopePct * 0.8));
      htfTimeline.push({ time: hBars[h].openTime, regime });
    }
  }

  const getHtfRegimeAt = (ts: number): number => {
    if (htfTimeline.length === 0) return 0;
    let lo = 0;
    let hi = htfTimeline.length - 1;
    let ans = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (htfTimeline[mid].time <= ts) {
        ans = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return ans >= 0 ? htfTimeline[ans].regime : 0;
  };
  const curHtfRegime = getHtfRegimeAt(curBar.openTime);

  const curAtrPct = atrNow / (curPrice || 1);
  const vecCache = getOrCreateVectorCache(options.cacheKey);

  // Tiền tính toán mảng vector có lọc O(1) theo Volatility Regime + tái sử dụng Incremental Cache theo openTime
  const precomputedVectors: Array<{ vector: number[]; meta: Record<string, any> } | undefined> = new Array(n);
  for (let i = searchStartIdx; i <= searchEndIdx; i++) {
    const histLocalAtr = atrArray[i] || atrNow;
    const histAtrPct = histLocalAtr / (analysisBars[i].close || 1);
    const atrPctRatio = curAtrPct > 0 ? histAtrPct / curAtrPct : 1;
    if (atrPctRatio < 0.4 || atrPctRatio > 2.5) continue;
    // Với khung Ngày (1D): khi xu hướng vĩ mô EMA20/EMA50 rõ rệt (|spread| >= 1.5%), không lấy mẫu ngược pha
    if (isDailyTf && Math.abs(curIntraTrend) >= 1.5 && curIntraTrend * intraTrendArray[i] < 0) continue;

    const barOpenTime = analysisBars[i].openTime;
    if (vecCache) {
      const hit = vecCache.get(barOpenTime);
      if (hit && Math.abs(hit.atr - histLocalAtr) <= hit.atr * 0.001) {
        precomputedVectors[i] = { vector: hit.vector, meta: hit.meta };
        continue;
      }
    }

    const computed = extractMicrostructureVector(analysisBars, i, histLocalAtr);
    precomputedVectors[i] = computed;
    if (vecCache) {
      vecCache.set(barOpenTime, { atr: histLocalAtr, vector: computed.vector, meta: computed.meta });
    }
  }

  // Giới hạn kích thước bộ nhớ đệm mỗi mã (chống phình RAM 24/7)
  if (vecCache && vecCache.size > MAX_CACHED_BARS_PER_KEY) {
    const excess = vecCache.size - MAX_CACHED_BARS_PER_KEY;
    let removed = 0;
    for (const k of vecCache.keys()) {
      vecCache.delete(k);
      removed++;
      if (removed >= excess) break;
    }
  }

  for (let i = searchStartIdx; i <= searchEndIdx; i++) {
    const pre = precomputedVectors[i];
    if (!pre) continue;
    const histLocalAtr = atrArray[i] || atrNow;

    // Cross-Timeframe HTF Regime Weighting: phạt nhẹ mẫu ngược pha khung lớn, thưởng mẫu đồng pha
    let htfBonus = 1.0;
    if (htfTimeline.length > 0 && Math.abs(curHtfRegime) >= 0.20) {
      const histHtfRegime = getHtfRegimeAt(analysisBars[i].openTime);
      if (curHtfRegime * histHtfRegime < -0.05) {
        htfBonus = 0.90;
      } else if (curHtfRegime * histHtfRegime > 0.05) {
        htfBonus = 1.06;
      }
    }

    const { vector: histVec, meta: histMeta } = pre;
    const cosSim = calculateWeightedCosineSimilarity(currentVector, histVec, isDegraded);

    if (cosSim >= 0.62) {
      const histShape = analysisBars.slice(Math.max(0, i - 15), i + 1).map(b => b.close);
      const rawDtwSim = calculateFastDTW(curShape, histShape);

      // Volatility-Aware DTW: phạt nếu biên độ chuẩn hóa ATR của 16 nến quá khứ lệch xa hiện tại
      const curAmp = (Math.max(...curShape) - Math.min(...curShape)) / (atrNow || 1);
      const histAmp = (Math.max(...histShape) - Math.min(...histShape)) / (histLocalAtr || 1);
      const maxAmp = Math.max(curAmp, histAmp, 1e-6);
      const minAmp = Math.min(curAmp, histAmp);
      const ampCompat = 0.55 + 0.45 * (minAmp / maxAmp);
      const dtwSim = rawDtwSim * ampCompat;

      let sim = (cosSim * 0.60 + dtwSim * 0.40) * htfBonus;

      // Đồng pha dòng tiền vi mô & vĩ mô
      const histMom = (histMeta.tachyonForce ?? 0) * 0.5 + Math.sign(histMeta.cvdSlope ?? 0) * 0.5;
      if (Math.sign(momentumPrior) !== 0 && Math.sign(histMom) === Math.sign(momentumPrior)) {
        sim = Math.min(0.99, sim * 1.05);
      } else if (Math.sign(momentumPrior) !== 0 && Math.sign(histMom) !== Math.sign(momentumPrior)) {
        sim = sim * 0.95;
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

  const autocorrGap = isDailyTf && n < 700 ? 7 : 14;
  const filteredMatches: typeof candidates = [];
  for (const cand of candidates) {
    const isTooClose = filteredMatches.some(m => Math.abs(m.index - cand.index) < autocorrGap);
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
  const minMatchesReq = isFastAudit ? 3 : 4;
  const minTopSimReq = isFastAudit ? 0.68 : 0.72;
  let isLowConfidence = filteredMatches.length < minMatchesReq || topSim < minTopSimReq || consensusRatio < 0.58;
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
      const w = Math.pow(m.similarity, 6);
      if (m.actualReturnPct > 0.2) bullScore += w;
    });

    let bearScore = 0;
    filteredMatches.forEach(m => {
      const w = Math.pow(m.similarity, 6);
      if (m.actualReturnPct < -0.2) bearScore += w;
    });

    if (bullishMatches.length > 0 && bearishMatches.length > 0) {
      const avgBullW = bullScore / bullishMatches.length;
      const avgBearW = bearScore / bearishMatches.length;
      bullScore = avgBullW * Math.sqrt(bullishMatches.length);
      bearScore = avgBearW * Math.sqrt(bearishMatches.length);
    }

    const isBullDominant = bullScore >= bearScore;

    // Khi đồng thuận chưa áp đảo (< 65%), trộn toàn bộ filteredMatches theo kernelPow để phản ánh kỳ vọng trung thực
    const dominantMatches = consensusRatio >= 0.65
      ? (isBullDominant
        ? (bullishMatches.length > 0 ? bullishMatches : filteredMatches)
        : (bearishMatches.length > 0 ? bearishMatches : filteredMatches))
      : filteredMatches;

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
      const volScales = computeVolScales(analysisBars, curIdx, pool);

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
          wVol += (fBar.volume || 1000) * volScales[k] * w;
        }

        // Quỹ đạo 2 pha:
        // - Pha 1 (j < 12): bám sát động lượng ngắn hạn (top-1 0.25 + ensemble 0.75)
        // - Pha 2 (j >= 12): chuyển mượt về ensemble (0.88) + giảm chấn mở rộng quá mức
        const phase2Blend = j < 12 ? 0.25 : Math.max(0.12, 0.25 - (j - 11) * 0.01);
        const dampingStep = isDailyTf ? 0.004 : 0.012;
        const damping = j < 12 ? 1.0 : 1 / (1 + dampingStep * (j - 11));
        let blendedClose = curPrice * (1 + wDeltaClose * damping);
        if (pool.length > 0) {
          const topM = pool[0];
          const topBase = analysisBars[topM.index].close;
          const exBar = topM.futureBars[j];
          const exCum = Math.max(-maxDeltaAllowed, Math.min(maxDeltaAllowed, ((exBar.close - topBase) / topBase) * topM.gamma));
          const topWeight = !isCrypto ? Math.min(0.35, phase2Blend + 0.08) : phase2Blend;
          const ensWeight = 1 - topWeight;
          blendedClose = curPrice * (1 + (wDeltaClose * ensWeight + exCum * topWeight) * damping);
        }

        const pOpen = j === 0 ? curPrice : prevClose;
        const pClose = blendedClose;
        const pHigh = Math.max(pOpen, pClose, curPrice * (1 + wDeltaHigh));
        const pLow = Math.min(pOpen, pClose, curPrice * (1 + wDeltaLow));

        // Nón biên độ không chắc chắn động mở rộng theo thời gian
        const coneCoeff = isDailyTf ? 0.48 : 0.35;
        const uncertaintySpread = atrNow * coneCoeff * Math.sqrt(j + 1);
        const highBand = pHigh + uncertaintySpread;
        const lowBand = pLow - uncertaintySpread;

        projected.push({
          openTime: curBar.openTime + (j + 1) * timeStep,
          open: roundByPricePrecision(pOpen, curPrice),
          high: roundByPricePrecision(pHigh, curPrice),
          low: roundByPricePrecision(pLow, curPrice),
          close: roundByPricePrecision(pClose, curPrice),
          volume: Math.round(wVol * 0.85),
          isProjected: true,
          scenarioId,
          highBand: roundByPricePrecision(highBand, curPrice),
          lowBand: roundByPricePrecision(lowBand, curPrice)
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
      expectedReturnPct: parseFloat(domRes.avgReturn.toFixed(2)),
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
    atrNow: roundByPricePrecision(atrNow, currentPrice),
    currentPrice,
    pocPrice: roundByPricePrecision(currentMeta.poc, currentPrice),
    vahPrice: roundByPricePrecision(currentMeta.vah, currentPrice),
    valPrice: roundByPricePrecision(currentMeta.val, currentPrice),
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
