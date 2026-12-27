import type { Kline } from './marketEngine';

export interface AbsorptionTrap {
  index: number;
  time: string;
  type: 'BULL_TRAP' | 'BEAR_TRAP';
  price: number;
  takerRatio: number;
  volRatio: number;
  strength: 1 | 2 | 3;
  description: string;
}

export interface WhaleBlockTrade {
  index: number;
  time: string;
  price: number;
  action: 'WHALE_ACCUMULATION' | 'WHALE_DISTRIBUTION' | 'WHALE_NEUTRAL';
  atsUsd: number;
  atsZScore: number;
  quoteVolume: number;
  priceZone: { top: number; bot: number; mid: number };
  description: string;
}

export interface TrueCvdDivergence {
  index: number;
  time: string;
  type: 'REGULAR_BEARISH' | 'REGULAR_BULLISH' | 'HIDDEN_BULLISH' | 'HIDDEN_BEARISH';
  price: number;
  prevPrice: number;
  cvd: number;
  prevCvd: number;
  prevIndex?: number;
  pivotIndex?: number;
  description: string;
}

export interface TrueVwapBandItem {
  vwap: number;
  upper1: number;
  lower1: number;
  upper2: number;
  lower2: number;
  upper3: number;
  lower3: number;
  isOverextendedUp: boolean;
  isOverextendedDown: boolean;
}

export interface SuperIndicatorData {
  time: string;
  timestamp?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  volumeMA26: number;
  
  waytrucFast?: number;
  waytrucLine: number;
  waytrucMtf: number;
  waytrucBullish: boolean;
  coreSlope?: number;

  masterIndex?: number;
  erFast?: number;

  tachyonCumPercent: number;
  tachyonTargetPrice: number;

  mfi: number;
  cvd: number;
  
  // Predictive Radar
  radarStart?: number;
  radarCurrent?: number;
  radarUp?: number;
  radarDn?: number;
  radarSlope?: number;
  radarPearson?: number;
  isFuture?: boolean;

  // VWAP
  vwap?: number;
  vwapUp?: number;
  vwapDn?: number;

  // Lõi Định Lượng Dòng Tiền Lượng Tử (Quantum Order Flow Weapons)
  absorptionTrap?: AbsorptionTrap;
  whaleBlock?: WhaleBlockTrade;
  cvdDivergence?: TrueCvdDivergence;
  trueVwap?: number;
  trueVwapUpper1?: number;
  trueVwapLower1?: number;
  trueVwapUpper2?: number;
  trueVwapLower2?: number;
  trueVwapUpper3?: number;
  trueVwapLower3?: number;
}

// Math Utilities
export function stdev(arr: number[]): number {
  const n = arr.length;
  if (n <= 1) return 0;
  const mean = arr.reduce((a, b) => a + b, 0) / n;
  return Math.sqrt(arr.reduce((a, b) => a + Math.pow(b - mean, 2), 0) / n);
}

export function pearson(x: number[], y: number[]): number {
  const n = x.length;
  if (n <= 1) return 0;
  const meanX = x.reduce((a, b) => a + b, 0) / n;
  const meanY = y.reduce((a, b) => a + b, 0) / n;
  let num = 0, den1 = 0, den2 = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i] - meanX;
    const dy = y[i] - meanY;
    num += dx * dy;
    den1 += dx * dx;
    den2 += dy * dy;
  }
  if (den1 === 0 || den2 === 0) return 0;
  return num / Math.sqrt(den1 * den2);
}

export function linreg(y: number[]): { slope: number; intercept: number; y_start: number; y_current: number } {
  const n = y.length;
  if (n <= 1) return { slope: 0, intercept: y[0] || 0, y_start: y[0] || 0, y_current: y[0] || 0 };
  let sumX = 0, sumY = 0, sumXY = 0, sumXX = 0;
  for (let i = 0; i < n; i++) {
    sumX += i;
    sumY += y[i];
    sumXY += i * y[i];
    sumXX += i * i;
  }
  const slope = (n * sumXY - sumX * sumY) / (n * sumXX - sumX * sumX);
  const intercept = (sumY - slope * sumX) / n;
  
  return { slope, intercept, y_start: intercept, y_current: intercept + slope * (n - 1) };
}

