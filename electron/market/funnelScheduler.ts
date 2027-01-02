import pLimit from "p-limit";
import { CRYPTO_SECTORS } from "../../src/core/cryptoSectors";
import type { CircuitBreaker } from "../core/circuitBreaker";
import { CandleRingBuffer, type RingBufferCandle } from "../core/ringBuffer";
import type { CandleRow, LocalDatabase, RiskAndEngineConfig } from "../storage/sqlite";
import {
  MultiTimeframeForecastEngine,
  type ForecastSnapshot,
  type SymbolChartsBundle,
} from "../forecast/multiTimeframeEngine";
import {
  analyzeSingleAsset,
  type SingleAssetAnalysisBundle,
  type SingleAssetInterval,
} from "../forecast/singleAssetAnalyzer";
import { BinanceFapiClient, BinanceFuturesStream, type FundingSnapshot, type SymbolExchangeSpec } from "./binanceFapi";
import {
  filterAndGroupBySector,
  type CleanAssetItem,
  type JunkFilterResult,
  type OiFlowRegime,
  type RawTicker24h,
  type SectorSummary,
} from "./junkFilter";

/**
 * Phễu V13 Đa Kênh Chất Lượng Động (trần mặc định maxTotal = 120 mã, không nhồi rác):
 * - Luôn giữ toàn bộ mã đang có lệnh mở (openOrderSymbols).
 * - Khi có dữ liệu nến 1H/1D (ringBuffers >= 55 nến 1H), lọc chính xác qua 4 Lỗ Phễu chuyên biệt:
 *   L1: Thanh khoản khỏe (>= 15M) & ATR14 >= 1.6%
 *   L2: Đồng pha 1D + 1H (EMA20/EMA50) & ATR14 >= 1.44%
 *   L3: Bùng nổ dòng tiền (R-Vol 1H >= 1.4x hoặc Phá vỡ 6H mới) & ATR14 >= 1.44%
 *   L4: Bung biên độ / Tách đàn (BBWidth >= 6% hoặc |RS vs BTC| >= 2.5%) & ATR14 >= 1.6%
 *   L5: Khe hẹp vốn lớn (>= 30M) đồng pha 1D+1H & Phá vỡ 6H & ATR14 >= 1.2%
 * - Khi chu kỳ đầu mới khởi động app chưa có nến 1H trong RAM, fallback sang 5 nguồn 24h để nạp mồi nến.
 */
export interface FunnelHoleBreakdown {
  mode: "V13" | "WARMUP";
  openOrders: number;
  l1LiquidTrend: number;
  l2Align1d1h: number;
  l3SurgeBreak: number;
  l4ExpansionRs: number;
  l5MegaBreak: number;
  totalPassed: number;
  selectedCount: number;
}

