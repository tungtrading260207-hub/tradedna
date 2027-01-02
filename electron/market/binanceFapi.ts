import WebSocket from "ws";
import type { CircuitBreaker } from "../core/circuitBreaker";
import type { RingBufferCandle } from "../core/ringBuffer";
import type { RawTicker24h } from "./junkFilter";

const FAPI_CLUSTERS = [
  "https://fapi.binance.com",
  "https://fapi1.binance.com",
  "https://fapi2.binance.com",
  "https://fapi3.binance.com",
];

const FAPI_WS_ALL_TICKERS = "wss://fstream.binance.com/ws/!ticker@arr";

export interface FundingSnapshot {
  symbol: string;
  markPrice: number;
  lastFundingRatePct: number;
  nextFundingTime: number;
}

export interface SymbolExchangeSpec {
  symbol: string;
  tickSize: number;
  stepSize: number;
  minQty: number;
  minNotional: number;
  maxQty?: number;
  marketMaxQty?: number;
}

export class BinanceFapiClient {
  private readonly breaker: CircuitBreaker;

  constructor(breaker: CircuitBreaker) {
    this.breaker = breaker;
  }

  private async fetchJsonWithCluster<T>(pathAndQuery: string, timeoutMs = 10_000): Promise<T> {
    return this.breaker.execute(async () => {
      let lastError: unknown = null;
      // Luôn ưu tiên fapi.binance.com trước, nếu lỗi mới xoay sang fapi1..fapi3
      for (let attempt = 0; attempt < FAPI_CLUSTERS.length; attempt++) {
        const base = FAPI_CLUSTERS[attempt];
        try {
          const res = await fetch(`${base}${pathAndQuery}`, {
            signal: AbortSignal.timeout(timeoutMs),
            headers: { Accept: "application/json" },
          });
          if (!res.ok) {
            throw new Error(`HTTP ${res.status} (${base}${pathAndQuery})`);
          }
          return (await res.json()) as T;
        } catch (err) {
          lastError = err;
          const msg = err instanceof Error ? err.message : String(err);
          if (msg.includes("429") || msg.includes("418")) {
            throw err;
          }
          // Nghỉ ngắn 200ms trước khi thử cụm dự phòng
          if (attempt < FAPI_CLUSTERS.length - 1) {
            await new Promise((r) => setTimeout(r, 200));
          }
        }
      }
      throw lastError instanceof Error ? lastError : new Error(String(lastError));
    });
  }

  async fetchTradablePerpSpecs(): Promise<Map<string, SymbolExchangeSpec>> {
    const data = await this.fetchJsonWithCluster<{
      symbols?: Array<{
        symbol: string;
        contractType: string;
        status: string;
        quoteAsset: string;
        filters?: Array<{
          filterType: string;
          tickSize?: string;
          stepSize?: string;
          minQty?: string;
          maxQty?: string;
          notional?: string;
        }>;
      }>;
    }>("/fapi/v1/exchangeInfo");

    const map = new Map<string, SymbolExchangeSpec>();
    for (const s of data.symbols ?? []) {
      if (s.contractType === "PERPETUAL" && s.status === "TRADING" && s.quoteAsset === "USDT") {
        const priceFilter = s.filters?.find((f) => f.filterType === "PRICE_FILTER");
        const lotFilter = s.filters?.find((f) => f.filterType === "LOT_SIZE");
        const marketLotFilter = s.filters?.find((f) => f.filterType === "MARKET_LOT_SIZE");
        const notionalFilter = s.filters?.find((f) => f.filterType === "MIN_NOTIONAL");
        const lotMax = Number(lotFilter?.maxQty ?? 0);
        const mktMax = Number(marketLotFilter?.maxQty ?? 0);
        map.set(s.symbol, {
          symbol: s.symbol,
          tickSize: Number(priceFilter?.tickSize ?? 0.0001) || 0.0001,
          stepSize: Number(lotFilter?.stepSize ?? 0.001) || 0.001,
          minQty: Number(lotFilter?.minQty ?? 0.001) || 0.001,
          minNotional: Number(notionalFilter?.notional ?? 5) || 5,
          maxQty: Number.isFinite(lotMax) && lotMax > 0 ? lotMax : undefined,
          marketMaxQty: Number.isFinite(mktMax) && mktMax > 0 ? mktMax : undefined,
        });
      }
    }
    return map;
  }

  async fetchTradablePerpSymbols(): Promise<Set<string>> {
    const specs = await this.fetchTradablePerpSpecs();
    return new Set(specs.keys());
  }