export function computeWaytrucHistorical(kl: Kline[]) {
  const result: { fast: number; line: number; mtf: number; bullish: boolean; coreSlope?: number }[] = [];
  if (!kl || kl.length === 0) return result;

  const len_fast = 13, len_core = 26, len_mtf = 144;
  const lines: number[] = [];

  // Tối ưu hóa Big O: Xử lý đơn luồng Single-Pass O(N), triệt tiêu vòng lặp dư thừa và cấp phát bộ nhớ
  for (let i = 0; i < kl.length; i++) {
    const k = kl[i];
    const close = (typeof k?.close === 'number' && Number.isFinite(k.close)) ? k.close : 0;
    
    const sliceFast = kl.slice(Math.max(0, i - len_fast + 1), i + 1);
    const sliceCore = kl.slice(Math.max(0, i - len_core + 1), i + 1);
    const sliceMtf = kl.slice(Math.max(0, i - len_mtf + 1), i + 1);
    
    // Lá chắn phòng ngự: Bảo vệ chống NaN nếu nến thiếu trường high/low từ API ngoại vi
    const fast = sliceFast.length 
      ? (Math.max(...sliceFast.map(item => (typeof item?.high === 'number' && Number.isFinite(item.high)) ? item.high : close)) 
       + Math.min(...sliceFast.map(item => (typeof item?.low === 'number' && Number.isFinite(item.low)) ? item.low : close))) / 2 
      : close;

    const line = sliceCore.length 
      ? (Math.max(...sliceCore.map(item => (typeof item?.high === 'number' && Number.isFinite(item.high)) ? item.high : close)) 
       + Math.min(...sliceCore.map(item => (typeof item?.low === 'number' && Number.isFinite(item.low)) ? item.low : close))) / 2 
      : close;

    const mtf = sliceMtf.length 
      ? (Math.max(...sliceMtf.map(item => (typeof item?.high === 'number' && Number.isFinite(item.high)) ? item.high : close)) 
       + Math.min(...sliceMtf.map(item => (typeof item?.low === 'number' && Number.isFinite(item.low)) ? item.low : close))) / 2 
      : close;

    lines.push(line);

    // Đo độ dốc của Trục Core qua 3 nến gần nhất (tránh giật cục, chống whipsaw)
    const lookback = Math.max(0, i - 3);
    const prevLine = lines[lookback] ?? line;
    const coreSlope = (prevLine > 0 && Number.isFinite(prevLine)) ? (line - prevLine) / prevLine : 0;

    // Lõi Xác Định Xu Hướng Đa Tầng (Tri-Factor Trend Engine) dựa trên Trục Core:
    // 1. Vị thế Giá đóng cửa so với Trục Core (Price vs Core)
    // 2. Độ dốc Trục Core (Core Slope)
    // 3. Động lượng lọc nhiễu ngầm (Fast momentum buffer chống whipsaw râu nến)
    const isAboveCore = close >= line;
    const isSlopeUp = coreSlope > 0.0005;
    const isSlopeDown = coreSlope < -0.0005;

    let bullish = false;
    if (isAboveCore) {
      // Khi giá đóng trên Core: Luôn Bullish trừ khi Core đang cắm dốc xuống mạnh và động lượng gãy sâu
      bullish = !isSlopeDown || fast >= line;
    } else {
      // Khi giá tạm thời dưới Core: Nếu Core vẫn dốc lên vững và fast vẫn trên Core (pha rút râu/shakeout) thì vẫn giữ Bullish
      bullish = isSlopeUp && fast >= line;
    }

    result.push({ fast, line, mtf, bullish, coreSlope });
  }
  return result;
}