export function selectSmartCandidatesWithStats(params: {
  cleanAssets: CleanAssetItem[];
  sectors: SectorSummary[];
  openOrderSymbols: string[];
  maxTotal?: number;
  ringBuffers?: Map<string, CandleRingBuffer>;
}): { picked: CleanAssetItem[]; breakdown: FunnelHoleBreakdown } {
  const maxTotal = Math.max(20, params.maxTotal ?? 120);
  const assetBySym = new Map(params.cleanAssets.map((a) => [a.symbol, a]));
  const openSet = new Set(params.openOrderSymbols);

  // Chế độ V13 chuẩn khi có ringBuffers đã nạp nến 1H
  if (params.ringBuffers && params.ringBuffers.size > 0) {
    const scored: Array<{ item: CleanAssetItem; score: number }> = [];
    const coldAssets: CleanAssetItem[] = [];
    let openCnt = 0;
    let l1Cnt = 0;
    let l2Cnt = 0;
    let l3Cnt = 0;
    let l4Cnt = 0;
    let l5Cnt = 0;

    for (const ca of params.cleanAssets) {
      if (openSet.has(ca.symbol)) {
        openCnt++;
        scored.push({ item: ca, score: 999_999 });
        continue;
      }

      const rb1h = params.ringBuffers.get(`${ca.symbol}:1h`);
      if (!rb1h || rb1h.size < 55) {
        coldAssets.push(ca);
        continue;
      }

      const h1 = rb1h.toArray();
      const i = h1.length - 1;
      const cur = h1[i]!;

      let tr14 = 0;
      for (let k = i - 13; k <= i; k++) {
        const b = h1[k]!;
        const pc = h1[k - 1]!.close;
        tr14 += Math.max(b.high - b.low, Math.abs(b.high - pc), Math.abs(b.low - pc));
      }
      const atrPct14 = cur.close > 0 ? ((tr14 / 14) / cur.close) * 100 : 0;

      let ema20 = h1[i - 49]!.close;
      let ema50 = ema20;
      for (let k = i - 48; k <= i; k++) {
        const c = h1[k]!.close;
        ema20 = ema20 + (2 / 21) * (c - ema20);
        ema50 = ema50 + (2 / 51) * (c - ema50);
      }
      const trend1h = (cur.close > ema20 && ema20 > ema50) || (cur.close < ema20 && ema20 < ema50);

      let trend1d = false;
      const rb1d = params.ringBuffers.get(`${ca.symbol}:1d`);
      if (rb1d && rb1d.size >= 26) {
        const d1 = rb1d.toArray();
        const dEnd = d1.length - 1;
        let ema20d = d1[dEnd - 25]!.close;
        for (let k = dEnd - 24; k <= dEnd; k++) {
          ema20d = ema20d + (2 / 21) * (d1[k]!.close - ema20d);
        }
        trend1d = (cur.close > ema20d && cur.close > ema50) || (cur.close < ema20d && cur.close < ema50);
      }

      let sumV26 = 0;
      for (let k = i - 26; k < i; k++) sumV26 += h1[k]!.volume;
      const ma26 = sumV26 / 26;
      const rVol1h = ma26 > 0 ? cur.volume / ma26 : 1;

      let hi6 = -Infinity;
      let lo6 = Infinity;
      for (let k = i - 6; k < i; k++) {
        if (h1[k]!.high > hi6) hi6 = h1[k]!.high;
        if (h1[k]!.low < lo6) lo6 = h1[k]!.low;
      }
      const freshBreak1h = rVol1h >= 1.3 && (cur.close > hi6 || cur.close < lo6);

      let sum20 = 0;
      for (let k = i - 19; k <= i; k++) sum20 += h1[k]!.close;
      const mean20 = sum20 / 20;
      let sq = 0;
      for (let k = i - 19; k <= i; k++) sq += (h1[k]!.close - mean20) ** 2;
      const bbWidth20 = mean20 > 0 ? ((4 * Math.sqrt(sq / 20)) / mean20) * 100 : 0;

      const rsAbs = Math.abs(ca.rsVsBtc24h);
      const passL1 = ca.quoteVolume24h >= 15_000_000 && atrPct14 >= 1.6;
      const passL2 = trend1d && trend1h && atrPct14 >= 1.44;
      const passL3 = (rVol1h >= 1.4 || freshBreak1h) && atrPct14 >= 1.44;
      const passL4 = (bbWidth20 >= 6.0 || rsAbs >= 2.5) && atrPct14 >= 1.6;
      const passL5 = ca.quoteVolume24h >= 30_000_000 && atrPct14 >= 1.2 && trend1d && trend1h && freshBreak1h;

      if (passL1) l1Cnt++;
      if (passL2) l2Cnt++;
      if (passL3) l3Cnt++;
      if (passL4) l4Cnt++;
      if (passL5) l5Cnt++;

      if (passL1 || passL2 || passL3 || passL4 || passL5) {
        const score =
          atrPct14 * 25 +
          (trend1d && trend1h ? 15 : 0) +
          Math.min(18, Math.max(0, (rVol1h - 1) * 10)) +
          Math.min(10, rsAbs * 2) +
          (ca.quoteVolume24h >= 15_000_000 ? 6 : 0);
        scored.push({ item: ca, score });
      }
    }

    if (scored.length > 0 && coldAssets.length < params.cleanAssets.length * 0.7) {
      scored.sort((a, b) => b.score - a.score);
      const selected = scored.slice(0, maxTotal).map((s) => s.item);
      return {
        picked: selected,
        breakdown: {
          mode: "V13",
          openOrders: openCnt,
          l1LiquidTrend: l1Cnt,
          l2Align1d1h: l2Cnt,
          l3SurgeBreak: l3Cnt,
          l4ExpansionRs: l4Cnt,
          l5MegaBreak: l5Cnt,
          totalPassed: scored.length,
          selectedCount: selected.length,
        },
      };
    }
  }

  const picked: CleanAssetItem[] = [];
  const seen = new Set<string>();
  const pushSym = (sym: string) => {
    if (seen.has(sym)) return;
    const item = assetBySym.get(sym);
    if (!item) return;
    seen.add(sym);
    picked.push(item);
  };

  for (const sym of params.openOrderSymbols) pushSym(sym);
  const openCnt = picked.length;

  for (const asset of params.cleanAssets.slice(0, 25)) {
    if (picked.length >= maxTotal) break;
    pushSym(asset.symbol);
  }
  const topVolCnt = picked.length - openCnt;

  const topSectors = [...params.sectors].sort(
    (a, b) => Math.abs(b.weightedChange24hPct) - Math.abs(a.weightedChange24hPct)
  );
  let leaderAdded = 0;
  for (const sec of topSectors) {
    if (leaderAdded >= 15 || picked.length >= maxTotal) break;
    if (sec.leaderSymbol && !seen.has(sec.leaderSymbol)) {
      pushSym(sec.leaderSymbol);
      leaderAdded++;
    }
  }

  const rsBreakouts = params.cleanAssets
    .filter((a) => !seen.has(a.symbol) && Math.abs(a.rsVsBtc24h) >= 1.5)
    .sort(
      (a, b) =>
        Math.abs(b.rsVsBtc24h) * 0.7 + b.volatility24hPct * 0.3 - (Math.abs(a.rsVsBtc24h) * 0.7 + a.volatility24hPct * 0.3)
    );
  let rsAdded = 0;
  for (const asset of rsBreakouts) {
    if (rsAdded >= 10 || picked.length >= maxTotal) break;
    pushSym(asset.symbol);
    rsAdded++;
  }

  const maxTrades = Math.max(1, ...params.cleanAssets.map((a) => a.tradesCount24h));
  const fundingAndTrades = params.cleanAssets
    .filter((a) => !seen.has(a.symbol))
    .sort((a, b) => {
      const scoreA = Math.abs(a.fundingRatePct ?? 0) * 100 + (a.tradesCount24h / maxTrades) * 2;
      const scoreB = Math.abs(b.fundingRatePct ?? 0) * 100 + (b.tradesCount24h / maxTrades) * 2;
      return scoreB - scoreA;
    });
  let fAdded = 0;
  for (const asset of fundingAndTrades) {
    if (fAdded >= 10 || picked.length >= maxTotal) break;
    pushSym(asset.symbol);
    fAdded++;
  }

  const activeFallback = params.cleanAssets
    .filter((a) => !seen.has(a.symbol) && a.volatility24hPct >= 3.5)
    .sort((a, b) => b.volatility24hPct - a.volatility24hPct);
  for (const asset of activeFallback) {
    if (picked.length >= maxTotal) break;
    pushSym(asset.symbol);
  }

  return {
    picked,
    breakdown: {
      mode: "WARMUP",
      openOrders: openCnt,
      l1LiquidTrend: topVolCnt,
      l2Align1d1h: leaderAdded,
      l3SurgeBreak: fAdded,
      l4ExpansionRs: rsAdded,
      l5MegaBreak: 0,
      totalPassed: picked.length,
      selectedCount: picked.length,
    },
  };
}

export function selectSmartCandidates(params: {
  cleanAssets: CleanAssetItem[];
  sectors: SectorSummary[];
  openOrderSymbols: string[];
  maxTotal?: number;
  ringBuffers?: Map<string, CandleRingBuffer>;
}): CleanAssetItem[] {
  return selectSmartCandidatesWithStats(params).picked;
}

export interface TierSyncState {
  lastSyncAt: number | null;
  syncedSymbols: number;
  inProgress: boolean;
  lastError: string | null;
}

export interface MarketMonitorSnapshot {
  wsConnected: boolean;
  wsLastPacketAt: number;
  wsTickerCount: number;
  funnelCandidateCount?: number;
  funnelBreakdown?: FunnelHoleBreakdown | null;
  filterResult: JunkFilterResult | null;
  tiers: {
    tf1d: TierSyncState;
    tf1h: TierSyncState;
    tf5m: TierSyncState;
  };
  candleCoverage: Record<
    string,
    {
      d1: number;
      h1: number;
      m5: number;
      ready: boolean;
      rVol1h?: number | null;
      rOi1h?: number | null;
      oiChange1hPct?: number | null;
      oiRegime?: OiFlowRegime | null;
      oiReady?: boolean;
    }
  >;
}

