import { runQuantumKineticFractal30 } from "../../src/core/chronoFractalEngine";
import type { Kline } from "../../src/core/marketEngine";
import { getLiquidation } from "../../src/core/orderRisk";
import { computeStopHuntZones1h, type StopHuntZone } from "./multiTimeframeEngine";
import {
  computeCVDHistorical,
  computePredictiveRadar,
  computeTrueVwapBands,
  detectAbsorptionTraps,
  detectTrueCvdDivergences,
  detectWhaleBlockTrades,
} from "../../src/core/superIndicatorMath";
import { calculateTachyonAnalytics } from "../../src/core/tachyon";
import { computeBasis26Series, computeMtf144Series, computeWaveStructurePro } from "../../src/core/wave-structure";
import type { RingBufferCandle } from "../core/ringBuffer";
import type { SymbolExchangeSpec } from "../market/binanceFapi";

export type SingleAssetInterval = "15m" | "1h" | "4h" | "1d";

export interface ChartAiVerdict {
  tone: "BULLISH" | "BEARISH" | "NEUTRAL" | "CAUTION";
  headline: string;
  detail: string;
}

export interface CvdMarkerPoint {
  barIndex: number;
  kind: "WHALE_BUY" | "WHALE_SELL" | "BULL_TRAP" | "BEAR_TRAP" | "CVD_DIV_BULL" | "CVD_DIV_BEAR";
  label: string;
}

export interface SingleAssetAnalysisBundle {
  symbol: string;
  interval: SingleAssetInterval;
  analyzedAt: number;
  marketInfo: {
    lastPrice: number;
    change24hPct: number;
    quoteVolume24h: number;
    fundingRatePct: number | null;
    openInterestUsd: number | null;
    minNotional: number;
    stepSize: number;
    tickSize: number;
    minQty: number;
  };
  chart1Chrono: {
    bias: "LONG" | "SHORT" | "NEUTRAL";
    probability: number;
    expectedReturnPct: number;
    pocPrice: number;
    vahPrice: number;
    valPrice: number;
    waveBasisMtf?: number;
    basis26: number[];
    volMa26: number[];
    historyBars: Array<{ openTime: number; open: number; high: number; low: number; close: number; volume: number }>;
    projectedBars: Array<{
      openTime: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      highBand?: number;
      lowBand?: number;
    }>;
    aiVerdict: ChartAiVerdict;
  };
  chart2WaveVwap: {
    bars: Array<{ openTime: number; open: number; high: number; low: number; close: number }>;
    vwap: number[];
    upper1: number[];
    lower1: number[];
    upper2: number[];
    lower2: number[];
    basis26: number[];
    mtf144: number[];
    waveFastUp: boolean;
    waveBasisUp: boolean;
    waveMtfUp: boolean;
    masterIndex: number;
    waveStatus: string;
    aiVerdict: ChartAiVerdict;
  };
  chart3CvdWhale: {
    bars: Array<{ openTime: number; open: number; high: number; low: number; close: number }>;
    cvdSeries: number[];
    markers: CvdMarkerPoint[];
    aiVerdict: ChartAiVerdict;
  };
  chart4Tachyon: {
    bars: Array<{ openTime: number; open: number; high: number; low: number; close: number }>;
    cumForceSeries: number[];
    cumForceNow: number;
    targetPrice: number;
    targetUpside: number;
    radarScore: number;
    aiVerdict: ChartAiVerdict;
  };
  chiefVerdict: {
    direction: "LONG" | "SHORT" | "NEUTRAL";
    bullishVotes: number;
    bearishVotes: number;
    multiTfSummary: {
      d1Bias: "LONG" | "SHORT" | "NEUTRAL";
      h1Bias: "LONG" | "SHORT" | "NEUTRAL";
      m5Bias: "LONG" | "SHORT" | "NEUTRAL";
      alignmentNote: string;
    };
    headline: string;
    summary: string;
    suggestedPlan: {
      side: "LONG" | "SHORT";
      entryPrice: number;
      stopLoss: number;
      takeProfit1: number;
      takeProfit3: number;
      safeLeverage: number;
      riskRewardRatio: number;
    };
  };
}