export function computeTachyonHistorical(kl: Kline[]) {
  const forcePeriod = 21, accelPeriod = 14;
  const result: { cumPercent: number; targetPrice: number }[] = [];
  
  for (let i = 0; i < kl.length; i++) {
    if (i < forcePeriod + accelPeriod) {
      result.push({ cumPercent: 0, targetPrice: kl[i].close });
      continue;
    }
    
    const sub = kl.slice(i - forcePeriod, i);
    const avgVol = sub.reduce((s, k) => s + k.volume, 0) / forcePeriod || 1;
    
    let cumForce = 0;
    let cumRange = 0;
    const tempForces = [];
    
    for (let j = i - forcePeriod + 1; j <= i; j++) {
      const curr = kl[j];
      const prev = kl[j - 1];
      if (!prev) continue;

      const trueHigh = Math.max(curr.high, prev.close);
      const trueLow = Math.min(curr.low, prev.close);
      const trueRange = trueHigh - trueLow || 1e-10;
      const trueForce = (2 * curr.close) - trueHigh - trueLow;
      
      const rVol = curr.volume / avgVol;
      const smartVolWeight = Math.max(Math.min(rVol, 3.0), 0.5);
      const rawFinalForce = trueForce * smartVolWeight;
      
      tempForces.push(rawFinalForce);
      cumForce += rawFinalForce;
      cumRange += (trueRange * smartVolWeight);
    }
    
    const cumPercent = cumRange === 0 ? 0 : (cumForce / cumRange) * 100;
    const absForces = tempForces.slice(-accelPeriod).map(x => Math.abs(x));
    const avgBurnRate = absForces.reduce((s, x) => s + x, 0) / accelPeriod || 1e-10;
    const rawBars = Math.abs(cumForce) / avgBurnRate;
    let intBars = Math.round(rawBars);
    intBars = Math.min(Math.max(intBars, 1), 15);
    
    const priceSteps = [];
    for (let j = i - accelPeriod + 1; j <= i; j++) {
      priceSteps.push(Math.abs(kl[j].close - kl[j - 1].close));
    }
    const avgPriceStep = priceSteps.reduce((s, x) => s + x, 0) / accelPeriod || 0;
    const projectedDistance = intBars * avgPriceStep;
    const targetPrice = kl[i].close + (cumForce >= 0 ? projectedDistance : -projectedDistance);
    
    result.push({ cumPercent, targetPrice });
  }
  
  return result;
}

export function computeCVDHistorical(kl: Kline[]) {
  let cvd = 0;
  const result: number[] = [];
  for (const k of kl) {
    if (k.takerBuyVolume !== undefined && Number.isFinite(k.takerBuyVolume)) {
      // True Delta từ Order Flow của sàn giao dịch
      const takerSellVolume = Math.max(0, (k.volume || 0) - k.takerBuyVolume);
      const delta = k.takerBuyVolume - takerSellVolume;
      cvd += delta;
    } else {
      // Fallback xấp xỉ dòng tiền theo bóng nến Williams Accumulation/Distribution
      const range = k.high - k.low;
      if (range > 0) {
        const delta = (((k.close - k.low) - (k.high - k.close)) / range) * (k.volume || 0);
        cvd += delta;
      } else {
        if (k.close > k.open) cvd += (k.volume || 0);
        else if (k.close < k.open) cvd -= (k.volume || 0);
      }
    }
    result.push(parseFloat(cvd.toFixed(2)));
  }
  return result;
}

export function computePredictiveRadar(kl: Kline[]) {
  const len = 100;
  const dev = 2.0;
  const result: any[] = [];
  
  for (let i = 0; i < kl.length; i++) {
    if (i < len - 1) {
      result.push(null);
      continue;
    }
    
    const slice = kl.slice(i - len + 1, i + 1).map(k => k.close);
    const xArr = Array.from({ length: len }, (_, idx) => idx);
    const p = pearson(xArr, slice);
    const sd = stdev(slice);
    const lr = linreg(slice);
    
    result.push({
      radarStart: lr.y_start,
      radarCurrent: lr.y_current,
      radarSlope: lr.slope,
      radarPearson: p,
      radarUp: lr.y_current + (dev * sd),
      radarDn: lr.y_current - (dev * sd),
      std: sd
    });
  }
  return result;
}

export function computeVWAP(kl: Kline[]) {
  const len = 20;
  const result: any[] = [];
  
  for (let i = 0; i < kl.length; i++) {
    const slice = kl.slice(Math.max(0, i - len + 1), i + 1);
    let cumVol = 0;
    let cumTypVol = 0;
    const prices = [];
    
    for (const k of slice) {
      const typ = (k.high + k.low + k.close) / 3;
      cumTypVol += typ * k.volume;
      cumVol += k.volume;
      prices.push(typ);
    }
    
    const vwap = cumVol === 0 ? kl[i].close : cumTypVol / cumVol;
    const sd = stdev(prices);
    
    result.push({
      vwap,
      vwapUp: vwap + (2 * sd),
      vwapDn: vwap - (2 * sd),
    });
  }
  return result;
}

