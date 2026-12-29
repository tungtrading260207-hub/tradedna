import fs from "node:fs";
import path from "node:path";
import {
  computeQuickPOC,
  runQuantumKineticFractal30,
  type ProjectedKline,
} from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import { getLiquidation } from "../src/core/orderRisk";
import { computeCVDHistorical, detectTrueCvdDivergences } from "../src/core/superIndicatorMath";
import { calculateTachyonAnalytics } from "../src/core/tachyon";
import { type RingBufferCandle } from "../electron/core/ringBuffer";

interface CachedAssetFile {
  symbol: string;
  sector: string;
  d1: RingBufferCandle[];
  h1: RingBufferCandle[];
  m5: RingBufferCandle[];
}

interface LiqZone {
  direction: "LONG" | "SHORT";
  leverage: 50 | 100;
  priceTop: number;
  priceBottom: number;
  wallScore: number;
  isSwept: boolean;
  sweptAtIdx: number;
}

interface SimPosition {
  symbol: string;
  side: "LONG" | "SHORT";
  setupType: "TREND" | "SWEEP" | "RS_BREAK" | "WHALE_TRAP" | "SECTOR_POC";
  entryPrice: number;
  slPrice: number;
  initialSlPrice: number;
  tp1Price: number;
  tpPrice: number;
  qty: number;
  leverage: number;
  tp1Hit: boolean;
  realizedPartPnl: number;
  breakevenMoved: boolean;
  entryFeeRate: number;
  entryTime: number;
}

interface ClosedTrade {
  symbol: string;
  side: "LONG" | "SHORT";
  netPnl: number;
  reason: string;
}

const TAKER_PLUS_SLIP = 0.0008;
const MAKER_FEE = 0.0002;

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

function calcAtr(bars: RingBufferCandle[], period = 14): number {
  if (bars.length < period + 2) return 0;
  let sum = 0;
  const start = bars.length - period;
  for (let i = start; i < bars.length; i++) {
    const cur = bars[i]!;
    const prev = bars[i - 1]!;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
    sum += tr;
  }
  return sum / period;
}

interface StrictnessConfig {
  label: string;
  minMatches: number;
  minTopSim: number;
  minProb: number;
}

function computeForecast(
  bars: RingBufferCandle[],
  retThresholdPct: number,
  lookbackHistory: number,
  withMicroFeatures = false,
  timeframe: "1d" | "1h" | "5m" = "1h",
  htfBars?: RingBufferCandle[],
  strict?: StrictnessConfig
) {
  const sliced = bars.length > lookbackHistory ? bars.slice(-lookbackHistory) : bars;
  const klines = toKlines(sliced);
  const htfKlines = htfBars && htfBars.length >= 25 ? toKlines(htfBars) : undefined;
  const res = runQuantumKineticFractal30(klines, {
    futureBarsCount: 30,
    isCrypto: true,
    timeframe,
    htfBars: htfKlines,
    lookbackHistory: sliced.length,
  });

  const totalMatches = res.matches.length;
  const bullCount = res.matches.filter((m) => m.actualReturnPct > 0.2).length;
  const bearCount = res.matches.filter((m) => m.actualReturnPct < -0.2).length;
  const topSim = res.matches.length > 0 ? res.matches[0]!.similarity : 0;
  const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
  const expectedRet = dom?.expectedReturnPct ?? 0;

  const trueProb =
    totalMatches > 0 ? Math.round((Math.max(bullCount, bearCount) / totalMatches) * 1000) / 10 : 0;

  const minM = strict?.minMatches ?? 4;
  const minS = strict?.minTopSim ?? 0.72;
  let rawBias: "LONG" | "SHORT" | "NEUTRAL" = "NEUTRAL";
  if (!res.isLowConfidence && totalMatches >= minM && topSim >= minS) {
    if (expectedRet >= retThresholdPct && bullCount > bearCount) rawBias = "LONG";
    else if (expectedRet <= -retThresholdPct && bearCount > bullCount) rawBias = "SHORT";
  }

  const totalBuy = sliced.slice(-24).reduce((s, b) => s + b.takerBuyVolume, 0);
  const totalVol = sliced.slice(-24).reduce((s, b) => s + b.volume, 0);
  const takerRatio = totalVol > 0 ? totalBuy / totalVol : 0.5;
  let smartBiasScore = (takerRatio - 0.5) * 2;

  let whaleTrapSignal: "LONG" | "SHORT" | null = null;
  if (withMicroFeatures) {
    const tachyon = calculateTachyonAnalytics(klines, "1h");
    if (tachyon?.whaleStatus?.action === "WHALE_ACCUMULATION") smartBiasScore += 0.35;
    if (tachyon?.whaleStatus?.action === "WHALE_DISTRIBUTION") smartBiasScore -= 0.35;
    if (tachyon?.absorptionStatus?.type === "BEAR_TRAP") {
      smartBiasScore += 0.4;
      whaleTrapSignal = "LONG";
    }
    if (tachyon?.absorptionStatus?.type === "BULL_TRAP") {
      smartBiasScore -= 0.4;
      whaleTrapSignal = "SHORT";
    }
    const cvdArr = computeCVDHistorical(klines);
    const cvdDivs = detectTrueCvdDivergences(klines, cvdArr);
    for (let i = cvdDivs.length - 1; i >= Math.max(0, cvdDivs.length - 4); i--) {
      const d = cvdDivs[i];
      if (!d) continue;
      if (d.type === "BULLISH_CVD_DIV") {
        smartBiasScore += 0.35;
        whaleTrapSignal = whaleTrapSignal ?? "LONG";
      } else if (d.type === "BEARISH_CVD_DIV") {
        smartBiasScore -= 0.35;
        whaleTrapSignal = whaleTrapSignal ?? "SHORT";
      }
    }
  }

  return {
    rawBias,
    trueProb,
    isLowConfidence: res.isLowConfidence,
    smartBiasScore,
    whaleTrapSignal,
    atrNow: res.atrNow || calcAtr(sliced, 14),
    pocPrice: res.pocPrice || computeQuickPOC(klines.slice(-120), 24).pocPrice,
    bars: (dom?.bars ?? []) as ProjectedKline[],
  };
}