function toKlines(bars: RingBufferCandle[]): Kline[] {
  return bars.map((b) => ({
    openTime: b.openTime,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    closeTime: b.closeTime,
    quoteVolume: b.quoteVolume,
    tradesCount: b.tradesCount,
    takerBuyVolume: b.takerBuyVolume,
    takerBuyQuoteVolume: b.takerBuyQuoteVolume,
  }));
}

function roundP(val: number, refPrice: number): number {
  if (!Number.isFinite(val)) return 0;
  if (refPrice >= 1000) return Math.round(val * 10) / 10;
  if (refPrice >= 10) return Math.round(val * 1000) / 1000;
  if (refPrice >= 0.1) return Math.round(val * 10000) / 10000;
  return Number(val.toPrecision(5));
}

function quickBias(
  bars: RingBufferCandle[],
  thresholdPct: number,
  timeframe: "1d" | "1h" | "5m",
  htfRaw?: RingBufferCandle[]
): "LONG" | "SHORT" | "NEUTRAL" {
  if (bars.length < 120) return "NEUTRAL";
  const htfBars = htfRaw && htfRaw.length >= 25 ? toKlines(htfRaw) : undefined;
  const res = runQuantumKineticFractal30(toKlines(bars), {
    futureBarsCount: 30,
    isCrypto: true,
    timeframe,
    htfBars,
    lookbackHistory: bars.length
  });
  if (res.isLowConfidence) return "NEUTRAL";
  const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
  const ret = dom?.expectedReturnPct ?? 0;
  if (ret >= thresholdPct) return "LONG";
  if (ret <= -thresholdPct) return "SHORT";
  return "NEUTRAL";
}

function computeEmaLast(bars: Array<{ close: number }>, period: number): number | null {
  if (!bars || bars.length < period) return null;
  const k = 2 / (period + 1);
  let ema = bars.slice(0, period).reduce((s, b) => s + b.close, 0) / period;
  for (let i = period; i < bars.length; i++) {
    ema = bars[i].close * k + ema * (1 - k);
  }
  return ema;
}

