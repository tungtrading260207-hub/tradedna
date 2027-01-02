import {
  runQuantumKineticFractal30,
  type ProjectedKline,
} from "../../src/core/chronoFractalEngine";
import type { Kline } from "../../src/core/marketEngine";
import { getLiquidation } from "../../src/core/orderRisk";
import { computeCVDHistorical, detectTrueCvdDivergences } from "../../src/core/superIndicatorMath";
import { calculateTachyonAnalytics } from "../../src/core/tachyon";
import { computeBasis26Series } from "../../src/core/wave-structure";
import type { CandleRingBuffer, RingBufferCandle } from "../core/ringBuffer";
import type { CleanAssetItem, OiFlowRegime, SectorSummary } from "../market/junkFilter";
import type { RiskAndEngineConfig } from "../storage/sqlite";

export type DirectionBias = "LONG" | "SHORT" | "NEUTRAL";
export type SignalTier = "S-TIER" | "A-TIER" | "WATCH" | "AVOID";
export type EntryTriggerState =
  | "GOLDEN_TRIGGER"
  | "WAITING_PULLBACK"
  | "CHASE_BLOCKED"
  | "WATCHING";

export interface TimeframeForecastSummary {
  bias: DirectionBias;
  probability: number;
  expectedReturnPct: number;
  regime: string;
  projectedBarsCount: number;
}

export interface ForecastRankingItem {
  symbol: string;
  sector: string;
  tier: SignalTier;
  score: number;
  direction: DirectionBias;
  triggerState: EntryTriggerState;
  triggerReason: string;
  lastPrice: number;
  suggestedEntry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit2: number;
  takeProfit3: number;
  projectedTarget1H: number;
  riskRewardRatio: number;
  effectiveRRAtCurrentPrice: number;
  entryDriftPct: number;
  slDistancePct: number;
  optimalLeverage: number;
  liquidationPrice: number;
  tf1d: TimeframeForecastSummary;
  tf1h: TimeframeForecastSummary;
  tf5m: TimeframeForecastSummary | null;
  fundingRatePct: number | null;
  openInterestUsd: number | null;
  takerBuyPct1h: number | null;
  rVol1h?: number | null;
  rOi1h?: number | null;
  oiChange1hPct?: number | null;
  oiRegime?: OiFlowRegime | null;
  oiReady?: boolean;
  rsVsBtc24h: number;
  isSuper?: boolean;
  smartBias?: number;
  pocPrice?: number;
  volSpike5m?: number;
  ret1hPct5m?: number;
  updatedAt: number;
}

export interface ForecastSnapshot {
  evaluatedCount: number;
  goldenTriggerCount: number;
  waitingPullbackCount: number;
  sTierCount: number;
  marketRegimeBlocked?: boolean;
  btcSideway?: boolean;
  items: ForecastRankingItem[];
  evaluatedAt: number;
}

export interface TimeframeChartSeries {
  interval: "1d" | "1h" | "5m";
  summary: TimeframeForecastSummary | null;
  pocPrice: number;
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
}

export interface SymbolChartsBundle {
  symbol: string;
  lastPrice: number;
  direction: DirectionBias;
  suggestedEntry: number;
  stopLoss: number;
  takeProfit1: number;
  takeProfit3: number;
  timeframes: {
    d1: TimeframeChartSeries;
    h1: TimeframeChartSeries;
    m5: TimeframeChartSeries;
  };
}

export interface StopHuntZone {
  direction: "LONG" | "SHORT";
  priceTop: number;
  priceBottom: number;
  wallScore: number;
  isSwept: boolean;
  sweptAtIdx: number;
}

interface CachedTfAnalysis {
  lastBarOpenTime: number;
  computedAt: number;
  atrNow: number;
  pocPrice: number;
  waveBasisMtf?: number;
  convictionTier?: "ROYAL_SNIPER" | "HIGH_CONVICTION" | "STANDARD";
  isTripleWaveAligned?: boolean;
  isLowConfidence?: boolean;
  consensusRatio?: number;
  ema20Trend?: "LONG" | "SHORT" | "NEUTRAL";
  smartBias?: number;
  rVol1h?: number;
  whaleTrapSignal?: "LONG" | "SHORT" | null;
  liqZones?: StopHuntZone[];
  recentSweepDirs?: Set<"LONG" | "SHORT">;
  summary: TimeframeForecastSummary;
  dominantBars: ProjectedKline[];
}