/** Bản đồ vùng quét râu Pivot 1H (50x/100x ±0.5% - ±1.5% + VolumeWeight chuẩn) */
function buildStopHuntZones1h(bars1h: RingBufferCandle[], atr1h: number): {
  activeZones: LiqZone[];
  recentSweeps: LiqZone[];
} {
  const windowBars = bars1h.slice(-120);
  const len = windowBars.length;
  const swingLen = 5;
  const zones: LiqZone[] = [];
  const lastClose = windowBars[len - 1]?.close ?? 1;
  const thick = Math.min(0.01, Math.max(0.003, lastClose > 0 ? atr1h / lastClose : 0.005));

  const volMa: number[] = new Array(len).fill(1);
  let vSum = 0;
  for (let i = 0; i < len; i++) {
    vSum += windowBars[i]!.volume || 0;
    if (i >= 26) {
      vSum -= windowBars[i - 26]!.volume || 0;
      volMa[i] = vSum / 26;
    } else {
      volMa[i] = vSum / (i + 1);
    }
    if (volMa[i]! <= 0) volMa[i] = 1;
  }

  for (let i = swingLen; i < len - swingLen; i++) {
    let isPivotHigh = true;
    let isPivotLow = true;
    for (let j = i - swingLen; j <= i + swingLen; j++) {
      if (j === i) continue;
      if (windowBars[j]!.high > windowBars[i]!.high) isPivotHigh = false;
      if (windowBars[j]!.low < windowBars[i]!.low) isPivotLow = false;
    }
    if (!isPivotHigh && !isPivotLow) continue;

    const b = windowBars[i]!;
    const spread = Math.max(b.high - b.low, b.close * 0.0001);
    const curAtr = Math.max(atr1h || spread, b.close * 0.0001);
    const volRatio = (b.volume || 1) / (volMa[i] || 1);
    const spreadRatio = spread / curAtr;
    const err = spreadRatio > 0 ? volRatio / spreadRatio : 1.0;

    let volWeight = 1.0;
    if (volRatio >= 1.75 && spreadRatio <= 0.75) volWeight = 2.5;
    else if (err < 0.45 && spreadRatio >= 1.25) volWeight = 0.25;
    else volWeight = Math.min(2.0, Math.max(0.4, 0.5 + 0.5 * volRatio));

    const body = Math.max(Math.abs(b.close - b.open), b.close * 0.0001);
    const topWick = b.high - Math.max(b.close, b.open);
    const bottomWick = Math.min(b.close, b.open) - b.low;

    const add = (direction: "LONG" | "SHORT", leverage: 50 | 100, center: number, wMult: number) => {
      zones.push({
        direction,
        leverage,
        priceTop: center * (1 + thick),
        priceBottom: center * (1 - thick),
        wallScore: (leverage === 50 ? 2 : 1) * volWeight * wMult,
        isSwept: false,
        sweptAtIdx: -1,
      });
    };

    const beforeCount = zones.length;
    if (isPivotHigh) {
      const wMult = topWick > 1.2 * body ? 1.3 : 1.0;
      add("SHORT", 100, b.high * 1.005, wMult);
      add("SHORT", 50, b.high * 1.015, wMult);
    }
    if (isPivotLow) {
      const wMult = bottomWick > 1.2 * body ? 1.3 : 1.0;
      add("LONG", 100, b.low * 0.995, wMult);
      add("LONG", 50, b.low * 0.985, wMult);
    }

    for (let zIdx = beforeCount; zIdx < zones.length; zIdx++) {
      const z = zones[zIdx]!;
      for (let k = i + 1; k < len; k++) {
        if (windowBars[k]!.high >= z.priceBottom && windowBars[k]!.low <= z.priceTop) {
          z.isSwept = true;
          z.sweptAtIdx = k;
          break;
        }
      }
    }
  }

  return {
    // Chỉ giữ tường có trọng số từ trung bình khá trở lên (bỏ qua tường Vacuum quá yếu)
    activeZones: zones.filter((z) => !z.isSwept && z.wallScore >= 1.2),
    recentSweeps: zones.filter((z) => z.isSwept && z.sweptAtIdx >= len - 4 && z.wallScore >= 1.5),
  };
}