  async fetch24hrTickers(): Promise<RawTicker24h[]> {
    const rows = await this.fetchJsonWithCluster<Array<Record<string, unknown>>>("/fapi/v1/ticker/24hr");
    const now = Date.now();
    return rows.map((r) => ({
      symbol: String(r.symbol ?? ""),
      lastPrice: Number(r.lastPrice ?? 0),
      priceChangePercent: Number(r.priceChangePercent ?? 0),
      highPrice: Number(r.highPrice ?? 0),
      lowPrice: Number(r.lowPrice ?? 0),
      volume: Number(r.volume ?? 0),
      quoteVolume: Number(r.quoteVolume ?? 0),
      count: Number(r.count ?? 0),
      updatedAt: now,
    }));
  }

  /**
   * 1 request duy nhất lấy Funding Rate & Mark Price cho toàn bộ thị trường Futures.
   */
  async fetchPremiumIndexAll(): Promise<Map<string, FundingSnapshot>> {
    const rows = await this.fetchJsonWithCluster<Array<Record<string, unknown>>>("/fapi/v1/premiumIndex");
    const map = new Map<string, FundingSnapshot>();
    for (const r of rows) {
      const symbol = String(r.symbol ?? "");
      if (!symbol) continue;
      map.set(symbol, {
        symbol,
        markPrice: Number(r.markPrice ?? 0),
        lastFundingRatePct: Number(r.lastFundingRate ?? 0) * 100,
        nextFundingTime: Number(r.nextFundingTime ?? 0),
      });
    }
    return map;
  }

  async fetchOpenInterestContracts(symbol: string): Promise<number> {
    const data = await this.fetchJsonWithCluster<{ openInterest?: string }>(
      `/fapi/v1/openInterest?symbol=${encodeURIComponent(symbol)}`,
      6000
    );
    return Number(data.openInterest ?? 0);
  }

  /**
   * Kéo chuỗi lịch sử Open Interest (15m) từ Binance Futures Data API (public endpoint).
   */
  async fetchOpenInterestHist(
    symbol: string,
    period: "5m" | "15m" | "1h" = "15m",
    limit = 100
  ): Promise<Array<{ timestamp: number; oiCoin: number; oiUsd: number }>> {
    const safeLimit = Math.max(2, Math.min(500, Math.round(limit)));
    const data = await this.fetchJsonWithCluster<
      Array<{ timestamp: number; sumOpenInterest: string; sumOpenInterestValue: string }>
    >(
      `/futures/data/openInterestHist?symbol=${encodeURIComponent(symbol)}&period=${period}&limit=${safeLimit}`,
      8000
    );
    if (!Array.isArray(data)) return [];
    return data
      .map((x) => ({
        timestamp: Number(x.timestamp),
        oiCoin: Number(x.sumOpenInterest),
        oiUsd: Number(x.sumOpenInterestValue),
      }))
      .filter((x) => Number.isFinite(x.timestamp) && x.oiCoin > 0)
      .sort((a, b) => a.timestamp - b.timestamp);
  }

  /**
   * Lấy tỷ giá USDT/VND thực tế từ Binance P2P (public API).
   */
  async fetchUsdtVndRate(): Promise<number | null> {
    try {
      const res = await fetch("https://p2p.binance.com/bapi/c2c/v2/friendly/c2c/adv/search", {
        method: "POST",
        signal: AbortSignal.timeout(6000),
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          fiat: "VND",
          page: 1,
          rows: 5,
          tradeType: "SELL",
          asset: "USDT",
          countries: [],
          proMerchantAds: false,
          publisherType: null,
        }),
      });
      if (!res.ok) return null;
      const json = (await res.json()) as {
        data?: Array<{ adv?: { price?: string } }>;
      };
      const prices = (json.data ?? [])
        .map((d) => Number(d.adv?.price ?? 0))
        .filter((p) => Number.isFinite(p) && p > 20_000 && p < 35_000);
      if (prices.length === 0) return null;
      const avg = prices.reduce((a, b) => a + b, 0) / prices.length;
      return Math.round(avg);
    } catch {
      return null;
    }
  }

  async fetchKlines(symbol: string, interval: "1d" | "4h" | "1h" | "15m" | "5m", limit = 250): Promise<RingBufferCandle[]> {
    const raw = await this.fetchJsonWithCluster<Array<Array<string | number>>>(
      `/fapi/v1/klines?symbol=${encodeURIComponent(symbol)}&interval=${interval}&limit=${limit}`,
      10_000
    );

    return raw.map((d) => ({
      openTime: Number(d[0]),
      open: Number(d[1]),
      high: Number(d[2]),
      low: Number(d[3]),
      close: Number(d[4]),
      volume: Number(d[5]),
      closeTime: Number(d[6]),
      quoteVolume: d[7] !== undefined ? Number(d[7]) : undefined,
      tradesCount: d[8] !== undefined ? Number(d[8]) : undefined,
      takerBuyVolume: d[9] !== undefined ? Number(d[9]) : undefined,
      takerBuyQuoteVolume: d[10] !== undefined ? Number(d[10]) : undefined,
    }));
  }
}