export function computeVolumeMA(kl: Kline[]) {
  const len = 26;
  const result: number[] = [];
  
  for (let i = 0; i < kl.length; i++) {
    const slice = kl.slice(Math.max(0, i - len + 1), i + 1);
    const sum = slice.reduce((acc, k) => acc + k.volume, 0);
    result.push(sum / slice.length);
  }
  return result;
}

// ============================================================================
// 4 VŨ KHÍ ĐỊNH LƯỢNG LƯỢNG TỬ (QUANTUM ORDER FLOW WEAPONS)
// ============================================================================

/**
 * Vũ Khí 1: Bẫy Hấp Thụ Gom & Xả (Institutional Absorption & Trap Radar)
 * Nhận diện vùng kiệt sức / bẫy thanh khoán khi khối lượng & Taker Volume cực cao nhưng biên độ nén
 */
export function detectAbsorptionTraps(kl: Kline[]): (AbsorptionTrap | null)[] {
  const n = kl.length;
  const result: (AbsorptionTrap | null)[] = new Array(n).fill(null);
  if (n < 5) return result;

  const volSma = new Float64Array(n);
  let volSum = 0;
  for (let i = 0; i < n; i++) {
    volSum += (kl[i].volume || 0);
    if (i >= 20) {
      volSum -= (kl[i - 20].volume || 0);
      volSma[i] = volSum / 20;
    } else {
      volSma[i] = volSum / (i + 1);
    }
  }

  let lastTrapIdx = -10;

  for (let i = 1; i < n; i++) {
    const k = kl[i];
    const vol = k.volume || 0;
    const avgVol = volSma[i - 1] > 0 ? volSma[i - 1] : 1;
    const volRatio = vol / avgVol;

    let takerBuy = k.takerBuyVolume;
    if (takerBuy === undefined || !Number.isFinite(takerBuy)) {
      takerBuy = k.close >= k.open ? vol * 0.6 : vol * 0.4;
    }
    const takerRatio = vol > 0 ? takerBuy / vol : 0.5;
    const range = Math.max(k.high - k.low, 1e-6);
    const upperWick = k.high - Math.max(k.open, k.close);
    const lowerWick = Math.min(k.open, k.close) - k.low;

    // 1. BẪY HẤP THỤ BÁN (BULL TRAP)
    if (volRatio >= 1.35 && takerRatio >= 0.58 && (i - lastTrapIdx >= 3)) {
      const isUpperWickHeavy = upperWick >= 0.35 * range;
      const isBodySqueezed = (k.close <= k.open + 0.35 * range) && (k.close >= k.open - 0.25 * range);
      if (isUpperWickHeavy || isBodySqueezed) {
        const strength = (volRatio >= 2.0 && takerRatio >= 0.68) ? 3 : (volRatio >= 1.5 ? 2 : 1);
        result[i] = {
          index: i,
          time: new Date(k.openTime).toLocaleDateString('vi-VN') + ' ' + new Date(k.openTime).toLocaleTimeString('vi-VN'),
          type: 'BULL_TRAP',
          price: k.high,
          takerRatio: parseFloat(takerRatio.toFixed(3)),
          volRatio: parseFloat(volRatio.toFixed(2)),
          strength,
          description: `Bẫy Hấp Thụ Bán (Bull Trap): Phe mua hưng phấn chiếm ${(takerRatio * 100).toFixed(0)}% Volume (${volRatio.toFixed(1)}x TB) nhưng bị lệnh ẩn danh của Tổ chức hấp thụ hoàn toàn.`
        };
        lastTrapIdx = i;
        continue;
      }
    }

    // 2. BẪY HẤP THỤ GOM (BEAR TRAP)
    if (volRatio >= 1.35 && takerRatio <= 0.42 && (i - lastTrapIdx >= 3)) {
      const isLowerWickHeavy = lowerWick >= 0.35 * range;
      const isBodySqueezed = (k.close >= k.open - 0.35 * range) && (k.close <= k.open + 0.25 * range);
      if (isLowerWickHeavy || isBodySqueezed) {
        const strength = (volRatio >= 2.0 && takerRatio <= 0.32) ? 3 : (volRatio >= 1.5 ? 2 : 1);
        result[i] = {
          index: i,
          time: new Date(k.openTime).toLocaleDateString('vi-VN') + ' ' + new Date(k.openTime).toLocaleTimeString('vi-VN'),
          type: 'BEAR_TRAP',
          price: k.low,
          takerRatio: parseFloat(takerRatio.toFixed(3)),
          volRatio: parseFloat(volRatio.toFixed(2)),
          strength,
          description: `Bẫy Hấp Thụ Gom (Bear Trap): Phe bán hoảng loạn chiếm ${((1 - takerRatio) * 100).toFixed(0)}% Volume (${volRatio.toFixed(1)}x TB) nhưng giá bị chặn rút chân bởi lệnh gom ẩn danh.`
        };
        lastTrapIdx = i;
      }
    }
  }

  return result;
}