export function analyzeSingleAsset(params: {
  symbol: string;
  interval: SingleAssetInterval;
  mainBars: RingBufferCandle[];
  d1Bars?: RingBufferCandle[];
  h1Bars?: RingBufferCandle[];
  m5Bars?: RingBufferCandle[];
  lastPrice: number;
  change24hPct: number;
  quoteVolume24h: number;
  fundingRatePct: number | null;
  openInterestUsd: number | null;
  spec?: SymbolExchangeSpec;
}): SingleAssetAnalysisBundle | null {
  if (params.mainBars.length < 60) return null;

  const kl = toKlines(params.mainBars);
  const curPrice = params.lastPrice > 0 ? params.lastPrice : kl[kl.length - 1].close;
  const displayCount = 55;
  const displayKl = kl.slice(-displayCount);
  const lookbackKl = kl.slice(0, Math.max(0, kl.length - displayKl.length));
  const offset = kl.length - displayKl.length;

  // --- BIỂU ĐỒ 1: ChronoFractal 30 Nến + POC ---
  const htfRaw =
    params.interval === "15m"
      ? params.h1Bars
      : params.interval === "1h" || params.interval === "4h"
      ? params.d1Bars
      : undefined;
  const htfBars = htfRaw && htfRaw.length >= 25 ? toKlines(htfRaw) : undefined;
  const chrono =
    kl.length >= 120
      ? runQuantumKineticFractal30(kl, { futureBarsCount: 30, isCrypto: true, timeframe: params.interval, htfBars, lookbackHistory: kl.length })
      : null;
  const dom = chrono ? chrono.scenarios.find((s) => s.id === "DOMINANT") ?? chrono.scenarios[0] : null;
  const expectedRet = dom?.expectedReturnPct ?? 0;
  const prob = dom?.probability ?? 0;
  const retThreshold = params.interval === "1d" ? 1.5 : params.interval === "4h" ? 1.3 : params.interval === "1h" ? 1.0 : 0.45;
  const bias1: "LONG" | "SHORT" | "NEUTRAL" =
    !chrono || chrono.isLowConfidence
      ? "NEUTRAL"
      : expectedRet >= retThreshold
      ? "LONG"
      : expectedRet <= -retThreshold
      ? "SHORT"
      : "NEUTRAL";

  const projectedBars = (dom?.bars ?? []).map((b) => ({
    openTime: b.openTime ?? 0,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    highBand: b.highBand,
    lowBand: b.lowBand,
  }));

  const allDisplayForBasis = [
    ...displayKl,
    ...projectedBars.map((b) => ({ ...b })),
  ];
  const basis26Full = computeBasis26Series(allDisplayForBasis, lookbackKl);

  const fullVols = [...kl.map((b) => b.volume), ...projectedBars.map((b) => b.volume)];
  const volMa26: number[] = [];
  for (let i = offset; i < fullVols.length; i++) {
    const start = Math.max(0, i - 25);
    let sum = 0;
    for (let j = start; j <= i; j++) sum += fullVols[j];
    volMa26.push(sum / (i - start + 1));
  }

  const pocPrice = chrono?.pocPrice ?? curPrice;
  const chronoVerdict: ChartAiVerdict =
    bias1 === "LONG"
      ? {
          tone: "BULLISH",
          headline: `Dự phóng ${params.interval.toUpperCase()} thiên HƯỚNG TĂNG (${prob}% | +${expectedRet}%)`,
          detail: `Giá ${curPrice >= pocPrice ? "nằm trên" : "đang tiến về"} POC (${roundP(pocPrice, curPrice)}). Mây dự phóng 30 nến hướng lên.`,
        }
      : bias1 === "SHORT"
      ? {
          tone: "BEARISH",
          headline: `Dự phóng ${params.interval.toUpperCase()} thiên HƯỚNG GIẢM (${prob}% | ${expectedRet}%)`,
          detail: `Áp lực phân phối dưới vùng POC (${roundP(pocPrice, curPrice)}). Tránh bắt đáy ngược mây dự phóng.`,
        }
      : {
          tone: "NEUTRAL",
          headline: `Dự phóng ${params.interval.toUpperCase()} đi ngang / phân hóa`,
          detail: chrono?.safetyReason ?? "Biên độ dự kiến hẹp, chưa đủ độ đồng thuận mở sóng mới.",
        };

  // --- BIỂU ĐỒ 2: Wave Structure Pro (13/26/144) & True VWAP Bands ---
  const vwapAll = computeTrueVwapBands(kl, 20);
  const vwapSlice = vwapAll.slice(-displayCount);
  const wave = computeWaveStructurePro(kl, true);
  const lastVwap = vwapSlice[vwapSlice.length - 1];
  const waveDirBull = wave.isFastUp && wave.isBasisUp;
  const waveDirBear = !wave.isFastUp && !wave.isBasisUp;
  const waveVerdict: ChartAiVerdict = lastVwap?.isOverextendedUp
    ? {
        tone: "CAUTION",
        headline: `Giá giãn quá xa phía trên VWAP (${roundP(lastVwap.vwap, curPrice)})`,
        detail: `Sóng ${wave.status} (Master ${wave.master_index.toFixed(0)} điểm), nhưng đang chạm biên trên VWAP — hạn chế mua đuổi.`,
      }
    : lastVwap?.isOverextendedDown
    ? {
        tone: "CAUTION",
        headline: `Giá giãn sâu dưới biên VWAP (${roundP(lastVwap.vwap, curPrice)})`,
        detail: `Sóng ${wave.status}, giá rơi quá dải dưới — dễ có nhịp hồi kỹ thuật về VWAP.`,
      }
    : waveDirBull
    ? {
        tone: "BULLISH",
        headline: `Cấu trúc sóng TĂNG đồng thuận (13 & 26 hướng lên)`,
        detail: `Giá bám tốt quanh trục VWAP ${roundP(lastVwap?.vwap ?? curPrice, curPrice)}, trục MTF 144 ${wave.isMtfUp ? "đồng pha tăng" : "đang tạo đáy"}.`,
      }
    : waveDirBear
    ? {
        tone: "BEARISH",
        headline: `Cấu trúc sóng GIẢM đồng thuận (13 & 26 hướng xuống)`,
        detail: `Áp lực đè dưới trục VWAP ${roundP(lastVwap?.vwap ?? curPrice, curPrice)}, trục MTF 144 ${wave.isMtfUp ? "còn giữ nhịp" : "suy yếu đồng loạt"}.`,
      }
    : {
        tone: "NEUTRAL",
        headline: `Sóng đan xen chưa rõ xu hướng (${wave.status})`,
        detail: `Fast 13 và Basis 26 đang giằng co quanh VWAP ${roundP(lastVwap?.vwap ?? curPrice, curPrice)}.`,
      };

  // --- BIỂU ĐỒ 3: True CVD & Dấu chân Cá mập / Bẫy Thanh khoản ---
  const cvdAll = computeCVDHistorical(kl);
  const cvdSeries = cvdAll.slice(-displayCount);
  const whales = detectWhaleBlockTrades(kl);
  const traps = detectAbsorptionTraps(kl);
  const divs = detectTrueCvdDivergences(kl, cvdAll);

  const markers: CvdMarkerPoint[] = [];
  for (let i = offset; i < kl.length; i++) {
    const idx = i - offset;
    if (whales[i]?.action === "WHALE_ACCUMULATION") {
      markers.push({ barIndex: idx, kind: "WHALE_BUY", label: "Cá mập Gom" });
    } else if (whales[i]?.action === "WHALE_DISTRIBUTION") {
      markers.push({ barIndex: idx, kind: "WHALE_SELL", label: "Cá mập Xả" });
    }
    if (traps[i]?.type === "BEAR_TRAP") {
      markers.push({ barIndex: idx, kind: "BEAR_TRAP", label: "Bear Trap (Hấp thụ)" });
    } else if (traps[i]?.type === "BULL_TRAP") {
      markers.push({ barIndex: idx, kind: "BULL_TRAP", label: "Bull Trap (Úp bô)" });
    }
    if (divs[i]) {
      const isBull = divs[i]!.type.includes("BULLISH");
      markers.push({
        barIndex: idx,
        kind: isBull ? "CVD_DIV_BULL" : "CVD_DIV_BEAR",
        label: isBull ? "Phân kỳ CVD (+)" : "Phân kỳ CVD (-)",
      });
    }
  }

  const cvdSlopeUp = cvdSeries.length >= 6 && cvdSeries[cvdSeries.length - 1] > cvdSeries[cvdSeries.length - 6];
  const recentMarkers = markers.filter((m) => m.barIndex >= displayCount - 10);
  const hasBullFlow = recentMarkers.some((m) => m.kind === "WHALE_BUY" || m.kind === "BEAR_TRAP" || m.kind === "CVD_DIV_BULL");
  const hasBearFlow = recentMarkers.some((m) => m.kind === "WHALE_SELL" || m.kind === "BULL_TRAP" || m.kind === "CVD_DIV_BEAR");

  const cvdVerdict: ChartAiVerdict =
    hasBullFlow && !hasBearFlow
      ? {
          tone: "BULLISH",
          headline: `Dòng tiền Cá mập GOM NGẦM / Hấp thụ đáy`,
          detail: `Ghi nhận ${recentMarkers.filter((m) => m.kind === "WHALE_BUY" || m.kind === "BEAR_TRAP" || m.kind === "CVD_DIV_BULL").map((m) => m.label).join(", ")} trong 10 nến gần nhất.`,
        }
      : hasBearFlow && !hasBullFlow
      ? {
          tone: "BEARISH",
          headline: `Cảnh báo Cá mập XẢ NGẦM / Bull Trap`,
          detail: `Ghi nhận ${recentMarkers.filter((m) => m.kind === "WHALE_SELL" || m.kind === "BULL_TRAP" || m.kind === "CVD_DIV_BEAR").map((m) => m.label).join(", ")} — đề phòng quét giảm.`,
        }
      : {
          tone: cvdSlopeUp ? "BULLISH" : "BEARISH",
          headline: `CVD 6 nến gần nhất đang ${cvdSlopeUp ? "dốc LÊN (Mua chủ động)" : "dốc XUỐNG (Bán chủ động)"}`,
          detail: `Không có bẫy thanh khoản cực đoan mới; dòng tiền đi theo quán tính thị trường.`,
        };

  // --- BIỂU ĐỒ 4: Tachyon CumForce & Predictive Radar ---
  const tachyon = calculateTachyonAnalytics(kl, params.interval);
  const radar = computePredictiveRadar(kl);
  const cumForceSeries = (tachyon?.series ?? []).slice(-displayCount).map((s) => s.cumForce);
  while (cumForceSeries.length < displayKl.length) cumForceSeries.unshift(0);
  const cumForceNow = tachyon?.cumForce ?? 0;
  const radarScore = radar[radar.length - 1]?.radarScore ?? 0;

  const tachyonVerdict: ChartAiVerdict = tachyon?.hasAlert
    ? {
        tone: tachyon.alertType === "BULLISH_DIVERGENCE" ? "BULLISH" : "BEARISH",
        headline: tachyon.alertType === "BULLISH_DIVERGENCE" ? "Tachyon: Phân kỳ Dương Đáy" : "Tachyon: Cảnh báo Bẫy Thanh Khoản",
        detail: tachyon.alertMessage ?? "",
      }
    : cumForceNow > 5
    ? {
        tone: "BULLISH",
        headline: `Lực nén Tachyon DƯƠNG (+${cumForceNow.toFixed(1)})`,
        detail: `Mục tiêu lực nén hướng tới ${roundP(tachyon?.targetPrice ?? curPrice, curPrice)} (+${(tachyon?.targetUpside ?? 0).toFixed(2)}%).`,
      }
    : cumForceNow < -5
    ? {
        tone: "BEARISH",
        headline: `Lực nén Tachyon ÂM (${cumForceNow.toFixed(1)})`,
        detail: `Áp lực bán chủ động đang nén xuống vùng ${roundP(tachyon?.targetPrice ?? curPrice, curPrice)}.`,
      }
    : {
        tone: "NEUTRAL",
        headline: `Lực nén Tachyon trung tính (${cumForceNow.toFixed(1)})`,
        detail: `Động lượng đang tích lũy cân bằng, chờ cú nổ khối lượng xác nhận.`,
      };

  // --- AI TỔNG HỢP CHUNG & ĐỀ XUẤT THAM KHẢO ---
  const verdicts = [chronoVerdict, waveVerdict, cvdVerdict, tachyonVerdict];
  const bullishVotes = verdicts.filter((v) => v.tone === "BULLISH").length;
  const bearishVotes = verdicts.filter((v) => v.tone === "BEARISH").length;

  const d1Bias = params.d1Bars ? quickBias(params.d1Bars, 1.5, "1d") : "NEUTRAL";
  const h1Bias = params.h1Bars ? quickBias(params.h1Bars, 1.2, "1h", params.d1Bars) : "NEUTRAL";
  const m5Bias = params.m5Bars ? quickBias(params.m5Bars, 0.35, "5m", params.h1Bars) : "NEUTRAL";

  let chiefDir: "LONG" | "SHORT" | "NEUTRAL" = "NEUTRAL";
  if (bullishVotes >= 3 && bearishVotes === 0) chiefDir = "LONG";
  else if (bearishVotes >= 3 && bullishVotes === 0) chiefDir = "SHORT";
  else if (bullishVotes >= 2 && bias1 === "LONG") chiefDir = "LONG";
  else if (bearishVotes >= 2 && bias1 === "SHORT") chiefDir = "SHORT";

  const d1Ema20 = params.d1Bars ? computeEmaLast(params.d1Bars, 20) : null;
  const d1LastClose = params.d1Bars && params.d1Bars.length > 0 ? params.d1Bars[params.d1Bars.length - 1].close : null;
  const d1EmaTrend: "LONG" | "SHORT" | "NEUTRAL" =
    d1Ema20 !== null && d1LastClose !== null
      ? d1LastClose > d1Ema20
        ? "LONG"
        : d1LastClose < d1Ema20
        ? "SHORT"
        : "NEUTRAL"
      : "NEUTRAL";

  const consensusRatio = chrono?.consensusRatio;
  const consensusPct = consensusRatio !== undefined ? Math.round(consensusRatio * 100) : null;
  const consensusOk = consensusRatio === undefined || consensusRatio >= 0.72;
  const d1EmaAligned = chiefDir === "NEUTRAL" || d1EmaTrend === "NEUTRAL" || d1EmaTrend === chiefDir;
  const probOk = prob >= 75;
  const tripleWaveAligned =
    chiefDir === "LONG"
      ? wave.isFastUp && wave.isBasisUp && wave.isMtfUp
      : chiefDir === "SHORT"
      ? !wave.isFastUp && !wave.isBasisUp && !wave.isMtfUp
      : false;

  const isSuperQualified =
    chiefDir !== "NEUTRAL" && d1EmaAligned && tripleWaveAligned && (consensusRatio ?? 0) >= 0.75 && prob >= 78;
  const isGoldenStep1 = chiefDir !== "NEUTRAL" && d1EmaAligned && consensusOk && probOk;

  const step1FailReasons: string[] = [];
  if (!d1EmaAligned) step1FailReasons.push(`Ngược EMA20 1D (1D đang ${d1EmaTrend})`);
  if (!consensusOk && consensusPct !== null) step1FailReasons.push(`Đồng thuận Ký ức ${consensusPct}% < 72%`);
  if (!probOk) step1FailReasons.push(`Xác suất ${prob}% < 75%`);

  const alignNote =
    chiefDir === "NEUTRAL"
      ? `Đa khung (1D: ${d1Bias}, 1H: ${h1Bias}, 5M: ${m5Bias}) đang phân hóa — ưu tiên quan sát.`
      : isSuperQualified
      ? `[SIÊU KÈO x1.5] Đạt chuẩn Bước 1 & TripleWave (Đồng thuận EMA20 1D, Ký ức ${consensusPct ?? prob}%, Xác suất ${prob}%).`
      : isGoldenStep1
      ? `[ĐẠT CHUẨN KÈO VÀNG BƯỚC 1] Đa khung (1D: ${d1Bias}, 1H: ${h1Bias}, 5M: ${m5Bias}) hỗ trợ tốt cho ${chiefDir}.`
      : `[CHỈ THAM KHẢO ĐÁNH TAY] Kịch bản kỹ thuật thiên ${chiefDir}, nhưng chưa đạt chuẩn Kèo Vàng Auto (${step1FailReasons.join("; ")}).`;

  const atr = chrono?.atrNow || curPrice * 0.015;
  const side: "LONG" | "SHORT" = chiefDir === "SHORT" ? "SHORT" : "LONG";
  const isLong = side === "LONG";
  let slDist = Math.max(curPrice * 0.015, atr * 1.8);
  let stopLossRaw = isLong ? curPrice - slDist : curPrice + slDist;

  // Đồng bộ lớp bảo vệ Liq Shield (né vùng quét râu Pivot ±0.5%–1.5%)
  const stopHunt = computeStopHuntZones1h(displayKl, atr);
  let liqShieldNote = "";
  if (chiefDir !== "NEUTRAL" && stopHunt.activeZones.length > 0 && curPrice > 0) {
    const riskWalls = stopHunt.activeZones.filter((z) =>
      isLong ? z.direction === "LONG" && z.priceTop <= curPrice : z.direction === "SHORT" && z.priceBottom >= curPrice
    );
    let nearestWall: StopHuntZone | null = null;
    let minWallDist = Infinity;
    for (const w of riskWalls) {
      const edge = isLong ? w.priceBottom : w.priceTop;
      const dist = Math.abs(stopLossRaw - edge) / curPrice;
      if (dist < minWallDist) {
        minWallDist = dist;
        nearestWall = w;
      }
    }
    if (nearestWall) {
      const outerEdge = isLong ? nearestWall.priceBottom : nearestWall.priceTop;
      const slInsideOrBefore = isLong ? stopLossRaw >= outerEdge : stopLossRaw <= outerEdge;
      const safeMarginPct = Math.abs(stopLossRaw - outerEdge) / curPrice;
      if (slInsideOrBefore || safeMarginPct < 0.005) {
        const nudgedSl = isLong ? outerEdge * 0.9975 : outerEdge * 1.0025;
        const newDist = Math.abs(curPrice - nudgedSl);
        if (newDist / curPrice <= 0.055) {
          stopLossRaw = nudgedSl;
          slDist = newDist;
          liqShieldNote = " | Liq Shield: Đã nới SL né tường quét râu.";
        }
      }
    }
  }

  const stopLoss = roundP(stopLossRaw, curPrice);
  const tp3Raw =
    dom && dom.bars.length > 0
      ? isLong
        ? Math.max(...dom.bars.map((b) => Math.max(b.open, b.close)))
        : Math.min(...dom.bars.map((b) => Math.min(b.open, b.close)))
      : isLong
      ? curPrice + slDist * 2.2
      : curPrice - slDist * 2.2;
  const takeProfit3 = roundP(
    isLong ? Math.max(curPrice + slDist * 1.5, tp3Raw) : Math.min(curPrice - slDist * 1.5, tp3Raw),
    curPrice
  );
  const takeProfit1 = roundP(isLong ? curPrice + (takeProfit3 - curPrice) * 0.382 : curPrice - (curPrice - takeProfit3) * 0.382, curPrice);
  const rr = slDist > 0 ? Math.round((Math.abs(takeProfit3 - curPrice) / slDist) * 100) / 100 : 1.5;

  // Đồng bộ công thức đòn bẩy bám sát Entry -> SL (đệm 2.0%, MMR bảo thủ 1.5%) giống ExecutionEngine
  const slDistPct = (slDist / curPrice) * 100;
  let safeLeverage = Math.max(1, Math.min(20, Math.floor(100 / Math.max(1, slDistPct + 2.0))));
  while (safeLeverage > 1) {
    const mmrConservative = 0.015;
    const liq = isLong
      ? curPrice * (1 - 1 / safeLeverage + mmrConservative)
      : curPrice * (1 + 1 / safeLeverage - mmrConservative);
    const minSafeDist = Math.abs(stopLoss) * 0.005;
    if (isLong ? liq <= stopLoss - minSafeDist : liq >= stopLoss + minSafeDist) break;
    safeLeverage--;
  }

  return {
    symbol: params.symbol,
    interval: params.interval,
    analyzedAt: Date.now(),
    marketInfo: {
      lastPrice: curPrice,
      change24hPct: params.change24hPct,
      quoteVolume24h: params.quoteVolume24h,
      fundingRatePct: params.fundingRatePct,
      openInterestUsd: params.openInterestUsd,
      minNotional: params.spec?.minNotional ?? 5,
      stepSize: params.spec?.stepSize ?? 0.001,
      tickSize: params.spec?.tickSize ?? 0.0001,
      minQty: params.spec?.minQty ?? 0.001,
    },
    chart1Chrono: {
      bias: bias1,
      probability: Math.round(prob * 10) / 10,
      expectedReturnPct: Math.round(expectedRet * 100) / 100,
      pocPrice: roundP(pocPrice, curPrice),
      vahPrice: roundP(chrono?.vahPrice ?? curPrice, curPrice),
      valPrice: roundP(chrono?.valPrice ?? curPrice, curPrice),
      waveBasisMtf: chrono?.waveBasisMtf,
      basis26: basis26Full,
      volMa26,
      historyBars: displayKl.map((b) => ({
        openTime: b.openTime ?? 0,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      })),
      projectedBars,
      aiVerdict: chronoVerdict,
    },
    chart2WaveVwap: {
      bars: displayKl.map((b) => ({ openTime: b.openTime ?? 0, open: b.open, high: b.high, low: b.low, close: b.close })),
      vwap: vwapSlice.map((v) => v.vwap),
      upper1: vwapSlice.map((v) => v.upper1),
      lower1: vwapSlice.map((v) => v.lower1),
      upper2: vwapSlice.map((v) => v.upper2),
      lower2: vwapSlice.map((v) => v.lower2),
      basis26: basis26Full.slice(0, displayKl.length),
      mtf144: computeMtf144Series(displayKl, lookbackKl),
      waveFastUp: wave.isFastUp,
      waveBasisUp: wave.isBasisUp,
      waveMtfUp: wave.isMtfUp,
      masterIndex: Math.round(wave.master_index * 10) / 10,
      waveStatus: wave.status,
      aiVerdict: waveVerdict,
    },
    chart3CvdWhale: {
      bars: displayKl.map((b) => ({ openTime: b.openTime ?? 0, open: b.open, high: b.high, low: b.low, close: b.close })),
      cvdSeries,
      markers,
      aiVerdict: cvdVerdict,
    },
    chart4Tachyon: {
      bars: displayKl.map((b) => ({ openTime: b.openTime ?? 0, open: b.open, high: b.high, low: b.low, close: b.close })),
      cumForceSeries,
      cumForceNow: Math.round(cumForceNow * 100) / 100,
      targetPrice: roundP(tachyon?.targetPrice ?? curPrice, curPrice),
      targetUpside: Math.round((tachyon?.targetUpside ?? 0) * 100) / 100,
      radarScore: Math.round(radarScore * 100) / 100,
      aiVerdict: tachyonVerdict,
    },
    chiefVerdict: {
      direction: chiefDir,
      bullishVotes,
      bearishVotes,
      multiTfSummary: {
        d1Bias,
        h1Bias,
        m5Bias,
        alignmentNote: alignNote + liqShieldNote,
      },
      headline:
        chiefDir === "NEUTRAL"
          ? `Tín hiệu ${params.symbol} (${params.interval.toUpperCase()}) chưa hội tụ (${bullishVotes} Tăng / ${bearishVotes} Giảm) — Khuyến nghị đứng ngoài quan sát.`
          : `Hội tụ ${chiefDir}: ${chiefDir === "LONG" ? bullishVotes : bearishVotes}/4 chỉ báo khung ${params.interval.toUpperCase()} đồng thuận.`,
      summary: alignNote + liqShieldNote,
      suggestedPlan: {
        side,
        entryPrice: roundP(curPrice, curPrice),
        stopLoss,
        takeProfit1,
        takeProfit3,
        safeLeverage,
        riskRewardRatio: rr,
      },
    },
  };
}