function runSimulation(
  assets: CachedAssetFile[],
  btcAsset: CachedAssetFile | undefined,
  mode: "BASE" | "TIERED_3_CHANNELS" | "FULL_5_CHANNELS",
  strict?: StrictnessConfig
) {
  const maxTime = Math.min(...assets.map((a) => a.h1[a.h1.length - 1]!.closeTime));
  const startTime = maxTime - 14 * 24 * 60 * 60 * 1000;

  let equity = 10_000;
  let peakEquity = 10_000;
  let maxDrawdownPct = 0;
  const openPositions: SimPosition[] = [];
  const closedTrades: ClosedTrade[] = [];
  let slAdjustedCount = 0;
  let sweepBonusCount = 0;
  let filteredSidewayHours = 0;

  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const ptr5m = new Map<string, number>();
  const cache1d = new Map<string, { barTime: number; bias: "LONG" | "SHORT" | "NEUTRAL" }>();

  let btcPtr1h = 0;

  for (let t = startTime; t <= maxTime; t += 60 * 60 * 1000) {
    // 1. Cập nhật Breakeven & kiểm tra SL/TP trên nến 5M
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx]!;
      const asset = assets.find((a) => a.symbol === pos.symbol)!;
      const bars5m = asset.m5.filter((b) => b.closeTime > t - 60 * 60 * 1000 && b.closeTime <= t);
      for (const b of bars5m) {
        // Chốt 50% tại TP1 (Maker fee) ở TIERED_3_CHANNELS và FULL_5_CHANNELS
        if ((mode === "TIERED_3_CHANNELS" || mode === "FULL_5_CHANNELS") && !pos.tp1Hit) {
          const hitTp1 = pos.side === "LONG" ? b.high >= pos.tp1Price : b.low <= pos.tp1Price;
          if (hitTp1) {
            const halfQty = pos.qty * 0.5;
            const rawHalf =
              pos.side === "LONG"
                ? (pos.tp1Price - pos.entryPrice) * halfQty
                : (pos.entryPrice - pos.tp1Price) * halfQty;
            const halfFee = pos.entryPrice * halfQty * pos.entryFeeRate + pos.tp1Price * halfQty * MAKER_FEE;
            const partNet = rawHalf - halfFee;
            equity += partNet;
            pos.realizedPartPnl += partNet;
            pos.qty -= halfQty;
            pos.tp1Hit = true;
            pos.slPrice = pos.side === "LONG" ? pos.entryPrice * 1.0012 : pos.entryPrice * 0.9988;
            pos.breakevenMoved = true;
          }
        }

        // Breakeven tại +0.8R
        if (!pos.breakevenMoved) {
          const rDist = Math.abs(pos.entryPrice - pos.initialSlPrice);
          const trigger = pos.side === "LONG" ? pos.entryPrice + rDist * 0.8 : pos.entryPrice - rDist * 0.8;
          if ((pos.side === "LONG" && b.high >= trigger) || (pos.side === "SHORT" && b.low <= trigger)) {
            pos.slPrice = pos.side === "LONG" ? pos.entryPrice * 1.0012 : pos.entryPrice * 0.9988;
            pos.breakevenMoved = true;
          }
        }

        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;
        if (hitSl || hitTp) {
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const feeRate = hitSl ? TAKER_PLUS_SLIP : MAKER_FEE;
          const rawPnl =
            pos.side === "LONG" ? (exitPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - exitPrice) * pos.qty;
          const fee = pos.entryPrice * pos.qty * pos.entryFeeRate + exitPrice * pos.qty * feeRate;
          const restNet = rawPnl - fee;
          equity += restNet;
          closedTrades.push({
            symbol: pos.symbol,
            side: pos.side,
            netPnl: pos.realizedPartPnl + restNet,
            reason: hitSl ? (pos.breakevenMoved ? "BREAKEVEN" : "STOP_LOSS") : "TAKE_PROFIT",
          });
          openPositions.splice(idx, 1);
          break;
        }
      }
    }

    if (openPositions.length >= 6) {
      if (equity > peakEquity) peakEquity = equity;
      const dd = ((peakEquity - equity) / peakEquity) * 100;
      if (dd > maxDrawdownPct) maxDrawdownPct = dd;
      continue;
    }

    // 2. BỘ LỌC PHỄU ĐỘNG TẠI GIỜ t: Chỉ chọn mã đang có SÓNG THẬT & DÒNG TIỀN MẠNH (tránh sideway!)
    let btcChg24h = 0;
    if (btcAsset) {
      while (btcPtr1h < btcAsset.h1.length && btcAsset.h1[btcPtr1h]!.closeTime <= t) btcPtr1h++;
      if (btcPtr1h >= 25) {
        const bNow = btcAsset.h1[btcPtr1h - 1]!.close;
        const b24 = btcAsset.h1[btcPtr1h - 25]!.close;
        if (b24 > 0) btcChg24h = ((bNow - b24) / b24) * 100;
      }
    }

    interface FunnelItem {
      asset: CachedAssetFile;
      rVol1h: number;
      rsVsBtc24h: number;
      quoteVol24h: number;
      chg24h: number;
      waveScore: number;
    }
    const waveCandidates: FunnelItem[] = [];
    const sectorStats = new Map<string, { weightedSum: number; totalVol: number; leaderSym: string; maxAbsChg: number }>();

    for (const asset of assets) {
      const sym = asset.symbol;
      if (openPositions.some((p) => p.symbol === sym)) continue;

      let i1d = ptr1d.get(sym) ?? 0;
      while (i1d < asset.d1.length && asset.d1[i1d]!.closeTime <= t) i1d++;
      ptr1d.set(sym, i1d);

      let i1h = ptr1h.get(sym) ?? 0;
      while (i1h < asset.h1.length && asset.h1[i1h]!.closeTime <= t) i1h++;
      ptr1h.set(sym, i1h);

      let i5m = ptr5m.get(sym) ?? 0;
      while (i5m < asset.m5.length && asset.m5[i5m]!.closeTime <= t) i5m++;
      ptr5m.set(sym, i5m);

      if (i1d < 100 || i1h < 180 || i5m < 120) continue;

      const last24h = asset.h1.slice(Math.max(0, i1h - 24), i1h);
      const quoteVol24h = last24h.reduce((s, b) => s + b.quoteVolume, 0);
      if (quoteVol24h < 15_000_000) continue;

      const cur1hVol = asset.h1[i1h - 1]!.quoteVolume;
      const ma20Vol = last24h.slice(0, 20).reduce((s, b) => s + b.quoteVolume, 0) / Math.max(1, Math.min(20, last24h.length));
      const rVol1h = ma20Vol > 0 ? cur1hVol / ma20Vol : 1;

      const pNow = asset.h1[i1h - 1]!.close;
      const p24 = asset.h1[Math.max(0, i1h - 25)]!.close;
      const chg24h = p24 > 0 ? ((pNow - p24) / p24) * 100 : 0;
      const rsVsBtc24h = chg24h - btcChg24h;

      const secName = asset.sector || "OTHER";
      const curSec = sectorStats.get(secName) ?? { weightedSum: 0, totalVol: 0, leaderSym: sym, maxAbsChg: -1 };
      curSec.weightedSum += chg24h * quoteVol24h;
      curSec.totalVol += quoteVol24h;
      if (Math.abs(chg24h) > curSec.maxAbsChg) {
        curSec.maxAbsChg = Math.abs(chg24h);
        curSec.leaderSym = sym;
      }
      sectorStats.set(secName, curSec);

      // Chặn vùng giá đi ngang: phải có sóng (|RS| >= 1.5% hoặc |Chg24h| >= 2.5%) hoặc dòng tiền đột biến (R-Vol >= 1.15)
      const hasWave = rVol1h >= 1.15 || Math.abs(rsVsBtc24h) >= 1.5 || Math.abs(chg24h) >= 2.5;
      if (!hasWave) {
        filteredSidewayHours++;
        continue;
      }

      const waveScore = rVol1h * 2 + Math.abs(rsVsBtc24h) * 0.4 + Math.log10(Math.max(1, quoteVol24h / 1_000_000));
      waveCandidates.push({ asset, rVol1h, rsVsBtc24h, quoteVol24h, chg24h, waveScore });
    }

    // Chỉ xét Top 12 mã đang có sóng & dòng tiền mạnh nhất tại giờ t (chuẩn kiến trúc Phễu!)
    waveCandidates.sort((a, b) => b.waveScore - a.waveScore);
    const activeFunnel = waveCandidates.slice(0, mode === "FULL_5_CHANNELS" ? 15 : 12);

    interface Cand {
      symbol: string;
      side: "LONG" | "SHORT";
      setupType: "TREND" | "SWEEP" | "RS_BREAK" | "WHALE_TRAP" | "SECTOR_POC";
      entryPrice: number;
      slPrice: number;
      tpPrice: number;
      leverage: number;
      priorityScore: number;
      isLimitEntry?: boolean;
    }
    const candidates: Cand[] = [];

    for (const item of activeFunnel) {
      const asset = item.asset;
      const sym = asset.symbol;
      const i1d = ptr1d.get(sym)!;
      const i1h = ptr1h.get(sym)!;
      const i5m = ptr5m.get(sym)!;

      const slice1d = asset.d1.slice(Math.max(0, i1d - 160), i1d);
      const slice1h = asset.h1.slice(Math.max(0, i1h - 240), i1h);
      const slice5m = asset.m5.slice(Math.max(0, i5m - 150), i5m);
      const curPrice = slice5m[slice5m.length - 1]!.close;

      const last1dTime = slice1d[slice1d.length - 1]!.openTime;
      let ana1d = cache1d.get(sym);
      if (!ana1d || ana1d.barTime !== last1dTime) {
        const f1d = computeForecast(slice1d, 1.5, 160, false, "1d");
        ana1d = { barTime: last1dTime, bias: f1d.rawBias };
        cache1d.set(sym, ana1d);
      }

      const f1h = computeForecast(slice1h, 1.2, 240, mode === "FULL_5_CHANNELS", "1h", slice1d, strict);
      const minProbGate = strict?.minProb ?? 60;
      if (f1h.isLowConfidence || f1h.rawBias === "NEUTRAL" || f1h.trueProb < minProbGate) continue;

      const isLong = f1h.rawBias === "LONG";
      const atr1h = f1h.atrNow || curPrice * 0.015;
      const { activeZones, recentSweeps } =
        mode !== "BASE" ? buildStopHuntZones1h(slice1h, atr1h) : { activeZones: [], recentSweeps: [] };

      const hasSweepConfirm = recentSweeps.some((z) => z.direction !== f1h.rawBias);
      const cvdAligned = (isLong && f1h.smartBiasScore >= 0.02) || (!isLong && f1h.smartBiasScore <= -0.02);
      const trend1dAligned = ana1d.bias === "NEUTRAL" || ana1d.bias === f1h.rawBias;
      const strongRsWave =
        (isLong && item.rsVsBtc24h >= 2.5 && item.rVol1h >= 1.25) ||
        (!isLong && item.rsVsBtc24h <= -2.5 && item.rVol1h >= 1.25);

      const secStat = sectorStats.get(asset.sector || "OTHER");
      const secChg = secStat && secStat.totalVol > 0 ? secStat.weightedSum / secStat.totalVol : 0;
      const isSectorAligned = (isLong && secChg >= 1.5) || (!isLong && secChg <= -1.5);
      const isSectorLeader = secStat?.leaderSym === sym;
      const nearPoc = f1h.pocPrice > 0 && Math.abs(curPrice - f1h.pocPrice) / curPrice <= 0.015;

      let setupType: "TREND" | "SWEEP" | "RS_BREAK" | "WHALE_TRAP" | "SECTOR_POC" = "TREND";

      if (mode === "FULL_5_CHANNELS") {
        // Phân tầng 5 Kênh Toàn Diện tận dụng tối đa hệ thống
        const ch1Trend =
          trend1dAligned &&
          f1h.trueProb >= 62.5 &&
          ((isLong && f1h.smartBiasScore > -0.25) || (!isLong && f1h.smartBiasScore < 0.25));
        const ch2Sweep = hasSweepConfirm && cvdAligned && f1h.trueProb >= 60;
        const ch3RsBreak = strongRsWave && cvdAligned && f1h.trueProb >= 60;
        const ch4WhaleTrap = f1h.whaleTrapSignal === f1h.rawBias && f1h.trueProb >= 60;
        const ch5SectorPoc = isSectorAligned && nearPoc && f1h.trueProb >= 60;

        if (ch4WhaleTrap) setupType = "WHALE_TRAP";
        else if (ch2Sweep) setupType = "SWEEP";
        else if (ch3RsBreak) setupType = "RS_BREAK";
        else if (ch5SectorPoc) setupType = "SECTOR_POC";
        else if (ch1Trend) setupType = "TREND";
        else continue;
      } else if (mode === "TIERED_3_CHANNELS") {
        const ch1Trend =
          trend1dAligned &&
          f1h.trueProb >= 62.5 &&
          ((isLong && f1h.smartBiasScore > -0.25) || (!isLong && f1h.smartBiasScore < 0.25));
        const ch2Sweep = hasSweepConfirm && cvdAligned && f1h.trueProb >= 60;
        const ch3RsBreak = strongRsWave && cvdAligned && f1h.trueProb >= 60;

        if (ch2Sweep) setupType = "SWEEP";
        else if (ch3RsBreak) setupType = "RS_BREAK";
        else if (ch1Trend) setupType = "TREND";
        else continue;
      } else {
        if (f1h.trueProb < 62.5 || !trend1dAligned) continue;
        if ((isLong && f1h.smartBiasScore <= -0.35) || (!isLong && f1h.smartBiasScore >= 0.35)) continue;
      }

      const f5m = computeForecast(slice5m, 0.35, 150, false, "5m", slice1h);
      const bodies5m = f5m.bars.map((b) => (isLong ? Math.min(b.open, b.close) : Math.max(b.open, b.close)));
      const extreme5m = bodies5m.length > 0 ? (isLong ? Math.min(...bodies5m) : Math.max(...bodies5m)) : curPrice;
      const entryZonePrice =
        isLong && extreme5m < curPrice && curPrice - extreme5m <= curPrice * 0.02
          ? extreme5m
          : !isLong && extreme5m > curPrice && extreme5m - curPrice <= curPrice * 0.02
          ? extreme5m
          : curPrice;

      const wicks1h = f1h.bars.map((b) => (isLong ? b.low : b.high));
      const bodies1h = f1h.bars.map((b) => (isLong ? Math.max(b.open, b.close) : Math.min(b.open, b.close)));
      const rawSl = isLong ? Math.min(...wicks1h) - atr1h * 0.3 : Math.max(...wicks1h) + atr1h * 0.3;
      const tpPrice = isLong ? Math.max(...bodies1h) : Math.min(...bodies1h);

      const minSlGap = Math.max(curPrice * 0.015, atr1h * 1.8);
      const maxSlGap = curPrice * 0.08;
      let slGap = Math.max(minSlGap, Math.min(maxSlGap, Math.abs(entryZonePrice - rawSl)));
      let slPrice = isLong ? entryZonePrice - slGap : entryZonePrice + slGap;

      const reward = isLong ? tpPrice - entryZonePrice : entryZonePrice - tpPrice;
      if (reward <= 0) continue;
      let effectiveRR = reward / slGap;
      if (effectiveRR < 1.5) continue;

      let priorityScore = effectiveRR * (f1h.trueProb / 100) * (1 + Math.min(0.5, (item.rVol1h - 1) * 0.2));
      if (setupType === "WHALE_TRAP") priorityScore *= 1.15;
      else if (setupType === "SWEEP") priorityScore *= 1.12;
      else if (setupType === "RS_BREAK") priorityScore *= 1.08;
      else if (setupType === "SECTOR_POC") priorityScore *= 1.06;
      if (mode === "FULL_5_CHANNELS" && isSectorLeader && isSectorAligned) priorityScore *= 1.05;

      if (mode !== "BASE") {
        const riskWalls = activeZones.filter((z) =>
          isLong
            ? z.direction === "LONG" && z.priceTop <= entryZonePrice
            : z.direction === "SHORT" && z.priceBottom >= entryZonePrice
        );
        let nearestWall: LiqZone | null = null;
        let minWallDist = Infinity;
        for (const w of riskWalls) {
          const wallEdge = isLong ? w.priceBottom : w.priceTop;
          const dist = Math.abs(slPrice - wallEdge) / entryZonePrice;
          if (dist < minWallDist) {
            minWallDist = dist;
            nearestWall = w;
          }
        }

        if (nearestWall) {
          const outerEdge = isLong ? nearestWall.priceBottom : nearestWall.priceTop;
          const slInsideOrBeforeWall = isLong ? slPrice >= outerEdge : slPrice <= outerEdge;
          const safeMarginPct = Math.abs(slPrice - outerEdge) / entryZonePrice;

          if (slInsideOrBeforeWall || safeMarginPct < 0.005) {
            const nudgedSl = isLong ? outerEdge * 0.9975 : outerEdge * 1.0025;
            const newGap = Math.abs(entryZonePrice - nudgedSl);
            const newGapPct = newGap / entryZonePrice;
            const newRR = reward / newGap;
            if (newGapPct <= 0.055 && newRR >= 1.5) {
              slPrice = nudgedSl;
              slGap = newGap;
              effectiveRR = newRR;
              slAdjustedCount++;
            } else {
              priorityScore *= 0.94;
            }
          } else {
            priorityScore *= 1.04;
          }
        }

        if (hasSweepConfirm) {
          priorityScore *= 1.05;
          sweepBonusCount++;
        }
      }

      const slDistPct = (slGap / entryZonePrice) * 100;
      let leverage = Math.max(1, Math.min(20, Math.floor(100 / (slDistPct + 2.0))));
      while (leverage > 1) {
        const liq = getLiquidation(entryZonePrice, leverage, f1h.rawBias);
        const safe = isLong ? liq < slPrice * 0.995 : liq > slPrice * 1.005;
        if (safe) break;
        leverage--;
      }

      const driftPct = Math.abs(curPrice - entryZonePrice) / entryZonePrice;
      const immediateTrigger = driftPct <= 0.005 && f5m.rawBias === f1h.rawBias;

      candidates.push({
        symbol: sym,
        side: f1h.rawBias,
        setupType,
        entryPrice: immediateTrigger ? curPrice : entryZonePrice,
        slPrice,
        tpPrice,
        leverage,
        priorityScore,
        isLimitEntry: (mode === "TIERED_3_CHANNELS" || mode === "FULL_5_CHANNELS") && !immediateTrigger,
      });
    }

    candidates.sort((a, b) => b.priorityScore - a.priorityScore);
    for (const c of candidates) {
      if (openPositions.length >= 6) break;
      const riskUsd = equity * 0.02;
      const slDist = Math.abs(c.entryPrice - c.slPrice);
      let qty = riskUsd / slDist;
      const maxNotional = equity * 0.9 * c.leverage;
      if (qty * c.entryPrice > maxNotional) qty = maxNotional / c.entryPrice;
      if (qty <= 0) continue;
      const tp1Price =
        c.side === "LONG"
          ? c.entryPrice + (c.tpPrice - c.entryPrice) * 0.382
          : c.entryPrice - (c.entryPrice - c.tpPrice) * 0.382;
      openPositions.push({
        symbol: c.symbol,
        side: c.side,
        setupType: c.setupType,
        entryPrice: c.entryPrice,
        slPrice: c.slPrice,
        initialSlPrice: c.slPrice,
        tp1Price,
        tpPrice: c.tpPrice,
        qty,
        leverage: c.leverage,
        tp1Hit: false,
        realizedPartPnl: 0,
        breakevenMoved: false,
        entryFeeRate: c.isLimitEntry ? MAKER_FEE : TAKER_PLUS_SLIP,
        entryTime: t,
      });
    }

    if (equity > peakEquity) peakEquity = equity;
    const dd = ((peakEquity - equity) / peakEquity) * 100;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  const wins = closedTrades.filter((t) => t.netPnl > 0);
  const losses = closedTrades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;

  return {
    finalEquity: equity,
    netPct: ((equity - 10_000) / 10_000) * 100,
    trades: closedTrades.length,
    wins: wins.length,
    losses: losses.length,
    winrate: closedTrades.length > 0 ? (wins.length / closedTrades.length) * 100 : 0,
    profitFactor,
    maxDrawdownPct,
    slAdjustedCount,
    sweepBonusCount,
    filteredSidewayHours,
  };
}

