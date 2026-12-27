import { detectAbsorptionTraps, detectWhaleBlockTrades } from './superIndicatorMath';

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

export interface TachyonResult {
  cumForce: number;
  cumPercent: number;
  targetPrice: number;
  smartVolWeight: number;
}

export interface TachyonSeriesData {
  time?: number;
  price: number;
  cumForce: number;
  smartVol: number;
}

export interface TachyonRealtimeAnalytics {
  series: TachyonSeriesData[];
  price: number;
  change24h: number;
  cumForce: number;
  cumPercent: number;
  smartVolWeight: number;
  targetPrice: number;
  targetUpside: number;

  // Ma trận đa khung thời gian Sóng Dòng Tiền (13 / 26 / 144)
  isFastUp: boolean;
  isBasisUp: boolean;
  isMtfUp: boolean;
  erFast: number;
  erBasis: number;
  erMtf: number;

  // Chu kỳ dòng tiền đa khung thời gian
  flow1w: number;
  flow1m: number;
  flow3m: number;
  flowT1: number;
  flowT2: number;
  smartMoneyInflow: number;

  // Cảnh báo bẫy dòng tiền
  hasAlert: boolean;
  alertType?: "FAKE_BREAKOUT" | "BULLISH_DIVERGENCE" | "NONE";
  alertMessage?: string;

  // Lõi Định Lượng Lượng Tử (Quantum Order Flow Additions)
  whaleStatus?: { action: 'WHALE_ACCUMULATION' | 'WHALE_DISTRIBUTION' | 'WHALE_NEUTRAL'; atsZScore: number; desc: string };
  absorptionStatus?: { type: 'BULL_TRAP' | 'BEAR_TRAP'; desc: string };
}

/**
 * Tính toán toàn diện hệ thống Định Lượng Dòng Tiền Chủ Động Tachyon DNA
 * Thực thi trực tiếp trên tập nến Realtime với độ phức tạp tối ưu O(N)
 */