/**
 * Bộ điều phối Phễu Đa Nhịp (1D -> 1H -> 5M) có cơ chế tự bù nến thiếu (Missing-Tier Backfill),
 * đồng bộ Funding Rate (1 request/phút) và Open Interest (Top 25 mã mỗi 5 phút).
 */
export class FunnelScheduler {
  private readonly db: LocalDatabase;
  private readonly fapi: BinanceFapiClient;
  private readonly stream: BinanceFuturesStream;
  private readonly ringBuffers: Map<string, CandleRingBuffer>;
  private readonly forecastEngine = new MultiTimeframeForecastEngine();
  private readonly klineConcurrency = pLimit(4);
  private readonly oiConcurrency = pLimit(6);

  private tradableSet: Set<string> | undefined;
  private exchangeSpecs = new Map<string, SymbolExchangeSpec>();
  private lastFilterResult: JunkFilterResult | null = null;
  private lastFunnelCandidateCount = 0;
  private lastFunnelBreakdown: FunnelHoleBreakdown | null = null;
  private lastForecastSnapshot: ForecastSnapshot | null = null;
  private lastExchangeInfoAt = 0;
  private lastOiSyncAt = 0;
  private lastVndRateAt = 0;
  private lastRestFallbackAt = 0;
  private restFallbackInFlight = false;
  private usdtVndRate = 25_500;
  private focusedSymbol = "BTCUSDT";
  private focusedInterval: SingleAssetInterval = "1h";
  private lastSingleAnalysis: SingleAssetAnalysisBundle | null = null;

  private fundingMap = new Map<string, FundingSnapshot>();
  private openInterestMap = new Map<string, number>();
  private oiHistoryMap = new Map<string, Array<{ timestamp: number; oiCoin: number; oiUsd: number }>>();
  private oiDbHydrated = new Set<string>();

  private readonly tierState: MarketMonitorSnapshot["tiers"] = {
    tf1d: { lastSyncAt: null, syncedSymbols: 0, inProgress: false, lastError: null },
    tf1h: { lastSyncAt: null, syncedSymbols: 0, inProgress: false, lastError: null },
    tf5m: { lastSyncAt: null, syncedSymbols: 0, inProgress: false, lastError: null },
  };

  private readonly onSnapshot: (snap: MarketMonitorSnapshot) => void;
  private readonly onForecast?: (forecast: ForecastSnapshot) => void;
  private readonly onSingleAnalysis?: (bundle: SingleAssetAnalysisBundle) => void;

  constructor(params: {
    db: LocalDatabase;
    breaker: CircuitBreaker;
    ringBuffers: Map<string, CandleRingBuffer>;
    onSnapshot: (snap: MarketMonitorSnapshot) => void;
    onForecast?: (forecast: ForecastSnapshot) => void;
    onSingleAnalysis?: (bundle: SingleAssetAnalysisBundle) => void;
  }) {
    this.db = params.db;
    this.fapi = new BinanceFapiClient(params.breaker);
    this.ringBuffers = params.ringBuffers;
    this.onSnapshot = params.onSnapshot;
    this.onForecast = params.onForecast;
    this.onSingleAnalysis = params.onSingleAnalysis;
    this.stream = new BinanceFuturesStream((level, msg) => {
      this.db.appendLog(level, "ws-fapi", msg);
    });
  }

  startStream(): void {
    this.stream.start();
  }

  stopStream(): void {
    this.stream.stop();
  }

  getForecastSnapshot(): ForecastSnapshot | null {
    return this.lastForecastSnapshot;
  }

  getLivePricesRecord(): Record<string, { p: number; c: number }> {
    const out: Record<string, { p: number; c: number }> = {};
    for (const item of this.lastFilterResult?.cleanAssets ?? []) {
      const t = this.stream.tickers.get(item.symbol);
      if (t && t.lastPrice > 0) {
        out[item.symbol] = { p: t.lastPrice, c: t.priceChangePercent };
      }
    }
    const focusT = this.stream.tickers.get(this.focusedSymbol);
    if (focusT && focusT.lastPrice > 0) {
      out[this.focusedSymbol] = { p: focusT.lastPrice, c: focusT.priceChangePercent };
    }
    return out;
  }

  getTradableSymbols(): string[] {
    if (this.tradableSet && this.tradableSet.size > 0) {
      return Array.from(this.tradableSet).sort();
    }
    return Array.from(this.stream.tickers.keys()).sort();
  }

  getLastSingleAnalysis(): SingleAssetAnalysisBundle | null {
    return this.lastSingleAnalysis;
  }

  async setFocusedAsset(
    rawSymbol: string,
    interval: SingleAssetInterval
  ): Promise<{ ok: boolean; error?: string; bundle?: SingleAssetAnalysisBundle | null }> {
    let sym = rawSymbol.trim().toUpperCase();
    if (!sym) return { ok: false, error: "Vui lòng nhập mã hợp lệ." };
    if (!this.tradableSet || this.tradableSet.size === 0) {
      try {
        this.exchangeSpecs = await this.fapi.fetchTradablePerpSpecs();
        this.tradableSet = new Set(this.exchangeSpecs.keys());
        this.lastExchangeInfoAt = Date.now();
      } catch {
        // fallback kiểm tra tickers nếu exchangeInfo tạm lỗi
      }
    }
    if (this.tradableSet && this.tradableSet.size > 0 && !this.tradableSet.has(sym)) {
      if (!sym.endsWith("USDT") && this.tradableSet.has(`${sym}USDT`)) {
        sym = `${sym}USDT`;
      } else {
        return { ok: false, error: `Mã ${sym} không tồn tại trong danh sách Perpetual USDT-M Binance.` };
      }
    }
    this.focusedSymbol = sym;
    this.focusedInterval = interval;
    const res = await this.analyzeFocusedAsset(sym, interval, true);
    if (!res.bundle) {
      return { ok: false, error: res.error ?? `Không thể phân tích ${sym} lúc này.` };
    }
    return { ok: true, bundle: res.bundle };
  }