function main() {
  const cacheDir = path.resolve("scripts/.research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
  const assets: CachedAssetFile[] = [];

  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf8")) as CachedAssetFile;
      if (raw.d1?.length >= 120 && raw.h1?.length >= 400 && raw.m5?.length >= 500) {
        assets.push(raw);
      }
    } catch {
      // ignore
    }
  }

  const btcAsset = assets.find((a) => a.symbol === "BTCUSDT");
  console.log(`Đang chạy Backtest Phễu Sóng Thật (43 mã -> Top 12 có sóng/giờ, 14 ngày, có Breakeven)...`);

  const s1: StrictnessConfig = { label: "Mức 1 (Thoáng: topSim>=0.68, M>=3, Prob>=58%)", minMatches: 3, minTopSim: 0.68, minProb: 58 };
  const s2: StrictnessConfig = { label: "Mức 2 (Chuẩn:  topSim>=0.72, M>=4, Prob>=60%)", minMatches: 4, minTopSim: 0.72, minProb: 60 };
  const s3: StrictnessConfig = { label: "Mức 3 (Gắt:    topSim>=0.75, M>=4, Prob>=62.5%)", minMatches: 4, minTopSim: 0.75, minProb: 62.5 };

  const f1 = runSimulation(assets, btcAsset, "FULL_5_CHANNELS", s1);
  const f2 = runSimulation(assets, btcAsset, "FULL_5_CHANNELS", s2);
  const f3 = runSimulation(assets, btcAsset, "FULL_5_CHANNELS", s3);

  console.log("\n=== ĐỐI CHỨNG 3 MỨC ĐỘ KHẮT KHE (TOÀN DIỆN 5 KÊNH — 14 NGÀY / 43 MÃ) ===");
  for (const [cfg, res] of [[s1, f1], [s2, f2], [s3, f3]] as const) {
    console.log(
      `${cfg.label} : Lệnh=${res.trades} (W:${res.wins}/L:${res.losses}, Win=${res.winrate.toFixed(1)}%) | Net=${res.netPct >= 0 ? "+" : ""}${res.netPct.toFixed(2)}% ($${res.finalEquity.toFixed(2)}) | PF=${res.profitFactor.toFixed(2)} | MaxDD=${res.maxDrawdownPct.toFixed(2)}%`
    );
  }
}

main();