/**
 * Vũ Khí 2: Định Vị Dấu Chân Cá Mập Qua Lệnh Lô Lớn (Whale Footprint & Block Trade Tracker)
 * Bóc tách quy mô lệnh trung bình ATS (Average Trade Size = USD / TradesCount) và Z-score
 */
export function detectWhaleBlockTrades(kl: Kline[]): (WhaleBlockTrade | null)[] {
  const n = kl.length;
  const result: (WhaleBlockTrade | null)[] = new Array(n).fill(null);
  if (n < 20) return result;

  const atsList = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    const k = kl[i];
    const qVol = k.quoteVolume ?? ((k.volume || 0) * k.close);
    const trades = k.tradesCount && k.tradesCount > 0 ? k.tradesCount : 0;
    if (trades > 0) {
      atsList[i] = qVol / trades;
    } else {
      const approxTrades = Math.max(1, Math.round((k.volume || 1) / (k.close > 100 ? 5 : 50)));
      atsList[i] = qVol / approxTrades;
    }
  }

  for (let i = 20; i < n; i++) {
    const windowStart = Math.max(0, i - 50);
    const windowLen = i - windowStart;
    let sum = 0;
    for (let j = windowStart; j < i; j++) sum += atsList[j];
    const mean = sum / windowLen;

    let varSum = 0;
    for (let j = windowStart; j < i; j++) varSum += Math.pow(atsList[j] - mean, 2);
    const sd = Math.sqrt(varSum / windowLen);

    const currAts = atsList[i];
    const effectiveSd = Math.max(sd, mean * 0.05, 1e-4);
    const zScore = (currAts - mean) / effectiveSd;

    const k = kl[i];
    const vol = k.volume || 0;
    const qVol = k.quoteVolume ?? (vol * k.close);

    if (zScore >= 2.0) {
      let takerBuy = k.takerBuyVolume;
      if (takerBuy === undefined || !Number.isFinite(takerBuy)) {
        takerBuy = k.close >= k.open ? vol * 0.6 : vol * 0.4;
      }
      const takerRatio = vol > 0 ? takerBuy / vol : 0.5;

      let action: 'WHALE_ACCUMULATION' | 'WHALE_DISTRIBUTION' | 'WHALE_NEUTRAL' = 'WHALE_NEUTRAL';
      let desc = '';

      if (takerRatio >= 0.56) {
        action = 'WHALE_ACCUMULATION';
        desc = `Cá Mập Quét Gom (Whale Accumulation): Lệnh lô lớn ATS vượt ${(zScore).toFixed(1)}σ so với trung bình, tỷ lệ mua chủ động ${(takerRatio * 100).toFixed(0)}%.`;
      } else if (takerRatio <= 0.44) {
        action = 'WHALE_DISTRIBUTION';
        desc = `Cá Mập Xả Hàng (Whale Distribution): Lệnh lô lớn ATS vượt ${(zScore).toFixed(1)}σ so với trung bình, tỷ lệ bán chủ động ${((1 - takerRatio) * 100).toFixed(0)}%.`;
      } else {
        desc = `Khối Lệnh Khủng Tổ Chức (Whale Block Trade): ATS đột biến gấp ${(currAts / (mean || 1)).toFixed(1)}x trung bình tại vùng giá nén.`;
      }

      result[i] = {
        index: i,
        time: new Date(k.openTime).toLocaleDateString('vi-VN') + ' ' + new Date(k.openTime).toLocaleTimeString('vi-VN'),
        price: k.close,
        action,
        atsUsd: parseFloat(currAts.toFixed(2)),
        atsZScore: parseFloat(zScore.toFixed(2)),
        quoteVolume: parseFloat(qVol.toFixed(2)),
        priceZone: {
          top: k.high,
          bot: k.low,
          mid: parseFloat(((k.high + k.low) / 2).toFixed(4))
        },
        description: desc
      };
    }
  }

  return result;
}