/** Tính bản đồ vùng quét râu Pivot 1H (50x/100x ±0.5% - ±1.5% + VolumeWeight) để né Stop Hunt */
export function computeStopHuntZones1h(
  bars: Kline[],
  atr1h: number
): { activeZones: StopHuntZone[]; recentSweepDirs: Set<"LONG" | "SHORT"> } {
  const windowBars = bars.slice(-120);
  const len = windowBars.length;
  const recentSweepDirs = new Set<"LONG" | "SHORT">();
  if (len < 20) return { activeZones: [], recentSweepDirs };

  const swingLen = 5;
  const zones: StopHuntZone[] = [];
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

    const add = (direction: "LONG" | "SHORT", levBase: 1 | 2, center: number, wMult: number) => {
      zones.push({
        direction,
        priceTop: center * (1 + thick),
        priceBottom: center * (1 - thick),
        wallScore: levBase * volWeight * wMult,
        isSwept: false,
        sweptAtIdx: -1,
      });
    };

    const beforeCount = zones.length;
    if (isPivotHigh) {
      const wMult = topWick > 1.2 * body ? 1.3 : 1.0;
      add("SHORT", 1, b.high * 1.005, wMult);
      add("SHORT", 2, b.high * 1.015, wMult);
    }
    if (isPivotLow) {
      const wMult = bottomWick > 1.2 * body ? 1.3 : 1.0;
      add("LONG", 1, b.low * 0.995, wMult);
      add("LONG", 2, b.low * 0.985, wMult);
    }

    for (let zIdx = beforeCount; zIdx < zones.length; zIdx++) {
      const z = zones[zIdx]!;
      for (let k = i + 1; k < len; k++) {
        if (windowBars[k]!.high >= z.priceBottom && windowBars[k]!.low <= z.priceTop) {
          z.isSwept = true;
          z.sweptAtIdx = k;
          if (k >= len - 4 && z.wallScore >= 1.5) {
            recentSweepDirs.add(z.direction);
          }
          break;
        }
      }
    }
  }

  return {
    activeZones: zones.filter((z) => !z.isSwept && z.wallScore >= 1.2),
    recentSweepDirs,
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

function smartRound(val: number, refPrice: number): number {
  if (!Number.isFinite(val)) return 0;
  if (refPrice >= 1000) return Math.round(val * 10) / 10;
  if (refPrice >= 10) return Math.round(val * 1000) / 1000;
  if (refPrice >= 0.1) return Math.round(val * 10000) / 10000;
  return Number(val.toPrecision(5));
}

function resolveBias(expectedReturnPct: number, thresholdPct: number): DirectionBias {
  if (expectedReturnPct >= thresholdPct) return "LONG";
  if (expectedReturnPct <= -thresholdPct) return "SHORT";
  return "NEUTRAL";
}

/**
 * Động cơ Dự phóng Đa khung (1D -> 1H -> 5M) chuẩn kỷ luật Top-Down:
 * - Khung 1D quyết định xu hướng chính (cấm vào lệnh ngược pha 1D).
 * - Khung 1H thiết lập cấu trúc Entry / SL / TP.
 * - Khung 5M là cò súng xác nhận đồng pha (bắt buộc phải có dữ liệu 5M mới được cấp GOLDEN_TRIGGER).
 */
export class MultiTimeframeForecastEngine {
  private readonly tfCache = new Map<string, CachedTfAnalysis>();

  evictUnusedCache(activeSymbols: Set<string>): number {
    let removed = 0;
    for (const key of this.tfCache.keys()) {
      const sym = key.split(":")[0];
      if (!activeSymbols.has(sym)) {
        this.tfCache.delete(key);
        removed++;
      }
    }
    return removed;
  }

  evaluateAll(params: {
    cleanAssets: CleanAssetItem[];
    ringBuffers: Map<string, CandleRingBuffer>;
    config: RiskAndEngineConfig;
    prioritySymbols?: Set<string>;
    sectors?: SectorSummary[];
  }): ForecastSnapshot {
    const now = Date.now();
    const results: ForecastRankingItem[] = [];
    const priority = params.prioritySymbols ?? new Set<string>();
    const sectorMap = new Map<string, SectorSummary>();
    for (const s of params.sectors ?? []) {
      sectorMap.set(s.sector, s);
    }

    // Luôn bao gồm tối đa 120 ứng viên thông minh từ Phễu V13 + TOÀN BỘ mã đang giữ lệnh
    const smartPool = params.cleanAssets.slice(0, 120);
    const topSet = new Set(smartPool.map((a) => a.symbol));
    const priorityAssets = params.cleanAssets.filter((a) => priority.has(a.symbol) && !topSet.has(a.symbol));
    const targetAssets = [...priorityAssets, ...smartPool];

    for (const asset of targetAssets) {
      const rb1d = params.ringBuffers.get(`${asset.symbol}:1d`);
      const rb1h = params.ringBuffers.get(`${asset.symbol}:1h`);
      if (!rb1d || rb1d.size < 120 || !rb1h || rb1h.size < 120) {
        continue;
      }

      const isPriority = priority.has(asset.symbol);
      // Các mã đang có lệnh mở (isPriority) luôn tính lại dự phóng 1H và 5M MỖI PHÚT (ttl = 0)
      const ana1d = this.runWithCache(asset.symbol, "1d", rb1d, 30, 15 * 60_000, now, 1.5);
      const ana1h = this.runWithCache(asset.symbol, "1h", rb1h, 30, isPriority ? 0 : 5 * 60_000, now, 1.2, rb1d);
      if (!ana1d || !ana1h) continue;

      const rb5m = params.ringBuffers.get(`${asset.symbol}:5m`);
      const ana5m =
        rb5m && rb5m.size >= 120
          ? this.runWithCache(asset.symbol, "5m", rb5m, 30, isPriority ? 0 : 60_000, now, 0.35, rb1h)
          : null;

      let volSpike5m = 1.0;
      let ret1hPct5m = 0;
      if (rb5m && rb5m.size >= 21) {
        const recent5m = rb5m.toArray().slice(-21);
        const last5m = recent5m[recent5m.length - 1]!;
        const prev20 = recent5m.slice(0, 20);
        const avgVol = prev20.reduce((s, b) => s + b.volume, 0) / prev20.length;
        if (avgVol > 0) volSpike5m = Math.min(3, Math.log1p(last5m.volume / avgVol));
        const base1h = recent5m[Math.max(0, recent5m.length - 13)]!;
        if (base1h.close > 0) {
          ret1hPct5m = Math.max(-10, Math.min(10, ((last5m.close - base1h.close) / base1h.close) * 100));
        }
      }

      const item = this.buildRankingItem({
        asset,
        ana1d,
        ana1h,
        ana5m,
        volSpike5m,
        ret1hPct5m,
        config: params.config,
        sectorInfo: sectorMap.get(asset.sector),
        now,
      });
      results.push(item);
    }

    const statePriority: Record<EntryTriggerState, number> = {
      GOLDEN_TRIGGER: 4,
      WAITING_PULLBACK: 3,
      WATCHING: 2,
      CHASE_BLOCKED: 1,
    };

    results.sort((a, b) => {
      if (statePriority[b.triggerState] !== statePriority[a.triggerState]) {
        return statePriority[b.triggerState] - statePriority[a.triggerState];
      }
      // Ưu tiên kèo có tỷ lệ R:R hiệu dụng * Xác suất 1H cao hơn để vốn dồn vào kèo lãi dày nhất
      const aExpect =
        (a.effectiveRRAtCurrentPrice > 0 ? a.effectiveRRAtCurrentPrice : a.riskRewardRatio) *
        (a.tf1h.probability / 100);
      const bExpect =
        (b.effectiveRRAtCurrentPrice > 0 ? b.effectiveRRAtCurrentPrice : b.riskRewardRatio) *
        (b.tf1h.probability / 100);
      if (Math.abs(bExpect - aExpect) > 0.15) {
        return bExpect - aExpect;
      }
      return b.score - a.score;
    });

    // Lá chắn Chế độ Thị trường (Regime Shield): đo độ thẳng xu hướng BTC 24h & tỷ lệ mã đi ngang
    let btcEfficiency24h: number | null = null;
    const btcRb1h = params.ringBuffers.get("BTCUSDT:1h");
    if (btcRb1h && btcRb1h.size >= 25) {
      const btcBars = btcRb1h.toArray().slice(-25);
      const p0 = btcBars[0].close;
      const p1 = btcBars[btcBars.length - 1].close;
      let pathSum = 0;
      for (let k = 1; k < btcBars.length; k++) {
        pathSum += Math.abs(btcBars[k].close - btcBars[k - 1].close);
      }
      btcEfficiency24h = pathSum > 0 ? Math.abs(p1 - p0) / pathSum : 0;
    }
    const neutralCount = results.filter((r) => r.direction === "NEUTRAL").length;
    const neutralRatio = results.length > 0 ? neutralCount / results.length : 0;
    const marketRegimeBlocked =
      (btcEfficiency24h !== null && btcEfficiency24h < 0.15) ||
      (results.length >= 10 && neutralRatio > 0.75);

    return {
      evaluatedCount: results.length,
      goldenTriggerCount: results.filter((r) => r.triggerState === "GOLDEN_TRIGGER").length,
      waitingPullbackCount: results.filter((r) => r.triggerState === "WAITING_PULLBACK").length,
      sTierCount: results.filter((r) => r.tier === "S-TIER").length,
      marketRegimeBlocked,
      btcSideway: btcEfficiency24h !== null && btcEfficiency24h < 0.15,
      items: results,
      evaluatedAt: now,
    };
  }

  getSymbolChartBundle(params: {
    symbol: string;
    ringBuffers: Map<string, CandleRingBuffer>;
    item?: ForecastRankingItem;
  }): SymbolChartsBundle {
    const now = Date.now();
    const buildSeries = (interval: "1d" | "1h" | "5m", biasThreshold: number): TimeframeChartSeries => {
      const rb = params.ringBuffers.get(`${params.symbol}:${interval}`);
      if (!rb || rb.size < 30) {
        return {
          interval,
          summary: null,
          pocPrice: 0,
          basis26: [],
          volMa26: [],
          historyBars: [],
          projectedBars: [],
        };
      }

      // Đảm bảo có cache dự phóng nếu RingBuffer vừa được nạp bổ sung on-demand
      let cached = this.tfCache.get(`${params.symbol}:${interval}`);
      if (!cached && rb.size >= 120) {
        const htfInterval = interval === "5m" ? "1h" : interval === "1h" ? "1d" : null;
        const htfRb = htfInterval ? params.ringBuffers.get(`${params.symbol}:${htfInterval}`) : undefined;
        cached = this.runWithCache(params.symbol, interval, rb, 30, 60_000, now, biasThreshold, htfRb) ?? undefined;
      }

      const fullHistory = toKlines(rb.toArray());
      const displayHistory = fullHistory.slice(-55);
      const lookback = fullHistory.slice(0, Math.max(0, fullHistory.length - displayHistory.length));
      const projectedKlines: Kline[] = (cached?.dominantBars ?? []).map((b) => ({
        openTime: b.openTime,
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume: b.volume,
      }));

      const allDisplay = [...displayHistory, ...projectedKlines];
      const basis26 = computeBasis26Series(allDisplay, lookback);

      // Tính Vol MA26 (dùng fullHistory làm ngữ cảnh để 55 nến đầu hiển thị không bị thiếu đường MA26)
      const fullVols = [...fullHistory.map((b) => b.volume), ...projectedKlines.map((b) => b.volume)];
      const offset = Math.max(0, fullHistory.length - displayHistory.length);
      const volMa26: number[] = [];
      for (let i = offset; i < fullVols.length; i++) {
        const start = Math.max(0, i - 25);
        let sum = 0;
        for (let j = start; j <= i; j++) sum += fullVols[j];
        volMa26.push(sum / (i - start + 1));
      }

      return {
        interval,
        summary: cached?.summary ?? null,
        pocPrice: cached?.pocPrice ?? 0,
        waveBasisMtf: cached?.waveBasisMtf,
        basis26,
        volMa26,
        historyBars: displayHistory.map((b) => ({
          openTime: b.openTime,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
        })),
        projectedBars: (cached?.dominantBars ?? []).map((b) => ({
          openTime: b.openTime,
          open: b.open,
          high: b.high,
          low: b.low,
          close: b.close,
          volume: b.volume,
          highBand: b.highBand,
          lowBand: b.lowBand,
        })),
      };
    };

    const d1 = buildSeries("1d", 1.5);
    const h1 = buildSeries("1h", 1.2);
    const m5 = buildSeries("5m", 0.35);

    const lastPrice =
      params.item?.lastPrice ??
      m5.historyBars[m5.historyBars.length - 1]?.close ??
      h1.historyBars[h1.historyBars.length - 1]?.close ??
      d1.historyBars[d1.historyBars.length - 1]?.close ??
      0;

    return {
      symbol: params.symbol,
      lastPrice,
      direction: params.item?.direction ?? h1.summary?.bias ?? "NEUTRAL",
      suggestedEntry: params.item?.suggestedEntry ?? lastPrice,
      stopLoss: params.item?.stopLoss ?? lastPrice * 0.97,
      takeProfit1: params.item?.takeProfit1 ?? lastPrice * 1.02,
      takeProfit3: params.item?.takeProfit3 ?? lastPrice * 1.05,
      timeframes: { d1, h1, m5 },
    };
  }

  private runWithCache(
    symbol: string,
    interval: "1d" | "1h" | "5m",
    rb: CandleRingBuffer,
    futureBarsCount: number,
    ttlMs: number,
    now: number,
    biasThresholdPct: number,
    htfRb?: CandleRingBuffer
  ): CachedTfAnalysis | null {
    const latest = rb.latest();
    if (!latest) return null;

    const cacheKey = `${symbol}:${interval}`;
    const cached = this.tfCache.get(cacheKey);
    if (ttlMs > 0 && cached && cached.lastBarOpenTime === latest.openTime && now - cached.computedAt < ttlMs) {
      return cached;
    }

    const bars = toKlines(rb.toArray());
    const htfBars = htfRb && htfRb.size >= 25 ? toKlines(htfRb.toArray()) : undefined;
    const analysis = runQuantumKineticFractal30(bars, {
      futureBarsCount,
      isCrypto: true,
      timeframe: interval,
      htfBars,
      cacheKey,
      lookbackHistory: bars.length,
    });

    const dom = analysis.scenarios.find((s) => s.id === "DOMINANT") ?? analysis.scenarios[0];
    if (!dom) return null;

    let rVol1h: number | undefined;
    let whaleTrapSignal: "LONG" | "SHORT" | null = null;
    let liqZones: StopHuntZone[] | undefined;
    let recentSweepDirs: Set<"LONG" | "SHORT"> | undefined;

    if (interval === "1h" && bars.length >= 30) {
      const last21 = bars.slice(-21);
      const curQ = last21[last21.length - 1]?.quoteVolume ?? 0;
      const ma20Q =
        last21.slice(0, -1).reduce((s, b) => s + (b.quoteVolume || 0), 0) /
        Math.max(1, last21.length - 1);
      rVol1h = ma20Q > 0 ? Math.round((curQ / ma20Q) * 100) / 100 : 1;

      const tachyon = calculateTachyonAnalytics(bars, "1h");
      if (tachyon?.absorptionStatus?.type === "BEAR_TRAP") whaleTrapSignal = "LONG";
      else if (tachyon?.absorptionStatus?.type === "BULL_TRAP") whaleTrapSignal = "SHORT";

      const cvdArr = computeCVDHistorical(bars);
      const cvdDivs = detectTrueCvdDivergences(bars, cvdArr);
      for (let i = cvdDivs.length - 1; i >= Math.max(0, cvdDivs.length - 4); i--) {
        const d = cvdDivs[i];
        if (!d) continue;
        if (d.type === "REGULAR_BULLISH" || d.type === "HIDDEN_BULLISH") whaleTrapSignal = whaleTrapSignal ?? "LONG";
        else if (d.type === "REGULAR_BEARISH" || d.type === "HIDDEN_BEARISH") whaleTrapSignal = whaleTrapSignal ?? "SHORT";
      }

      const stopHunt = computeStopHuntZones1h(bars, analysis.atrNow || latest.close * 0.015);
      liqZones = stopHunt.activeZones;
      recentSweepDirs = stopHunt.recentSweepDirs;
    }

    let ema20Trend: "LONG" | "SHORT" | "NEUTRAL" = "NEUTRAL";
    if (interval === "1d" && bars.length >= 20) {
      const k = 2 / 21;
      let ema = bars[0].close;
      for (let i = 1; i < bars.length; i++) ema = bars[i].close * k + ema * (1 - k);
      ema20Trend = bars[bars.length - 1].close >= ema ? "LONG" : "SHORT";
    }

    const result: CachedTfAnalysis = {
      lastBarOpenTime: latest.openTime,
      computedAt: now,
      atrNow: analysis.atrNow || latest.close * 0.015,
      pocPrice: analysis.pocPrice || 0,
      waveBasisMtf: analysis.waveBasisMtf,
      convictionTier: analysis.convictionTier,
      isTripleWaveAligned: analysis.isTripleWaveAligned,
      isLowConfidence: analysis.isLowConfidence,
      consensusRatio: analysis.consensusRatio,
      ema20Trend,
      smartBias: analysis.smartBias ?? 0,
      rVol1h,
      whaleTrapSignal,
      liqZones,
      recentSweepDirs,
      summary: {
        // Tôn trọng cầu dao an toàn isLowConfidence: không phát tín hiệu hướng khi lịch sử phân hóa
        bias: analysis.isLowConfidence ? "NEUTRAL" : resolveBias(dom.expectedReturnPct, biasThresholdPct),
        probability: Math.round(dom.probability * 10) / 10,
        expectedReturnPct: Math.round(dom.expectedReturnPct * 100) / 100,
        regime: analysis.smcStructure || "NEUTRAL",
        projectedBarsCount: dom.bars.length,
      },
      dominantBars: dom.bars,
    };

    this.tfCache.set(cacheKey, result);
    return result;
  }

  private buildRankingItem(params: {
    asset: CleanAssetItem;
    ana1d: CachedTfAnalysis;
    ana1h: CachedTfAnalysis;
    ana5m: CachedTfAnalysis | null;
    volSpike5m?: number;
    ret1hPct5m?: number;
    config: RiskAndEngineConfig;
    sectorInfo?: SectorSummary;
    now: number;
  }): ForecastRankingItem {
    const {
      asset,
      ana1d,
      ana1h,
      ana5m,
      volSpike5m = 1.0,
      ret1hPct5m = 0,
      config,
      sectorInfo,
      now,
    } = params;
    const curPrice = asset.lastPrice;
    const direction: DirectionBias = ana1h.summary.bias;
    const isLong = direction !== "SHORT";
    const tradeDir: "LONG" | "SHORT" = isLong ? "LONG" : "SHORT";

    const projBars = ana1h.dominantBars;
    let entry = curPrice;
    let sl = curPrice * (isLong ? 0.96 : 1.04);
    let tp1 = curPrice * (isLong ? 1.02 : 0.98);
    let tp2 = curPrice * (isLong ? 1.035 : 0.965);
    let tp3 = curPrice * (isLong ? 1.05 : 0.95);

    if (projBars.length > 0 && direction !== "NEUTRAL") {
      const bodiesLow = projBars.map((b) => Math.min(b.open, b.close));
      const bodiesHigh = projBars.map((b) => Math.max(b.open, b.close));
      const wicksLow = projBars.map((b) => b.low);
      const wicksHigh = projBars.map((b) => b.high);

      const minBody = Math.min(...bodiesLow);
      const maxBody = Math.max(...bodiesHigh);
      const minWick = Math.min(...wicksLow);
      const maxWick = Math.max(...wicksHigh);
      const safetyBuffer = ((maxWick - minWick) / projBars.length) * 0.5;

      const minSlGap = Math.max(curPrice * 0.015, ana1h.atrNow * 1.8);
      const maxSlGap = curPrice * 0.08;

      // Điểm vào lệnh tối ưu lấy từ vùng đỉnh/đáy dự phóng khung 5M (nếu nằm trong biên độ 2.2% quanh giá hiện tại)
      const bars5m = ana5m?.dominantBars ?? [];
      let entry5mExtreme = curPrice;
      if (bars5m.length > 0) {
        const bodies5m = bars5m.map((b) => (isLong ? Math.min(b.open, b.close) : Math.max(b.open, b.close)));
        const ext = isLong ? Math.min(...bodies5m) : Math.max(...bodies5m);
        if (ext > 0 && Math.abs(curPrice - ext) <= curPrice * 0.022) {
          entry5mExtreme = ext;
        }
      }

      if (isLong) {
        entry = entry5mExtreme <= curPrice ? entry5mExtreme : minBody > 0 && minBody <= curPrice * 1.015 ? minBody : curPrice;
        tp3 = maxBody > entry ? maxBody : entry * 1.06;
        tp1 = entry + (tp3 - entry) * 0.382;
        tp2 = entry + (tp3 - entry) * 0.618;
        const rawSl = minWick - safetyBuffer;
        const gap = Math.max(minSlGap, Math.min(maxSlGap, entry - rawSl));
        sl = entry - gap;
      } else {
        entry = entry5mExtreme >= curPrice ? entry5mExtreme : maxBody > 0 && maxBody >= curPrice * 0.985 ? maxBody : curPrice;
        tp3 = minBody > 0 && minBody < entry ? minBody : entry * 0.94;
        tp1 = entry - (entry - tp3) * 0.382;
        tp2 = entry - (entry - tp3) * 0.618;
        const rawSl = maxWick + safetyBuffer;
        const gap = Math.max(minSlGap, Math.min(maxSlGap, rawSl - entry));
        sl = entry + gap;
      }
    }

    // Lớp bảo vệ Liq Shield: nếu SL gốc nằm sát hoặc bên trong tường quét râu Pivot 1H (±0.5%–1.5%)
    // thì tự động nới SL ra sau mép ngoài tường +0.25% (trong ngưỡng SL <= 5.5% và R:R >= minRiskRewardRatio)
    let liqTag = "";
    if (direction !== "NEUTRAL" && ana1h.liqZones && ana1h.liqZones.length > 0 && entry > 0) {
      const riskWalls = ana1h.liqZones.filter((z) =>
        isLong ? z.direction === "LONG" && z.priceTop <= entry : z.direction === "SHORT" && z.priceBottom >= entry
      );
      let nearestWall: StopHuntZone | null = null;
      let minWallDist = Infinity;
      for (const w of riskWalls) {
        const edge = isLong ? w.priceBottom : w.priceTop;
        const dist = Math.abs(sl - edge) / entry;
        if (dist < minWallDist) {
          minWallDist = dist;
          nearestWall = w;
        }
      }
      if (nearestWall) {
        const outerEdge = isLong ? nearestWall.priceBottom : nearestWall.priceTop;
        const slInsideOrBefore = isLong ? sl >= outerEdge : sl <= outerEdge;
        const safeMarginPct = Math.abs(sl - outerEdge) / entry;
        if (slInsideOrBefore || safeMarginPct < 0.005) {
          const nudgedSl = isLong ? outerEdge * 0.9975 : outerEdge * 1.0025;
          const newGap = Math.abs(entry - nudgedSl);
          const newGapPct = newGap / entry;
          const newReward = Math.abs(tp3 - entry);
          const newRR = newGap > 0 ? newReward / newGap : 0;
          if (newGapPct <= 0.055 && newRR >= config.minRiskRewardRatio) {
            sl = nudgedSl;
            liqTag = " + Né Liq";
          }
        }
      }
    }

    const risk = Math.abs(entry - sl);
    const reward = Math.abs(tp3 - entry);
    const rr = risk > 0 ? Math.round((reward / risk) * 100) / 100 : 1.0;
    const slDistancePct = entry > 0 ? Math.round((risk / entry) * 10000) / 100 : 3.5;

    // Tính đòn bẩy tối ưu vốn: bám sát từ Entry đến SL + đệm 2.0% (dự phòng MMR thực tế altcoin ~1.5% + phí + 0.5% an toàn ngoài SL)
    const totalRiskBuffer = slDistancePct + 2.0;
    let optimalLeverage = Math.max(1, Math.min(20, Math.floor(100 / Math.max(1, totalRiskBuffer))));
    while (optimalLeverage > 1) {
      const mmrConservative = 0.015;
      const liq =
        tradeDir === "LONG"
          ? entry * (1 - 1 / optimalLeverage + mmrConservative)
          : entry * (1 + 1 / optimalLeverage - mmrConservative);
      const minSafeDist = Math.abs(sl) * 0.005;
      const isSafe = isLong ? liq <= sl - minSafeDist : liq >= sl + minSafeDist;
      if (isSafe) break;
      optimalLeverage--;
    }
    const liquidationPrice = getLiquidation(entry, optimalLeverage, tradeDir);

    const entryDriftPct = entry > 0 ? Math.round((Math.abs(curPrice - entry) / entry) * 10000) / 100 : 0;
    const currentRisk = Math.abs(curPrice - sl);
    const currentReward = isLong ? tp3 - curPrice : curPrice - tp3;
    const effectiveRR =
      currentRisk > 0 && currentReward > 0 ? Math.round((currentReward / currentRisk) * 100) / 100 : 0;

    // Chấm điểm hợp nhất [0 - 100]
    let score = 0;
    const probScore1H = Math.min(
      40,
      (ana1h.summary.probability / 100) * 32 + Math.min(8, Math.abs(ana1h.summary.expectedReturnPct))
    );
    score += direction === "NEUTRAL" ? probScore1H * 0.4 : probScore1H;

    // Khung 1D: Nếu ngược pha 1D trừ nặng hoặc không cộng điểm
    const is1dOpposite =
      direction !== "NEUTRAL" && ana1d.summary.bias !== "NEUTRAL" && ana1d.summary.bias !== direction;
    if (direction !== "NEUTRAL") {
      if (ana1d.summary.bias === direction) score += 25;
      else if (ana1d.summary.bias === "NEUTRAL") score += 12;
    }

    const is5mAligned = ana5m !== null && direction !== "NEUTRAL" && ana5m.summary.bias === direction;
    if (is5mAligned) score += 12;
    else if (ana5m?.summary.bias === "NEUTRAL") score += 5;

    if (asset.takerBuyPct1h !== null && direction !== "NEUTRAL") {
      if (isLong && asset.takerBuyPct1h >= 52) score += 8;
      else if (!isLong && asset.takerBuyPct1h <= 48) score += 8;
    }

    score += Math.min(20, (effectiveRR > 0 ? effectiveRR : rr) * 5);
    if (direction !== "NEUTRAL") {
      if ((isLong && asset.rsVsBtc24h > 0) || (!isLong && asset.rsVsBtc24h < 0)) {
        score += 5;
      }
      // Cộng điểm hội tụ lượng tử từ lõi ChronoFractal gốc + động lượng dẫn trước CVD/Tachyon
      if (ana1h.convictionTier === "ROYAL_SNIPER") score += 6;
      else if (ana1h.convictionTier === "HIGH_CONVICTION") score += 3;
      if (ana1h.isTripleWaveAligned) score += 4;
      const sb = ana1h.smartBias ?? 0;
      if ((isLong && sb >= 0.25) || (!isLong && sb <= -0.25)) {
        score += 3;
      }
    }

    const sb = ana1h.smartBias ?? 0;
    const hasSweepBonus =
      direction !== "NEUTRAL" &&
      Boolean(ana1h.recentSweepDirs?.has(isLong ? "SHORT" : "LONG"));
    if (hasSweepBonus) score += 4;
    if (direction !== "NEUTRAL" && ana1h.whaleTrapSignal === direction) score += 5;

    // Hội tụ Sức mạnh Ngành & Leader kéo ngành (Sector Confluence Bonus)
    let sectorTag = "";
    let isSectorAligned = false;
    if (direction !== "NEUTRAL" && sectorInfo) {
      const secTrend = sectorInfo.weightedChange24hPct;
      isSectorAligned = (isLong && secTrend >= 1.5) || (!isLong && secTrend <= -1.5);
      const isSectorOpposite = (isLong && secTrend <= -3.0) || (!isLong && secTrend >= 3.0);
      const isSectorLeader = sectorInfo.leaderSymbol === asset.symbol;
      if (isSectorAligned) {
        score += 4;
        if (isSectorLeader) {
          score += 4;
          sectorTag = " [Leader Ngành]";
        } else {
          sectorTag = " [Thuận sóng Ngành]";
        }
      } else if (isSectorOpposite) {
        score -= 5;
      }
    }

    const isSuper =
      direction !== "NEUTRAL" &&
      Boolean(ana1h.isTripleWaveAligned) &&
      (ana1h.consensusRatio ?? 0) >= 0.75 &&
      ana1h.summary.probability >= 78;

    const finalScore = Math.max(0, Math.min(100, Math.round(score)));
    const tier: SignalTier =
      isSuper || finalScore >= 80 ? "S-TIER" : finalScore >= 68 ? "A-TIER" : finalScore >= 52 ? "WATCH" : "AVOID";

    const is1dEmaAligned =
      direction === "NEUTRAL" ||
      !ana1d.ema20Trend ||
      ana1d.ema20Trend === "NEUTRAL" ||
      ana1d.ema20Trend === direction;
    const consensusOk = ana1h.consensusRatio === undefined || ana1h.consensusRatio >= 0.72;
    const probReq = Math.max(config.minForecastProbability, 72);

    let triggerState: EntryTriggerState = "WATCHING";
    let triggerReason = "Chờ hội tụ đủ điều kiện đa khung";

    const meets1H =
      direction !== "NEUTRAL" &&
      is1dEmaAligned &&
      consensusOk &&
      ana1h.summary.probability >= probReq &&
      rr >= config.minRiskRewardRatio;

    const pastTp1 = isLong ? curPrice >= tp1 : curPrice <= tp1;
    const smartBias = sb;
    const is1dAligned = direction !== "NEUTRAL" && ana1d.summary.bias === direction;
    const isSmartFlowSupport =
      direction !== "NEUTRAL" && ((isLong && smartBias >= 0.02) || (!isLong && smartBias <= -0.02));
    const isSmartFlowNotOpposite =
      direction !== "NEUTRAL" && ((isLong && smartBias > -0.25) || (!isLong && smartBias < 0.25));
    const rVol1h = ana1h.rVol1h ?? 1;
    const nearPoc =
      ana1h.pocPrice > 0 && curPrice > 0 && Math.abs(curPrice - ana1h.pocPrice) / curPrice <= 0.015;

    const ch1WhaleTrap = meets1H && ana1h.whaleTrapSignal === direction;
    const ch2Sweep = meets1H && hasSweepBonus && isSmartFlowSupport;
    const ch3RsBreak =
      meets1H &&
      rVol1h >= 1.25 &&
      isSmartFlowSupport &&
      ((isLong && asset.rsVsBtc24h >= 2.5) || (!isLong && asset.rsVsBtc24h <= -2.5));
    const ch4SectorPoc = meets1H && !is1dOpposite && isSectorAligned && nearPoc;
    const ch5Trend = meets1H && is1dAligned && isSmartFlowNotOpposite;

    let activeChannelTag = "";
    if (ch1WhaleTrap) activeChannelTag = "[Kênh Whale Trap]";
    else if (ch2Sweep) activeChannelTag = "[Kênh Sweep Liq]";
    else if (ch3RsBreak) activeChannelTag = "[Kênh RS Breakout]";
    else if (ch4SectorPoc) activeChannelTag = "[Kênh Sector POC]";
    else if (ch5Trend) activeChannelTag = "[Kênh Trend]";

    const isPocBlocked =
      ana1h.pocPrice > 0 &&
      !ch4SectorPoc &&
      ((isLong && entry < ana1h.pocPrice && ana1h.pocPrice - entry < risk * 0.35) ||
        (!isLong && entry > ana1h.pocPrice && entry - ana1h.pocPrice < risk * 0.35));

    if (!meets1H || finalScore < 56) {
      triggerState = "WATCHING";
      triggerReason =
        direction === "NEUTRAL"
          ? "Khung 1H đi ngang trung tính"
          : `Chưa đủ độ tin cậy (Điểm ${finalScore}, Prob 1H ${ana1h.summary.probability}%, R:R 1:${rr})`;
    } else if (!activeChannelTag) {
      triggerState = "WATCHING";
      triggerReason = is1dOpposite
        ? `Ngược 1D (${ana1d.summary.bias}) và chưa có tín hiệu Whale Trap / Sweep / RS Breakout`
        : `Chưa đạt 1 trong 5 kênh kích hoạt (1D ${ana1d.summary.bias}, RS ${asset.rsVsBtc24h >= 0 ? "+" : ""}${asset.rsVsBtc24h.toFixed(1)}%, CVD ${smartBias >= 0 ? "+" : ""}${smartBias.toFixed(2)})`;
    } else if (isPocBlocked) {
      triggerState = "WATCHING";
      triggerReason = `Vướng tường cản POC @ ${smartRound(ana1h.pocPrice, curPrice)} ngay sát điểm vào`;
    } else if (pastTp1 || effectiveRR < config.minRiskRewardRatio * 0.8) {
      triggerState = "CHASE_BLOCKED";
      triggerReason = `Entry đã trôi ${entryDriftPct}% (R:R thực tế còn 1:${effectiveRR})`;
    } else if (ana5m === null) {
      triggerState = "WAITING_PULLBACK";
      triggerReason = `${activeChannelTag}${liqTag} — Đang đồng bộ nến 5M xác nhận cò súng`;
    } else if (entryDriftPct <= config.maxEntryDriftPct) {
      if (is5mAligned) {
        triggerState = "GOLDEN_TRIGGER";
        triggerReason = `${activeChannelTag}${liqTag} Đồng pha ${direction} tại vùng Entry 5M tối ưu${sectorTag}`;
      } else {
        triggerState = "WAITING_PULLBACK";
        triggerReason = `${activeChannelTag}${liqTag} Đạt chuẩn ${direction} nhưng 5M đang ${ana5m.summary.bias}`;
      }
    } else {
      triggerState = "WAITING_PULLBACK";
      triggerReason = `${activeChannelTag}${liqTag} Chờ hồi về vùng Entry 5M (lệch ${entryDriftPct}%)`;
    }

    return {
      symbol: asset.symbol,
      sector: asset.sector,
      tier,
      score: finalScore,
      direction,
      triggerState,
      triggerReason,
      lastPrice: curPrice,
      suggestedEntry: smartRound(entry, curPrice),
      stopLoss: smartRound(sl, curPrice),
      takeProfit1: smartRound(tp1, curPrice),
      takeProfit2: smartRound(tp2, curPrice),
      takeProfit3: smartRound(tp3, curPrice),
      projectedTarget1H: smartRound(tp3, curPrice),
      riskRewardRatio: rr,
      effectiveRRAtCurrentPrice: effectiveRR,
      entryDriftPct,
      slDistancePct,
      optimalLeverage,
      liquidationPrice: smartRound(liquidationPrice, curPrice),
      tf1d: ana1d.summary,
      tf1h: ana1h.summary,
      tf5m: ana5m?.summary ?? null,
      fundingRatePct: asset.fundingRatePct,
      openInterestUsd: asset.openInterestUsd,
      takerBuyPct1h: asset.takerBuyPct1h,
      rVol1h: ana1h.rVol1h ?? null,
      rOi1h: asset.rOi1h ?? null,
      oiChange1hPct: asset.oiChange1hPct ?? null,
      oiRegime: asset.oiRegime ?? null,
      oiReady: asset.oiReady ?? false,
      isSuper,
      rsVsBtc24h: asset.rsVsBtc24h,
      smartBias: Math.round(smartBias * 1000) / 1000,
      pocPrice: ana1h.pocPrice > 0 ? smartRound(ana1h.pocPrice, curPrice) : 0,
      volSpike5m: Math.round(volSpike5m * 1000) / 1000,
      ret1hPct5m: Math.round(ret1hPct5m * 1000) / 1000,
      updatedAt: now,
    };
  }
}