export class BinanceFuturesStream {
  private ws: WebSocket | null = null;
  private stopped = true;
  private reconnectDelayMs = 2000;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;
  private lastMessageAt = 0;
  private emptyReconnectStreak = 0;
  private gotMessageSinceOpen = false;

  readonly tickers = new Map<string, RawTicker24h>();
  private readonly onLog: (level: "INFO" | "WARN" | "ERROR", msg: string) => void;

  constructor(onLog: (level: "INFO" | "WARN" | "ERROR", msg: string) => void) {
    this.onLog = onLog;
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  get lastPacketAt(): number {
    return this.lastMessageAt;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
    this.startWatchdog();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.ws) {
      this.ws.removeAllListeners();
      this.ws.terminate();
      this.ws = null;
    }
  }

  private connect(): void {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(FAPI_WS_ALL_TICKERS);
      this.ws = ws;

      ws.on("open", () => {
        this.gotMessageSinceOpen = false;
        this.lastMessageAt = Date.now();
        if (this.emptyReconnectStreak < 3) {
          this.reconnectDelayMs = 2000;
          this.onLog("INFO", "Đã kết nối luồng giá Realtime Binance Futures (!ticker@arr).");
        }
      });

      ws.on("message", (buf) => {
        if (!this.gotMessageSinceOpen && this.emptyReconnectStreak >= 3) {
          this.onLog("INFO", "Luồng WebSocket (!ticker@arr) đã nhận lại gói tin Realtime bình thường.");
        }
        this.gotMessageSinceOpen = true;
        this.emptyReconnectStreak = 0;
        this.reconnectDelayMs = 2000;
        this.lastMessageAt = Date.now();
        try {
          const arr = JSON.parse(buf.toString()) as Array<Record<string, unknown>>;
          if (!Array.isArray(arr)) return;
          const now = Date.now();
          for (const item of arr) {
            const symbol = String(item.s ?? "");
            if (!symbol) continue;
            this.tickers.set(symbol, {
              symbol,
              lastPrice: Number(item.c ?? 0),
              priceChangePercent: Number(item.P ?? 0),
              highPrice: Number(item.h ?? 0),
              lowPrice: Number(item.l ?? 0),
              volume: Number(item.v ?? 0),
              quoteVolume: Number(item.q ?? 0),
              count: Number(item.n ?? 0),
              updatedAt: now,
            });
          }
        } catch {
          // Bỏ qua gói tin JSON lỗi đơn lẻ
        }
      });

      ws.on("error", (err) => {
        this.onLog("WARN", `Lỗi WebSocket FAPI: ${err.message}`);
      });

      ws.on("close", () => {
        this.ws = null;
        if (!this.stopped) {
          this.scheduleReconnect();
        }
      });
    } catch (err) {
      this.onLog("ERROR", `Không thể mở WebSocket FAPI: ${err instanceof Error ? err.message : String(err)}`);
      this.scheduleReconnect();
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const isQuietFallback = this.emptyReconnectStreak >= 3;
    const wait = isQuietFallback ? 300_000 : this.reconnectDelayMs;
    this.reconnectDelayMs = isQuietFallback ? 300_000 : Math.min(60_000, this.reconnectDelayMs * 2);
    if (!isQuietFallback) {
      this.onLog("WARN", `Mất kết nối luồng giá. Tự nối lại sau ${wait / 1000}s...`);
    }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
  }

  private startWatchdog(): void {
    if (this.watchdogTimer) clearInterval(this.watchdogTimer);
    this.watchdogTimer = setInterval(() => {
      if (this.stopped) return;
      if (this.ws && this.lastMessageAt > 0 && Date.now() - this.lastMessageAt > 35_000) {
        if (!this.gotMessageSinceOpen) {
          this.emptyReconnectStreak++;
          if (this.emptyReconnectStreak < 3) {
            this.onLog("WARN", "Luồng WebSocket bị treo quá 35s. Đang tái khởi động kết nối...");
          } else if (this.emptyReconnectStreak === 3) {
            this.onLog(
              "INFO",
              "Luồng WebSocket chưa nhận được gói đẩy từ sàn; đang chạy REST Fallback (3s/lần) giữ giá Realtime ổn định và kiểm tra lại WS mỗi 5 phút."
            );
          }
        } else {
          this.onLog("WARN", "Luồng WebSocket bị treo quá 35s. Đang tái khởi động kết nối...");
        }
        this.ws.terminate();
      }
    }, 15_000);
  }
}