/**
 * Vũ Khí 3: Máy Quét Phân Kỳ Dòng Tiền Thật True CVD (True CVD Leading Divergence Engine)
 * Phát hiện Phân kỳ Thường & Phân kỳ Ẩn giữa Giá và Khối lượng khớp chủ động
 */
export function detectTrueCvdDivergences(kl: Kline[], cvdArr: number[]): (TrueCvdDivergence | null)[] {
  const n = kl.length;
  const result: (TrueCvdDivergence | null)[] = new Array(n).fill(null);
  if (n < 15 || cvdArr.length !== n) return result;

  const radius = 3;
  const isPivotHigh = (idx: number) => {
    if (idx < radius || idx >= n - radius) return false;
    const p = kl[idx].high;
    for (let j = idx - radius; j <= idx + radius; j++) {
      if (j < idx && kl[j].high >= p) return false;
      if (j > idx && kl[j].high > p) return false;
    }
    return true;
  };

  const isPivotLow = (idx: number) => {
    if (idx < radius || idx >= n - radius) return false;
    const p = kl[idx].low;
    for (let j = idx - radius; j <= idx + radius; j++) {
      if (j < idx && kl[j].low <= p) return false;
      if (j > idx && kl[j].low < p) return false;
    }
    return true;
  };

  const recentPivotHighs: { index: number; price: number; cvd: number }[] = [];
  const recentPivotLows: { index: number; price: number; cvd: number }[] = [];
  let lastDivIdx = -10;

  for (let i = radius; i < n; i++) {
    const pivotIdx = i - radius;

    if (isPivotHigh(pivotIdx)) {
      const curHighPrice = kl[pivotIdx].high;
      const curHighCvd = cvdArr[pivotIdx];

      for (const prev of recentPivotHighs) {
        const dist = pivotIdx - prev.index;
        const priceDiffRatio = Math.abs(curHighPrice - prev.price) / Math.max(prev.price, 1);
        if (dist >= 4 && dist <= 40 && priceDiffRatio >= 0.003 && (i - lastDivIdx >= 4)) {
          if (curHighPrice > prev.price && curHighCvd < prev.cvd) {
            result[i] = {
              index: i,
              pivotIndex: pivotIdx,
              prevIndex: prev.index,
              time: new Date(kl[i].openTime).toLocaleDateString('vi-VN') + ' ' + new Date(kl[i].openTime).toLocaleTimeString('vi-VN'),
              type: 'REGULAR_BEARISH',
              price: curHighPrice,
              prevPrice: prev.price,
              cvd: curHighCvd,
              prevCvd: prev.cvd,
              description: `Phân Kỳ Thường Âm (Bearish Divergence): Giá tạo đỉnh mới cao hơn (${curHighPrice.toFixed(1)} > ${prev.price.toFixed(1)}) nhưng Dòng tiền thật True CVD tạo đỉnh thấp hơn. Lực mua kiệt quệ, cảnh báo điều chỉnh sập đỉnh.`
            };
            lastDivIdx = i;
            break;
          } else if (curHighPrice < prev.price && curHighCvd > prev.cvd) {
            result[i] = {
              index: i,
              pivotIndex: pivotIdx,
              prevIndex: prev.index,
              time: new Date(kl[i].openTime).toLocaleDateString('vi-VN') + ' ' + new Date(kl[i].openTime).toLocaleTimeString('vi-VN'),
              type: 'HIDDEN_BEARISH',
              price: curHighPrice,
              prevPrice: prev.price,
              cvd: curHighCvd,
              prevCvd: prev.cvd,
              description: `Phân Kỳ Ẩn Âm (Hidden Bearish): Dòng tiền rướn cao nhưng không thể kéo giá vượt đỉnh cũ. Xu hướng giảm tiếp diễn.`
            };
            lastDivIdx = i;
            break;
          }
        }
      }
      recentPivotHighs.unshift({ index: pivotIdx, price: curHighPrice, cvd: curHighCvd });
      if (recentPivotHighs.length > 5) recentPivotHighs.pop();
    }

    if (isPivotLow(pivotIdx)) {
      const curLowPrice = kl[pivotIdx].low;
      const curLowCvd = cvdArr[pivotIdx];

      for (const prev of recentPivotLows) {
        const dist = pivotIdx - prev.index;
        const priceDiffRatio = Math.abs(curLowPrice - prev.price) / Math.max(prev.price, 1);
        if (dist >= 4 && dist <= 40 && priceDiffRatio >= 0.003 && (i - lastDivIdx >= 4)) {
          if (curLowPrice < prev.price && curLowCvd > prev.cvd) {
            result[i] = {
              index: i,
              pivotIndex: pivotIdx,
              prevIndex: prev.index,
              time: new Date(kl[i].openTime).toLocaleDateString('vi-VN') + ' ' + new Date(kl[i].openTime).toLocaleTimeString('vi-VN'),
              type: 'REGULAR_BULLISH',
              price: curLowPrice,
              prevPrice: prev.price,
              cvd: curLowCvd,
              prevCvd: prev.cvd,
              description: `Phân Kỳ Thường Dương (Bullish Divergence): Giá tạo đáy sâu mới (${curLowPrice.toFixed(1)} < ${prev.price.toFixed(1)}) nhưng Dòng tiền thật True CVD tạo đáy cao hơn. Dòng tiền ngầm gom hàng, cảnh báo đảo chiều tăng vọt.`
            };
            lastDivIdx = i;
            break;
          } else if (curLowPrice > prev.price && curLowCvd < prev.cvd) {
            result[i] = {
              index: i,
              pivotIndex: pivotIdx,
              prevIndex: prev.index,
              time: new Date(kl[i].openTime).toLocaleDateString('vi-VN') + ' ' + new Date(kl[i].openTime).toLocaleTimeString('vi-VN'),
              type: 'HIDDEN_BULLISH',
              price: curLowPrice,
              prevPrice: prev.price,
              cvd: curLowCvd,
              prevCvd: prev.cvd,
              description: `Phân Kỳ Ẩn Dương (Hidden Bullish): Phe bán xả cực mạnh khiến CVD cắm sâu nhưng giá vẫn trụ vững tạo đáy cao hơn. Xu hướng tăng bùng nổ tiếp diễn.`
            };
            lastDivIdx = i;
            break;
          }
        }
      }
      recentPivotLows.unshift({ index: pivotIdx, price: curLowPrice, cvd: curLowCvd });
      if (recentPivotLows.length > 5) recentPivotLows.pop();
    }
  }

  return result;
}