  private async analyzeFocusedAsset(
    sym: string,
    interval: SingleAssetInterval,
    forcePullLatest: boolean
  ): Promise<{ bundle: SingleAssetAnalysisBundle | null; error?: string }> {
    let lastPullErr: string | undefined;
    try {
      const pull = async (tf: "1d" | "4h" | "1h" | "15m" | "5m", fullLimit: number) => {
        try {
          const rb = this.ringBuffers.get(`${sym}:${tf}`);
          if (!rb || rb.size < 160) {
            const bars = await this.fapi.fetchKlines(sym, tf, fullLimit);
            if (bars.length > 0) this.upsertRingBuffer(sym, tf, bars);
          } else if (forcePullLatest) {
            const bars = await this.fapi.fetchKlines(sym, tf, 15);
            if (bars.length > 0) this.upsertRingBuffer(sym, tf, bars);
          }
        } catch (err) {
          lastPullErr = err instanceof Error ? err.message : String(err);
        }
      };

      const uniqueTfs = Array.from(new Set<SingleAssetInterval | "1d" | "1h" | "5m">([interval, "1d", "1h", "5m"]));
      await Promise.all(uniqueTfs.map((tf) => pull(tf, 500)));

      let ticker = this.stream.tickers.get(sym);
      if (!ticker) {
        try {
          const all = await this.fapi.fetch24hrTickers();
          for (const t of all) this.stream.tickers.set(t.symbol, t);
          ticker = this.stream.tickers.get(sym);
        } catch {
          // fallback sang giá đóng cửa nến mới nhất
        }
      }

      const lastPrice = ticker?.lastPrice ?? this.ringBuffers.get(`${sym}:${interval}`)?.latest()?.close ?? 0;
      if (!this.openInterestMap.has(sym) && lastPrice > 0) {
        try {
          const contracts = await this.fapi.fetchOpenInterestContracts(sym);
          if (contracts > 0) this.openInterestMap.set(sym, contracts * lastPrice);
        } catch {
          // ignore
        }
      }

      const mainBars = this.ringBuffers.get(`${sym}:${interval}`)?.toArray() ?? [];
      if (mainBars.length < 100) {
        return {
          bundle: null,
          error: lastPullErr
            ? `Lỗi tải nến ${sym} (${interval.toUpperCase()}): ${lastPullErr}`
            : `Mã ${sym} chưa đủ 100 nến khung ${interval.toUpperCase()} (hiện có ${mainBars.length} nến).`,
        };
      }

      const d1Bars = this.ringBuffers.get(`${sym}:1d`)?.toArray() ?? [];
      const h1Bars = this.ringBuffers.get(`${sym}:1h`)?.toArray() ?? [];
      const m5Bars = this.ringBuffers.get(`${sym}:5m`)?.toArray() ?? [];

      const bundle = analyzeSingleAsset({
        symbol: sym,
        interval,
        mainBars,
        d1Bars,
        h1Bars,
        m5Bars,
        lastPrice,
        change24hPct: ticker?.priceChangePercent ?? 0,
        quoteVolume24h: ticker?.quoteVolume ?? 0,
        fundingRatePct: this.fundingMap.get(sym)?.lastFundingRatePct ?? null,
        openInterestUsd: this.openInterestMap.get(sym) ?? null,
        spec: this.exchangeSpecs.get(sym),
      });

      if (bundle) {
        this.lastSingleAnalysis = bundle;
        this.onSingleAnalysis?.(bundle);
      }
      return { bundle };
    } catch (err) {
      return {
        bundle: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  getSymbolSpecs(): Map<string, SymbolExchangeSpec> {
    return this.exchangeSpecs;
  }

  getUsdtVndRate(): number {
    return this.usdtVndRate;
  }

  pruneRamCaches(): { removedBuffers: number; removedForecasts: number } {
    const keep = new Set<string>();
    for (const a of this.lastFilterResult?.cleanAssets ?? []) keep.add(a.symbol);
    for (const o of this.db.getOrders(50)) {
      if (o.status === "ACTIVE" || o.status === "PENDING") keep.add(o.symbol);
    }
    if (this.focusedSymbol) keep.add(this.focusedSymbol);
    if (keep.size === 0) return { removedBuffers: 0, removedForecasts: 0 };

    let removedBuffers = 0;
    for (const key of this.ringBuffers.keys()) {
      const sym = key.split(":")[0];
      if (!keep.has(sym)) {
        this.ringBuffers.delete(key);
        removedBuffers++;
      }
    }
    const removedForecasts = this.forecastEngine.evictUnusedCache(keep);
    return { removedBuffers, removedForecasts };
  }

  async ensureFreshPricesFallback(force = false): Promise<void> {
    const now = Date.now();
    const wsStale =
      !this.stream.isConnected ||
      this.stream.lastPacketAt === 0 ||
      now - this.stream.lastPacketAt > 5_000;
    if (!force && (!wsStale || this.restFallbackInFlight || now - this.lastRestFallbackAt < 3_000)) {
      return;
    }
    if (this.restFallbackInFlight) return;
    this.restFallbackInFlight = true;
    this.lastRestFallbackAt = now;
    try {
      const fresh = await this.fapi.fetch24hrTickers();
      const ts = Date.now();
      for (const t of fresh) {
        this.stream.tickers.set(t.symbol, { ...t, updatedAt: ts });
      }
    } catch {
      // Giữ nguyên dữ liệu hiện có nếu REST tạm thời lỗi
    } finally {
      this.restFallbackInFlight = false;
    }
  }

  getPriceMap(): Map<string, number> {
    const map = new Map<string, number>();
    for (const [sym, t] of this.stream.tickers.entries()) {
      if (t.lastPrice > 0) map.set(sym, t.lastPrice);
    }
    return map;
  }

  async getSymbolChartBundle(symbol: string): Promise<SymbolChartsBundle> {
    // Nếu mã được chọn chưa có nến 5M (nằm ngoài Top 15 Volume), kéo bổ sung ngay lập tức!
    const rb5m = this.ringBuffers.get(`${symbol}:5m`);
    if (!rb5m || rb5m.size < 120) {
      try {
        const klines5m = await this.fapi.fetchKlines(symbol, "5m", 200);
        if (klines5m.length > 0) {
          this.upsertRingBuffer(symbol, "5m", klines5m);
        }
      } catch {
        // Bỏ qua nếu mạng lỗi tạm thời
      }
    }

    const item = this.lastForecastSnapshot?.items.find((i) => i.symbol === symbol);
    return this.forecastEngine.getSymbolChartBundle({
      symbol,
      ringBuffers: this.ringBuffers,
      item,
    });
  }

  getSnapshot(): MarketMonitorSnapshot {
    const candleCoverage: Record<
      string,
      {
        d1: number;
        h1: number;
        m5: number;
        ready: boolean;
        rVol1h?: number | null;
        rOi1h?: number | null;
        oiChange1hPct?: number | null;
        oiRegime?: OiFlowRegime | null;
        oiReady?: boolean;
      }
    > = {};

    if (this.lastFilterResult) {
      for (const item of this.lastFilterResult.cleanAssets) {
        // Cập nhật giá & % 24h mới nhất từ WebSocket RAM trước khi gửi
        const live = this.stream.tickers.get(item.symbol);
        if (live && live.lastPrice > 0) {
          item.lastPrice = live.lastPrice;
          item.priceChangePercent = live.priceChangePercent;
        }
        const d1 = this.ringBuffers.get(`${item.symbol}:1d`)?.size ?? 0;
        const h1 = this.ringBuffers.get(`${item.symbol}:1h`)?.size ?? 0;
        const m5 = this.ringBuffers.get(`${item.symbol}:5m`)?.size ?? 0;
        const oiMetrics = this.computeOiMetrics1h(item.symbol);
        candleCoverage[item.symbol] = {
          d1,
          h1,
          m5,
          ready: d1 >= 180 && h1 >= 180 && m5 >= 150,
          rVol1h: this.computeRVol1h(item.symbol),
          rOi1h: oiMetrics.rOi1h,
          oiChange1hPct: oiMetrics.oiChange1hPct,
          oiRegime: oiMetrics.oiRegime,
          oiReady: oiMetrics.oiReady,
        };

        // Gắn chỉ số Futures thực chiến mới nhất vào từng mã
        const f = this.fundingMap.get(item.symbol);
        item.fundingRatePct = f ? Math.round(f.lastFundingRatePct * 10000) / 10000 : null;
        item.openInterestUsd = this.openInterestMap.get(item.symbol) ?? null;
        item.takerBuyPct1h = this.computeTakerBuyPct1h(item.symbol);
        item.rOi1h = oiMetrics.rOi1h;
        item.oiChange1hPct = oiMetrics.oiChange1hPct;
        item.oiRegime = oiMetrics.oiRegime;
        item.oiReady = oiMetrics.oiReady;
      }
    }

    return {
      wsConnected: this.stream.isConnected,
      wsLastPacketAt: this.stream.lastPacketAt,
      wsTickerCount: this.stream.tickers.size,
      funnelCandidateCount: this.lastFunnelCandidateCount,
      funnelBreakdown: this.lastFunnelBreakdown,
      filterResult: this.lastFilterResult,
      tiers: {
        tf1d: { ...this.tierState.tf1d },
        tf1h: { ...this.tierState.tf1h },
        tf5m: { ...this.tierState.tf5m },
      },
      candleCoverage,
    };
  }

  private selectTopCvdTachyon1hSymbols(symbols: string[], limit: number): string[] {
    const scored: Array<{ symbol: string; strength: number }> = [];
    for (const sym of symbols) {
      const rb1h = this.ringBuffers.get(`${sym}:1h`);
      if (!rb1h || rb1h.size < 27) continue;
      const bars = rb1h.toArray().slice(-27);
      const rVol = this.computeRVol1h(sym) ?? 0;
      let netDeltaRatio = 0;
      const lastBars = bars.slice(-6);
      let totQ = 0;
      let buyQ = 0;
      for (const b of lastBars) {
        if (b.quoteVolume && b.takerBuyQuoteVolume !== undefined) {
          totQ += b.quoteVolume;
          buyQ += b.takerBuyQuoteVolume;
        }
      }
      if (totQ > 0) {
        netDeltaRatio = Math.abs(buyQ / totQ - 0.5) * 2; // 0..1 độ lệch dòng tiền chủ động CVD
      }
      scored.push({ symbol: sym, strength: rVol * 0.6 + netDeltaRatio * 3.0 });
    }
    return scored
      .sort((a, b) => b.strength - a.strength)
      .slice(0, limit)
      .map((s) => s.symbol);
  }

  private computeOiMetrics1h(symbol: string): {
    rOi1h: number | null;
    oiChange1hPct: number | null;
    oiRegime: OiFlowRegime | null;
    oiReady: boolean;
  } {
    let pts = this.oiHistoryMap.get(symbol);
    if ((!pts || pts.length < 5) && !this.oiDbHydrated.has(symbol)) {
      this.oiDbHydrated.add(symbol);
      try {
        const stored = this.db.getOiHistory(symbol, "15m", 100);
        if (stored.length > 0) {
          this.oiHistoryMap.set(symbol, stored);
          pts = stored;
          const latest = stored[stored.length - 1];
          if (latest && latest.oiUsd > 0 && !this.openInterestMap.has(symbol)) {
            this.openInterestMap.set(symbol, latest.oiUsd);
          }
        }
      } catch {
        // Bỏ qua nếu DB chưa sẵn sàng
      }
    }

    if (!pts || pts.length < 5) {
      return { rOi1h: null, oiChange1hPct: null, oiRegime: null, oiReady: false };
    }

    const cur = pts[pts.length - 1];
    const prev1h = pts[pts.length - 5];
    if (!cur || !prev1h || prev1h.oiCoin <= 0) {
      return { rOi1h: null, oiChange1hPct: null, oiRegime: null, oiReady: false };
    }

    const oiChange1hPct = Math.round((((cur.oiCoin - prev1h.oiCoin) / prev1h.oiCoin) * 100) * 1000) / 1000;

    let sumAbs = 0;
    let cnt = 0;
    const startIdx = Math.max(4, pts.length - 96);
    for (let j = startIdx; j < pts.length; j++) {
      const base = pts[j - 4];
      const curr = pts[j];
      if (base && curr && base.oiCoin > 0) {
        sumAbs += Math.abs(((curr.oiCoin - base.oiCoin) / base.oiCoin) * 100);
        cnt++;
      }
    }
    const avgAbs = cnt > 0 ? sumAbs / cnt : 0;
    const rawROi = avgAbs > 0 ? Math.min(8, Math.max(0, Math.abs(oiChange1hPct) / avgAbs)) : 1.0;
    const rOi1h = Math.round(rawROi * 100) / 100;

    let ret1hPct = 0;
    const rb5m = this.ringBuffers.get(`${symbol}:5m`);
    if (rb5m && rb5m.size >= 13) {
      const arr = rb5m.toArray().slice(-13);
      const p0 = arr[0]?.close ?? 0;
      const p1 = arr[arr.length - 1]?.close ?? 0;
      if (p0 > 0 && p1 > 0) ret1hPct = ((p1 - p0) / p0) * 100;
    } else {
      const rb1h = this.ringBuffers.get(`${symbol}:1h`);
      if (rb1h && rb1h.size >= 2) {
        const arr = rb1h.toArray().slice(-2);
        const p0 = arr[0]?.close ?? 0;
        const p1 = arr[1]?.close ?? 0;
        if (p0 > 0 && p1 > 0) ret1hPct = ((p1 - p0) / p0) * 100;
      }
    }

    let oiRegime: OiFlowRegime = "FLAT";
    if (ret1hPct > 0.1 && oiChange1hPct > 0.1) oiRegime = "GOM_LONG";
    else if (ret1hPct < -0.1 && oiChange1hPct > 0.1) oiRegime = "GOM_SHORT";
    else if (ret1hPct > 0.1 && oiChange1hPct < -0.1) oiRegime = "SHORT_COVER";
    else if (ret1hPct < -0.1 && oiChange1hPct < -0.1) oiRegime = "LONG_LIQ";

    return {
      rOi1h,
      oiChange1hPct,
      oiRegime,
      oiReady: pts.length >= 16,
    };
  }

  private computeRVol1h(symbol: string): number | null {
    const rb1h = this.ringBuffers.get(`${symbol}:1h`);
    if (!rb1h || rb1h.size < 27) return null;
    const bars = rb1h.toArray().slice(-27);
    const curVol = bars[bars.length - 1]?.volume ?? 0;
    let sumPrev = 0;
    for (let i = 0; i < bars.length - 1; i++) {
      sumPrev += bars[i].volume;
    }
    const ma26 = sumPrev / 26;
    if (ma26 <= 0) return null;
    return Math.round((curVol / ma26) * 100) / 100;
  }

  private computeTakerBuyPct1h(symbol: string): number | null {
    const rb5m = this.ringBuffers.get(`${symbol}:5m`);
    if (rb5m && rb5m.size >= 6) {
      const bars = rb5m.toArray().slice(-12); // 12 nến 5m = 1 giờ gần nhất
      let totalQuote = 0;
      let totalBuyQuote = 0;
      for (const b of bars) {
        if (b.quoteVolume && b.takerBuyQuoteVolume !== undefined) {
          totalQuote += b.quoteVolume;
          totalBuyQuote += b.takerBuyQuoteVolume;
        }
      }
      if (totalQuote > 0) {
        return Math.round((totalBuyQuote / totalQuote) * 1000) / 10;
      }
    }

    // Fallback sang cây nến 1H mới nhất cho các mã Top 16-40 chưa kéo nến 5M
    const last1h = this.ringBuffers.get(`${symbol}:1h`)?.latest();
    if (last1h && last1h.quoteVolume && last1h.quoteVolume > 0 && last1h.takerBuyQuoteVolume !== undefined) {
      return Math.round((last1h.takerBuyQuoteVolume / last1h.quoteVolume) * 1000) / 10;
    }
    return null;
  }

  async runCycle(cycleNumber: number, config: RiskAndEngineConfig): Promise<MarketMonitorSnapshot> {
    const now = Date.now();

    // 1. Làm mới danh sách hợp đồng hợp lệ & tickSize/stepSize mỗi 6 giờ
    if (!this.tradableSet || now - this.lastExchangeInfoAt > 6 * 3600_000) {
      try {
        this.exchangeSpecs = await this.fapi.fetchTradablePerpSpecs();
        this.tradableSet = new Set(this.exchangeSpecs.keys());
        this.lastExchangeInfoAt = now;
        this.db.appendLog("INFO", "funnel", `Đã cập nhật ${this.tradableSet.size} hợp đồng USDT-M (kèm tickSize/stepSize).`);
      } catch (err) {
        this.db.appendLog(
          "WARN",
          "funnel",
          `Không lấy được exchangeInfo: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // 2. Kéo Funding Rate toàn thị trường (chỉ 1 request/phút) & Tỷ giá USDT/VND Binance P2P (5 phút/lần)
    try {
      this.fundingMap = await this.fapi.fetchPremiumIndexAll();
    } catch (err) {
      this.db.appendLog(
        "WARN",
        "funnel",
        `Lỗi kéo Funding Rate: ${err instanceof Error ? err.message : String(err)}`
      );
    }

    if (cycleNumber === 1 || now - this.lastVndRateAt >= 5 * 60_000) {
      const rate = await this.fapi.fetchUsdtVndRate();
      if (rate) {
        this.usdtVndRate = rate;
        this.lastVndRateAt = now;
      }
    }

    // 3. Lấy bảng giá 24h (ưu tiên WebSocket nếu còn tươi < 25s, nếu treo/mất kết nối bắt buộc fallback REST)
    const isWsFresh =
      this.stream.isConnected &&
      this.stream.lastPacketAt > 0 &&
      now - this.stream.lastPacketAt < 25_000;
    let rawTickers: RawTicker24h[] = Array.from(this.stream.tickers.values());
    if (!isWsFresh || rawTickers.length < 30) {
      try {
        rawTickers = await this.fapi.fetch24hrTickers();
        const ts = Date.now();
        for (const t of rawTickers) {
          this.stream.tickers.set(t.symbol, { ...t, updatedAt: ts });
        }
      } catch (err) {
        this.db.appendLog(
          "WARN",
          "funnel",
          `Lỗi kéo 24hrTickers REST: ${err instanceof Error ? err.message : String(err)}`
        );
      }
    }

    // 4. Lọc siết mã rác & phân nhóm ngành (gắn sẵn Funding vừa kéo ở bước 2 để phục vụ Nguồn 5)
    if (rawTickers.length > 0) {
      this.lastFilterResult = filterAndGroupBySector(rawTickers, {
        minQuoteVolume24hUsdt: config.minQuoteVolume24hUsdt,
        tradableSymbolsSet: this.tradableSet,
      });
      for (const item of this.lastFilterResult.cleanAssets) {
        const f = this.fundingMap.get(item.symbol);
        if (f) {
          item.fundingRatePct = Math.round(f.lastFundingRatePct * 10000) / 10000;
        }
      }
      this.onSnapshot(this.getSnapshot());
    }

    const cleanAssets = this.lastFilterResult?.cleanAssets ?? [];
    const sectors = this.lastFilterResult?.sectors ?? [];
    if (cleanAssets.length === 0) {
      return this.getSnapshot();
    }

    // Phễu V13 Đa Kênh Chất Lượng Động (trần động 120 mã, không nhồi rác)
    const openOrderSymbols = this.db
      .getOrders(50)
      .filter((o) => o.status === "ACTIVE" || o.status === "PENDING")
      .map((o) => o.symbol);
    const { picked: smartCandidates, breakdown } = selectSmartCandidatesWithStats({
      cleanAssets,
      sectors,
      openOrderSymbols,
      maxTotal: 120,
      ringBuffers: this.ringBuffers,
    });
    this.lastFunnelCandidateCount = smartCandidates.length;
    this.lastFunnelBreakdown = breakdown;
    const smartSymbols = smartCandidates.map((a) => a.symbol);
    // Nạp mồi tối đa 15 mã sạch mới/chu kỳ chưa có nến 1H để V13 có dữ liệu quét toàn bộ nhóm >= 3M
    const coldCleanFor1H = cleanAssets
      .filter((a) => (this.ringBuffers.get(`${a.symbol}:1h`)?.size ?? 0) < 55 && !smartSymbols.includes(a.symbol))
      .slice(0, 15)
      .map((a) => a.symbol);
    const target1D = Array.from(new Set([...openOrderSymbols, ...smartSymbols]));
    const target1H = Array.from(new Set([...openOrderSymbols, ...smartSymbols, ...coldCleanFor1H]));

    // Dynamic 5M Promotion: ưu tiên mã mở lệnh, Kèo Vàng/Chờ hồi, 1D+1H đồng pha, Top CVD/Tachyon 1H & top điểm V13
    const prevItems = this.lastForecastSnapshot?.items ?? [];
    const goldenExtra = prevItems
      .filter((it) => it.triggerState === "GOLDEN_TRIGGER" || it.triggerState === "WAITING_PULLBACK")
      .map((it) => it.symbol);
    const aligned1d1hExtra = prevItems
      .filter((it) => it.tf1d.bias !== "NEUTRAL" && it.tf1d.bias === it.tf1h.bias)
      .map((it) => it.symbol);
    const cvdTachyonPromo = this.selectTopCvdTachyon1hSymbols(smartSymbols, 10);
    const sectorLeaderSyms = sectors
      .slice()
      .sort((a, b) => Math.abs(b.weightedChange24hPct) - Math.abs(a.weightedChange24hPct))
      .slice(0, 15)
      .map((s) => s.leaderSymbol)
      .filter(Boolean);
    const target5M = Array.from(
      new Set([
        ...openOrderSymbols,
        ...goldenExtra,
        ...aligned1d1hExtra,
        ...cvdTachyonPromo,
        ...sectorLeaderSyms,
        ...smartSymbols.slice(0, 25),
      ])
    ).slice(0, 50);

    // 5. Đồng bộ theo lịch + TẢI SÂU 1500 NẾN LẦN ĐẦU & NỐI ĐUÔI 15 NẾN CÁC CHU KỲ SAU
    const missing1D = target1D.filter((s) => (this.ringBuffers.get(`${s}:1d`)?.size ?? 0) < 150);
    const shouldFull1D =
      cycleNumber === 1 || !this.tierState.tf1d.lastSyncAt || now - this.tierState.tf1d.lastSyncAt >= 15 * 60_000;
    if (!this.tierState.tf1d.inProgress) {
      if (shouldFull1D) {
        await this.syncTier("1d", target1D, 1500, this.tierState.tf1d);
      } else if (missing1D.length > 0) {
        await this.syncTier("1d", missing1D, 1500, this.tierState.tf1d);
      }
    }

    const missing1H = target1H.filter((s) => (this.ringBuffers.get(`${s}:1h`)?.size ?? 0) < 150);
    const shouldFull1H =
      cycleNumber === 1 || !this.tierState.tf1h.lastSyncAt || now - this.tierState.tf1h.lastSyncAt >= 5 * 60_000;
    if (!this.tierState.tf1h.inProgress) {
      if (shouldFull1H) {
        await this.syncTier("1h", target1H, 1500, this.tierState.tf1h);
      } else {
        // Các mã đang có lệnh mở luôn được đồng bộ nến 1H MỖI PHÚT để cập nhật đường đi giá mới nhất!
        const urgent1H = Array.from(new Set([...openOrderSymbols, ...missing1H]));
        if (urgent1H.length > 0) {
          await this.syncTier("1h", urgent1H, 1500, this.tierState.tf1h);
        }
      }
    }

    if (!this.tierState.tf5m.inProgress) {
      await this.syncTier("5m", target5M, 1000, this.tierState.tf5m);
    }

    // 6. Nạp sẵn (Pre-warm) & đồng bộ Open Interest 15m cho tối đa 120 mã qua phễu + mã đang mở lệnh mỗi 5 phút
    if (cycleNumber === 1 || now - this.lastOiSyncAt >= 5 * 60_000) {
      this.lastOiSyncAt = now;
      const oiTargets = new Map<string, number>();
      for (const asset of smartCandidates.slice(0, 120)) {
        oiTargets.set(asset.symbol, asset.lastPrice);
      }
      for (const sym of openOrderSymbols) {
        if (!oiTargets.has(sym)) {
          oiTargets.set(sym, this.stream.tickers.get(sym)?.lastPrice ?? 0);
        }
      }

      await Promise.all(
        Array.from(oiTargets.entries()).map(([symbol, lastPrice]) =>
          this.oiConcurrency(async () => {
            try {
              let existing = this.oiHistoryMap.get(symbol);
              if (!existing && !this.oiDbHydrated.has(symbol)) {
                this.oiDbHydrated.add(symbol);
                existing = this.db.getOiHistory(symbol, "15m", 100);
                if (existing.length > 0) this.oiHistoryMap.set(symbol, existing);
              }
              const needWarmup = !existing || existing.length < 16;
              const fetched = await this.fapi.fetchOpenInterestHist(symbol, "15m", needWarmup ? 100 : 6);
              if (fetched.length > 0) {
                const merged = new Map<number, { timestamp: number; oiCoin: number; oiUsd: number }>();
                for (const p of existing ?? []) merged.set(p.timestamp, p);
                for (const p of fetched) merged.set(p.timestamp, p);
                const sorted = Array.from(merged.values())
                  .sort((a, b) => a.timestamp - b.timestamp)
                  .slice(-100);
                this.oiHistoryMap.set(symbol, sorted);
                this.db.upsertOiHistory(symbol, "15m", fetched);
                const latest = sorted[sorted.length - 1];
                if (latest && latest.oiUsd > 0) {
                  this.openInterestMap.set(symbol, latest.oiUsd);
                }
              } else {
                const contracts = await this.fapi.fetchOpenInterestContracts(symbol);
                if (contracts > 0 && lastPrice > 0) {
                  this.openInterestMap.set(symbol, contracts * lastPrice);
                }
              }
            } catch {
              // Bỏ qua lỗi OI đơn lẻ để không block phễu chính
            }
          })
        )
      );
    }

    const finalSnap = this.getSnapshot();
    this.onSnapshot(finalSnap);

    // 7. Chạy Động cơ Dự phóng Đa khung (1D -> 1H -> 5M) & Lưu bảng xếp hạng vào SQLite
    // Đảm bảo mã đang có lệnh mở (kể cả mở từ trang Mã đơn ngoài Top 40) vẫn nằm trong danh sách đánh giá!
    if (this.lastFilterResult && this.lastFilterResult.cleanAssets.length > 0) {
      const existingSet = new Set(this.lastFilterResult.cleanAssets.map((a) => a.symbol));
      const extraAssets: CleanAssetItem[] = [];
      for (const sym of openOrderSymbols) {
        if (!existingSet.has(sym)) {
          const tk = this.stream.tickers.get(sym);
          if (tk && tk.lastPrice > 0) {
            extraAssets.push({
              symbol: sym,
              sector: CRYPTO_SECTORS[sym.replace(/USDT$/, "")] ?? "Khác",
              lastPrice: tk.lastPrice,
              priceChangePercent: tk.priceChangePercent,
              rsVsBtc24h: 0,
              quoteVolume24h: tk.quoteVolume,
              tradesCount24h: tk.count,
              volatility24hPct: tk.lastPrice > 0 ? ((tk.highPrice - tk.lowPrice) / tk.lastPrice) * 100 : 0,
              liquidityRankScore: 50,
              fundingRatePct: this.fundingMap.get(sym)?.lastFundingRatePct ?? null,
              openInterestUsd: this.openInterestMap.get(sym) ?? null,
              takerBuyPct1h: this.computeTakerBuyPct1h(sym),
            });
          }
        }
      }
      const evalAssets =
        extraAssets.length > 0 ? [...extraAssets, ...smartCandidates] : smartCandidates;

      const forecast = this.forecastEngine.evaluateAll({
        cleanAssets: evalAssets,
        ringBuffers: this.ringBuffers,
        config,
        prioritySymbols: new Set(openOrderSymbols),
        sectors,
      });
      this.lastForecastSnapshot = forecast;

      if (forecast.items.length > 0) {
        const volMap = new Map(this.lastFilterResult.cleanAssets.map((a) => [a.symbol, a.quoteVolume24h]));
        this.db.insertRankingsBatch(
          forecast.items.slice(0, 40).map((it) => ({
            symbol: it.symbol,
            sector: it.sector,
            score: it.score,
            bias: it.direction,
            prob1d: it.tf1d.probability,
            prob1h: it.tf1h.probability,
            prob5m: it.tf5m?.probability ?? null,
            entry: it.suggestedEntry,
            sl: it.stopLoss,
            tp1: it.takeProfit1,
            tp2: it.takeProfit2,
            tp3: it.takeProfit3,
            rr: it.riskRewardRatio,
            state: it.triggerState,
            quoteVolume24h: volMap.get(it.symbol) ?? 0,
            updatedAt: forecast.evaluatedAt,
          }))
        );
      }
      this.onForecast?.(forecast);
    }

    // Luôn tự động kéo nến & phân tích lại mã đang mở ở trang Phân tích Mã đơn mỗi phút
    if (this.focusedSymbol) {
      await this.analyzeFocusedAsset(this.focusedSymbol, this.focusedInterval, true);
    }

    return finalSnap;
  }

  private async syncTier(
    interval: "1d" | "1h" | "5m",
    symbols: string[],
    targetDeepLimit: number,
    state: TierSyncState
  ): Promise<void> {
    if (symbols.length === 0) return;
    state.inProgress = true;
    state.lastError = null;
    const dbBatch: CandleRow[] = [];

    try {
      await Promise.all(
        symbols.map((symbol) =>
          this.klineConcurrency(async () => {
            try {
              const key = `${symbol}:${interval}`;
              let rb = this.ringBuffers.get(key);

              // Nạp từ SQLite cục bộ trước nếu RAM chưa có (tối ưu khi vừa mở lại App)
              if (!rb || rb.size < 200) {
                const cachedRows = this.db.getRecentCandles(symbol, interval, targetDeepLimit);
                if (cachedRows.length > 0) {
                  this.upsertRingBuffer(
                    symbol,
                    interval,
                    cachedRows.map((c) => ({ ...c, closeTime: c.openTime + 1 }))
                  );
                  rb = this.ringBuffers.get(key);
                }
              }

              // Nếu RAM đã có >= 800 nến thì chỉ cần kéo 15 nến mới nhất để nối đuôi
              const fetchLimit = rb && rb.size >= 800 ? 15 : targetDeepLimit;
              const klines = await this.fapi.fetchKlines(symbol, interval, fetchLimit);
              if (klines.length === 0) return;
              this.upsertRingBuffer(symbol, interval, klines);
              for (const k of klines) {
                dbBatch.push({
                  symbol,
                  interval,
                  openTime: k.openTime,
                  open: k.open,
                  high: k.high,
                  low: k.low,
                  close: k.close,
                  volume: k.volume,
                  quoteVolume: k.quoteVolume,
                  tradesCount: k.tradesCount,
                  takerBuyVolume: k.takerBuyVolume,
                  takerBuyQuoteVolume: k.takerBuyQuoteVolume,
                });
              }
            } catch (err) {
              state.lastError = err instanceof Error ? err.message : String(err);
            }
          })
        )
      );

      if (dbBatch.length > 0) {
        this.db.upsertCandlesBatch(dbBatch);
      }

      let readyCount = 0;
      for (const [key, rb] of this.ringBuffers.entries()) {
        if (key.endsWith(`:${interval}`) && rb.size >= 150) {
          readyCount++;
        }
      }
      state.syncedSymbols = readyCount;
      state.lastSyncAt = Date.now();
    } finally {
      state.inProgress = false;
    }
  }

  private upsertRingBuffer(symbol: string, interval: string, klines: RingBufferCandle[]): void {
    const key = `${symbol}:${interval}`;
    let rb = this.ringBuffers.get(key);
    if (!rb) {
      rb = new CandleRingBuffer(1500);
      this.ringBuffers.set(key, rb);
    }
    rb.pushBatch(klines);
  }
}