export function calculateTachyonAnalytics(
  klines: Kline[],
  timeframe: string = "4h",
  forcePeriod: number = 21,
  accelPeriod: number = 14
): TachyonRealtimeAnalytics | null {
  if (!klines || klines.length < Math.max(forcePeriod, accelPeriod) + 2) {
    return null;
  }

  const n = klines.length;
  const volumes = klines.map(k => Number(k.volume) || 0);

  // 1. Tính toán SMA Khối lượng với sliding window O(N)
  const volSmaArray = new Float64Array(n);
  let volWindowSum = 0;
  for (let i = 0; i < n; i++) {
    volWindowSum += volumes[i];
    if (i >= forcePeriod) {
      volWindowSum -= volumes[i - forcePeriod];
      volSmaArray[i] = volWindowSum / forcePeriod;
    } else {
      volSmaArray[i] = volWindowSum / (i + 1);
    }
  }

  // 2. Tính True Force, True Range & Smart Volume cho từng nến
  const rawForces = new Float64Array(n);
  const rawRanges = new Float64Array(n);
  const smartVols = new Float64Array(n);

  for (let i = 1; i < n; i++) {
    const curr = klines[i];
    const prev = klines[i - 1];

    const trueHigh = Math.max(curr.high, prev.close);
    const trueLow = Math.min(curr.low, prev.close);
    const trueRange = Math.max(trueHigh - trueLow, 1e-10);
    const trueForce = (2 * curr.close) - trueHigh - trueLow;

    const avgVol = volSmaArray[i - 1] > 0 ? volSmaArray[i - 1] : 1;
    const rVol = curr.volume / avgVol;
    const smartVolWeight = Math.max(Math.min(rVol, 3.0), 0.5);

    rawForces[i] = trueForce * smartVolWeight;
    rawRanges[i] = trueRange * smartVolWeight;
    smartVols[i] = smartVolWeight;
  }

  // 3. Tính toán Rolling Force (Cửa sổ trượt forcePeriod) cho từng nến của Biểu đồ ECharts
  // Điều này đảm bảo nến cuối cùng có Lực Gom TRÙNG KHỚP 100% với Vector 1 của Hội Đồng AI
  const series: TachyonSeriesData[] = [];
  let rollingForceSum = 0;

  for (let i = forcePeriod; i < n; i++) {
    if (i === forcePeriod) {
      rollingForceSum = 0;
      for (let j = i - forcePeriod + 1; j <= i; j++) {
        rollingForceSum += rawForces[j];
      }
    } else {
      rollingForceSum += rawForces[i] - rawForces[i - forcePeriod];
    }

    const k = klines[i];
    series.push({
      time: k.time || k.openTime,
      price: k.close,
      cumForce: rollingForceSum,
      smartVol: smartVols[i]
    });
  }

  // 4. Vector 1 & 2: Lực Chủ Động (cumForce) & Gia Tốc Dòng Tiền (cumPercent) tại nến mới nhất
  const lastIndex = n - 1;
  const lastClose = klines[lastIndex].close;
  const currentCumForce = rollingForceSum;

  let lastCumRange = 0;
  for (let j = lastIndex - forcePeriod + 1; j <= lastIndex; j++) {
    lastCumRange += rawRanges[j];
  }
  const currentCumPercent = lastCumRange > 0 ? (currentCumForce / lastCumRange) * 100 : 0;
  const currentSmartVol = smartVols[lastIndex] || 1;

  // 5. Vector 4: Định Giá Sức Bơm Tachyon Target Price & Dư Địa Mục Tiêu
  let absForcesSum = 0;
  let priceStepsSum = 0;
  for (let i = lastIndex - accelPeriod + 1; i <= lastIndex; i++) {
    absForcesSum += Math.abs(rawForces[i]);
    priceStepsSum += Math.abs(klines[i].close - klines[i - 1].close);
  }
  const avgBurnRate = absForcesSum / accelPeriod || 1e-10;
  const avgPriceStep = priceStepsSum / accelPeriod || 0;
  const rawBars = Math.abs(currentCumForce) / avgBurnRate;
  const intBars = Math.min(Math.max(Math.round(rawBars), 1), 15);
  const projectedDistance = intBars * avgPriceStep;

  const currentTargetPrice = currentCumForce >= 0 
    ? lastClose + projectedDistance 
    : Math.max(0, lastClose - projectedDistance);

  const targetUpside = lastClose > 0 
    ? ((currentTargetPrice - lastClose) / lastClose) * 100 
    : 0;

  // 6. Tính toán Ma Trận Đa Khung Thời Gian Sóng Dòng Tiền (Fast 13 / Basis 26 / Macro 144)
  const computeEfficiency = (period: number) => {
    const actualPeriod = Math.min(period, n - 1);
    if (actualPeriod <= 0) return { isUp: false, er: 0 };
    const netChange = lastClose - klines[lastIndex - actualPeriod].close;
    let path = 0;
    for (let i = lastIndex - actualPeriod + 1; i <= lastIndex; i++) {
      path += Math.abs(klines[i].close - klines[i - 1].close);
    }
    const er = path > 0 ? (Math.abs(netChange) / path) * 100 : 0;
    return { isUp: netChange >= 0, er };
  };

  const fast13 = computeEfficiency(13);
  const basis26 = computeEfficiency(26);
  const mtf144 = computeEfficiency(144);

  // 7. Tính toán Ma Trận Chu Kỳ Dòng Tiền Tích Lũy (1W, 1M, 3M, T-1, T-2, Smart Money Inflow)
  // Xác định số lượng nến tương ứng với 1 ngày dựa trên khung thời gian
  let barsPerDay = 6; // Mặc định khung 4H: 24 / 4 = 6 nến
  const tfLower = timeframe.toLowerCase();
  if (tfLower.includes("1h")) barsPerDay = 24;
  else if (tfLower.includes("4h")) barsPerDay = 6;
  else if (tfLower.includes("1d") || tfLower.includes("1ngay")) barsPerDay = 1;
  else if (tfLower.includes("1w") || tfLower.includes("1tuan")) barsPerDay = 1 / 7;

  const bars1Day = Math.max(1, Math.round(barsPerDay));
  const bars1Week = Math.max(2, Math.round(7 * barsPerDay));
  const bars1Month = Math.max(5, Math.round(30 * barsPerDay));
  const bars3Months = Math.max(10, Math.round(90 * barsPerDay));

  // Hàm tính tổng Lực nén trong cửa sổ lùi
  const sumForceRange = (startOffsetBars: number, endOffsetBars: number) => {
    const startIdx = Math.max(1, lastIndex - startOffsetBars);
    const endIdx = Math.max(1, lastIndex - endOffsetBars);
    let sum = 0;
    for (let i = startIdx; i <= endIdx; i++) {
      sum += rawForces[i];
    }
    return sum;
  };

  const flow1w = sumForceRange(bars1Week, 0);
  const flow1m = sumForceRange(bars1Month, 0);
  const flow3m = sumForceRange(bars3Months, 0);

  // Phiên hôm qua (T-1) và hôm kia (T-2)
  const flowT1 = sumForceRange(bars1Day * 2, bars1Day);
  const flowT2 = sumForceRange(bars1Day * 3, bars1Day * 2);

  // Smart Money Inflow: Lực nén được dẫn dắt bởi Khối Lượng Đột Biến (Smart Vol >= 1.25) trong 1 tuần
  let smartMoneyInflow = 0;
  const smartStartIdx = Math.max(1, lastIndex - bars1Week);
  for (let i = smartStartIdx; i <= lastIndex; i++) {
    if (smartVols[i] >= 1.25) {
      smartMoneyInflow += rawForces[i];
    }
  }

  // 8. Tỷ lệ Thay Đổi 24h (% Change 24h)
  const price24hIdx = Math.max(0, lastIndex - bars1Day);
  const price24hAgo = klines[price24hIdx].close || lastClose;
  const change24h = price24hAgo > 0 ? ((lastClose - price24hAgo) / price24hAgo) * 100 : 0;

  // 9. Cảnh báo Bẫy Dòng Tiền (Fake Breakout / Bullish Divergence)
  let hasAlert = false;
  let alertType: "FAKE_BREAKOUT" | "BULLISH_DIVERGENCE" | "NONE" = "NONE";
  let alertMessage = "";

  // Tích hợp Lõi Lượng Tử: Bẫy Hấp Thụ & Dấu Chân Cá Mập
  const traps = detectAbsorptionTraps(klines as any);
  const whales = detectWhaleBlockTrades(klines as any);

  let whaleStatus: TachyonRealtimeAnalytics['whaleStatus'] = undefined;
  for (let j = n - 1; j >= Math.max(0, n - 8); j--) {
    if (whales[j]) {
      whaleStatus = {
        action: whales[j]!.action,
        atsZScore: whales[j]!.atsZScore,
        desc: whales[j]!.description
      };
      break;
    }
  }

  let absorptionStatus: TachyonRealtimeAnalytics['absorptionStatus'] = undefined;
  for (let j = n - 1; j >= Math.max(0, n - 8); j--) {
    if (traps[j]) {
      absorptionStatus = {
        type: traps[j]!.type,
        desc: traps[j]!.description
      };
      break;
    }
  }

  if (absorptionStatus?.type === 'BULL_TRAP') {
    hasAlert = true;
    alertType = "FAKE_BREAKOUT";
    alertMessage = absorptionStatus.desc;
  } else if (absorptionStatus?.type === 'BEAR_TRAP') {
    hasAlert = true;
    alertType = "BULLISH_DIVERGENCE";
    alertMessage = absorptionStatus.desc;
  } else if (change24h > 1.5 && currentCumForce < -10) {
    hasAlert = true;
    alertType = "FAKE_BREAKOUT";
    alertMessage = `Cảnh báo Bẫy Thanh Khoản (Fake Breakout)! Giá đang tăng (+${change24h.toFixed(1)}%) nhưng Lực nén Tachyon âm (${currentCumForce.toFixed(2)}). Phân kỳ đỉnh nghiêm trọng, đề phòng giật sập rũ bỏ!`;
  } else if (change24h < -1.5 && currentCumForce > 10) {
    hasAlert = true;
    alertType = "BULLISH_DIVERGENCE";
    alertMessage = `Phát hiện Phân Kỳ Dương Đáy! Giá đang điều chỉnh (${change24h.toFixed(1)}%) nhưng dòng tiền cá mập đang âm thầm gom ròng (+${currentCumForce.toFixed(2)}). Vùng tích lũy chiến lược!`;
  }

  return {
    series,
    price: lastClose,
    change24h,
    cumForce: currentCumForce,
    cumPercent: currentCumPercent,
    smartVolWeight: currentSmartVol,
    targetPrice: currentTargetPrice,
    targetUpside,
    isFastUp: fast13.isUp,
    isBasisUp: basis26.isUp,
    isMtfUp: mtf144.isUp,
    erFast: fast13.er,
    erBasis: basis26.er,
    erMtf: mtf144.er,
    flow1w,
    flow1m,
    flow3m,
    flowT1,
    flowT2,
    smartMoneyInflow,
    hasAlert,
    alertType,
    alertMessage,
    whaleStatus,
    absorptionStatus
  };
}

/**
 * Giữ nguyên hàm cũ để đảm bảo khả năng tương thích ngược hoàn hảo
 */
export function calculateTachyonSeries(klines: Kline[], forcePeriod = 21, accelPeriod = 14): TachyonSeriesData[] {
  const analytics = calculateTachyonAnalytics(klines, "4h", forcePeriod, accelPeriod);
  return analytics ? analytics.series : [];
}
