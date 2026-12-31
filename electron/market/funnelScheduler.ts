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
  type RawTicker24h,
  type SectorSummary,
} from "./junkFilter";

/**
 * Phễu chọn Ứng viên Thông minh 5 Nguồn (tối đa maxTotal = 60 mã):
 * 1. Toàn bộ mã đang giữ lệnh (openOrderSymbols) — ưu tiên tuyệt đối
 * 2. Top 25 mã thanh khoản cao nhất (xương sống thị trường)
 * 3. Top 15 mã Leader đang kéo sóng các ngành mạnh nhất (tăng & giảm)
 * 4. Top 10 mã tách đàn (|RS vs BTC| >= 1.5% & biên độ khỏe) ngoài Top thanh khoản
 * 5. Top 10 mã Funding Extreme (|Funding| >= 0.02%) & Trades Intensity đột biến
 */
export function selectSmartCandidates(params: {
  cleanAssets: CleanAssetItem[];
  sectors: SectorSummary[];
  openOrderSymbols: string[];
  maxTotal?: number;
}): CleanAssetItem[] {
  const maxTotal = Math.max(20, params.maxTotal ?? 60);
  const assetBySym = new Map(params.cleanAssets.map((a) => [a.symbol, a]));
  const picked: CleanAssetItem[] = [];
  const seen = new Set<string>();

  const pushSym = (sym: string) => {
    if (seen.has(sym)) return;
    const item = assetBySym.get(sym);
    if (!item) return;
    seen.add(sym);
    picked.push(item);
  };

  // Nguồn 1: Mã đang giữ lệnh
  for (const sym of params.openOrderSymbols) pushSym(sym);

  // Nguồn 2: Top 25 thanh khoản
  for (const asset of params.cleanAssets.slice(0, 25)) {
    if (picked.length >= maxTotal) break;
    pushSym(asset.symbol);
  }

  // Nguồn 3: Top 15 Sector Leaders kéo sóng (sắp xếp theo |weightedChange24hPct| giảm dần)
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

  // Nguồn 4: Top 10 mã tách đàn theo |RS vs BTC| >= 1.5% và độ biến động khỏe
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

  // Nguồn 5: Top 10 mã Funding Extreme (|Funding| >= 0.02%) & Trades Intensity cao nhất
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

  // Bù phần còn trống (nếu thị trường ít mã RS) từ danh sách thanh khoản kế tiếp
  for (const asset of params.cleanAssets) {
    if (picked.length >= maxTotal) break;
    pushSym(asset.symbol);
  }

  return picked;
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
  filterResult: JunkFilterResult | null;
  tiers: {
    tf1d: TierSyncState;
    tf1h: TierSyncState;
    tf5m: TierSyncState;
  };
  candleCoverage: Record<string, { d1: number; h1: number; m5: number; ready: boolean; rVol1h?: number | null }>;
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

  private tradableSet: Set<string> | undefined;
  private exchangeSpecs = new Map<string, SymbolExchangeSpec>();
  private lastFilterResult: JunkFilterResult | null = null;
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
      { d1: number; h1: number; m5: number; ready: boolean; rVol1h?: number | null }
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
        candleCoverage[item.symbol] = {
          d1,
          h1,
          m5,
          ready: d1 >= 180 && h1 >= 180 && m5 >= 150,
          rVol1h: this.computeRVol1h(item.symbol),
        };

        // Gắn chỉ số Futures thực chiến mới nhất vào từng mã
        const f = this.fundingMap.get(item.symbol);
        item.fundingRatePct = f ? Math.round(f.lastFundingRatePct * 10000) / 10000 : null;
        item.openInterestUsd = this.openInterestMap.get(item.symbol) ?? null;
        item.takerBuyPct1h = this.computeTakerBuyPct1h(item.symbol);
      }
    }

    return {
      wsConnected: this.stream.isConnected,
      wsLastPacketAt: this.stream.lastPacketAt,
      wsTickerCount: this.stream.tickers.size,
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

    // Tập mục tiêu thông minh 5 nguồn (OpenOrders + Top25 Vol + Top15 Sector Leaders + Top10 RS + Top10 Funding/Trades)
    const openOrderSymbols = this.db
      .getOrders(50)
      .filter((o) => o.status === "ACTIVE" || o.status === "PENDING")
      .map((o) => o.symbol);
    const smartCandidates = selectSmartCandidates({
      cleanAssets,
      sectors,
      openOrderSymbols,
      maxTotal: 60,
    });
    const smartSymbols = smartCandidates.map((a) => a.symbol);
    const target1D = Array.from(new Set([...openOrderSymbols, ...smartSymbols]));
    const target1H = Array.from(new Set([...openOrderSymbols, ...smartSymbols]));

    // Dynamic 5M Promotion: ưu tiên mã mở lệnh, Kèo Vàng/Chờ hồi, 1D+1H đồng pha, Top CVD/Tachyon 1H & Sector Leaders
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
        ...smartSymbols.slice(0, 20),
      ])
    ).slice(0, 40);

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

    // 6. Kéo Open Interest (USD) cho tối đa 60 ứng viên thông minh mỗi 5 phút
    if (cycleNumber === 1 || now - this.lastOiSyncAt >= 5 * 60_000) {
      this.lastOiSyncAt = now;
      await Promise.all(
        smartCandidates.slice(0, 60).map((asset) =>
          this.klineConcurrency(async () => {
            try {
              const contracts = await this.fapi.fetchOpenInterestContracts(asset.symbol);
              if (contracts > 0 && asset.lastPrice > 0) {
                this.openInterestMap.set(asset.symbol, contracts * asset.lastPrice);
              }
            } catch {
              // Bỏ qua lỗi OI đơn lẻ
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