/**
 * Vũ Khí 4: Định Giá Quỹ Tổ Chức True-VWAP & Dải Độ Lệch Chuẩn Động (Institutional True-VWAP Standard Bands)
 * Dựa trên tỷ số QuoteVolume / BaseVolume và phương sai sigma để định vị vùng Quá Mua / Quá Bán Lượng Tử
 */
export function computeTrueVwapBands(kl: Kline[], len = 20): TrueVwapBandItem[] {
  const result: TrueVwapBandItem[] = [];
  
  for (let i = 0; i < kl.length; i++) {
    const start = Math.max(0, i - len + 1);
    const slice = kl.slice(start, i + 1);
    let cumQuoteVol = 0;
    let cumBaseVol = 0;
    const prices: number[] = [];

    for (const k of slice) {
      const vol = k.volume || 0;
      const qVol = (k.quoteVolume !== undefined && Number.isFinite(k.quoteVolume))
        ? k.quoteVolume
        : ((k.high + k.low + k.close) / 3) * vol;

      cumQuoteVol += qVol;
      cumBaseVol += vol;
      prices.push(k.close);
    }

    const vwap = cumBaseVol > 0 ? cumQuoteVol / cumBaseVol : kl[i].close;
    const sd = stdev(prices);

    const upper1 = vwap + (1.0 * sd);
    const lower1 = vwap - (1.0 * sd);
    const upper2 = vwap + (2.0 * sd);
    const lower2 = vwap - (2.0 * sd);
    const upper3 = vwap + (3.0 * sd);
    const lower3 = vwap - (3.0 * sd);

    const close = kl[i].close;
    result.push({
      vwap: parseFloat(vwap.toFixed(4)),
      upper1: parseFloat(upper1.toFixed(4)),
      lower1: parseFloat(lower1.toFixed(4)),
      upper2: parseFloat(upper2.toFixed(4)),
      lower2: parseFloat(lower2.toFixed(4)),
      upper3: parseFloat(upper3.toFixed(4)),
      lower3: parseFloat(lower3.toFixed(4)),
      isOverextendedUp: close >= upper2,
      isOverextendedDown: close <= lower2,
    });
  }

  return result;
}
