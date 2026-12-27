import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CircuitBreaker } from "../core/circuitBreaker";
import { CandleRingBuffer, type RingBufferCandle } from "../core/ringBuffer";
import { ExecutionEngine } from "../execution/executionEngine";
import { MultiTimeframeForecastEngine, type ForecastSnapshot } from "../forecast/multiTimeframeEngine";
import { filterAndGroupBySector, type RawTicker24h } from "../market/junkFilter";
import { DEFAULT_ENGINE_CONFIG, LocalDatabase } from "../storage/sqlite";

function buildCandles(count: number, startPrice: number, step: number, intervalMs: number): RingBufferCandle[] {
  const out: RingBufferCandle[] = [];
  let p = startPrice;
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.25) * (startPrice * 0.006);
    const open = p;
    const close = Math.max(0.01, p + step + wave * 0.15);
    const high = Math.max(open, close) * 1.004;
    const low = Math.min(open, close) * 0.996;
    out.push({
      openTime: t0 + i * intervalMs,
      open,
      high,
      low,
      close,
      volume: 50_000 + (i % 11) * 3000,
      closeTime: t0 + i * intervalMs + intervalMs - 1,
      quoteVolume: 2_000_000,
      takerBuyQuoteVolume: 1_050_000,
    });
    p = close;
  }
  return out;
}

describe("Bước 5 — Chaos Simulation & Stress Test 24/7", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("1. Chịu lỗi đứt gãy luồng dữ liệu, thiếu nến (<120 nến) và nến lỗi NaN/trùng lặp", () => {
    const ringBuffers = new Map<string, CandleRingBuffer>();

    // Mã A: Chỉ có 35 nến 1D (thiếu dữ liệu nặng) -> không được crash
    const rbShort = new CandleRingBuffer(1500);
    rbShort.pushBatch(buildCandles(35, 10, 0.1, 86_400_000));
    ringBuffers.set("SHORTCOINUSDT:1d", rbShort);

    // Mã B: Nến chứa NaN và openTime lộn xộn -> RingBuffer phải lọc sạch
    const rbCorrupt = new CandleRingBuffer(1500);
    rbCorrupt.push({
      openTime: Number.NaN,
      open: 1,
      high: 1,
      low: 1,
      close: Number.NaN,
      volume: 1,
      closeTime: 1,
    });
    rbCorrupt.pushBatch(buildCandles(220, 50, 0.1, 86_400_000));
    expect(rbCorrupt.size).toBe(220);
    ringBuffers.set("VALIDUSDT:1d", rbCorrupt);

    const rbValid1h = new CandleRingBuffer(1500);
    rbValid1h.pushBatch(buildCandles(220, 60, 0.05, 3_600_000));
    ringBuffers.set("VALIDUSDT:1h", rbValid1h);

    const tickers: RawTicker24h[] = [
      {
        symbol: "SHORTCOINUSDT",
        lastPrice: 13.5,
        priceChangePercent: 2,
        highPrice: 14,
        lowPrice: 13,
        volume: 10_000_000,
        quoteVolume: 100_000_000,
        count: 50_000,
        updatedAt: Date.now(),
      },
      {
        symbol: "VALIDUSDT",
        lastPrice: rbValid1h.latest()!.close,
        priceChangePercent: 4,
        highPrice: rbValid1h.latest()!.close * 1.03,
        lowPrice: rbValid1h.latest()!.close * 0.97,
        volume: 20_000_000,
        quoteVolume: 200_000_000,
        count: 80_000,
        updatedAt: Date.now(),
      },
      {
        // Ticker lỗi giá 0 -> junkFilter phải loại
        symbol: "BROKENUSDT",
        lastPrice: 0,
        priceChangePercent: 0,
        highPrice: 0,
        lowPrice: 0,
        volume: 0,
        quoteVolume: 100_000_000,
        count: 20_000,
        updatedAt: Date.now(),
      },
    ];

    const filtered = filterAndGroupBySector(tickers, { minQuoteVolume24hUsdt: 15_000_000 });
    expect(filtered.passedCount).toBe(2);

    const forecastEngine = new MultiTimeframeForecastEngine();
    const snap = forecastEngine.evaluateAll({
      cleanAssets: filtered.cleanAssets,
      ringBuffers,
      config: DEFAULT_ENGINE_CONFIG,
    });

    // Chỉ VALIDUSDT đủ nến mới được dự phóng, SHORTCOINUSDT bị bỏ qua an toàn không crash
    expect(snap.evaluatedCount).toBe(1);
    expect(snap.items[0].symbol).toBe("VALIDUSDT");
  });

  it("2. Lá chắn đặt SL/TP thất bại trên sàn LIVE -> tự động đóng thoát vị thế & hủy lệnh thừa", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-chaos-sl-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "sl.sqlite"));
    const breaker = new CircuitBreaker({ name: "TEST_SL_FAIL" });

    let emergencyClosed = false;
    let cancelledAll = false;

    // Dùng thật placeOrderWithSlTp của BinanceTradeClient nhưng mock fetch toàn cục hoặc mock signedRequest
    const { BinanceTradeClient } = await import("../execution/binanceTradeClient");
    const client = new BinanceTradeClient(breaker);

    // Override signedRequest để giả lập: lệnh MARKET khớp thành công, nhưng STOP_MARKET trả lỗi -2021
    (client as unknown as { signedRequest: (...args: any[]) => Promise<unknown> }).signedRequest = async (
      _creds: unknown,
      method: string,
      reqPath: string,
      params: Record<string, unknown> = {}
    ) => {
      if (method === "GET" && reqPath === "/fapi/v2/balance") {
        return [{ asset: "USDT", availableBalance: "5000" }];
      }
      if (method === "POST" && reqPath === "/fapi/v1/marginType") return { code: 200 };
      if (method === "POST" && reqPath === "/fapi/v1/leverage") return { leverage: 10 };
      if (method === "POST" && reqPath === "/fapi/v1/order") {
        if (params.type === "STOP_MARKET") {
          throw new Error("Binance Trade HTTP 400: {\"code\":-2021,\"msg\":\"Order would immediately trigger.\"}");
        }
        if (params.reduceOnly === "true") {
          emergencyClosed = true;
          return { orderId: 9999 };
        }
        return { orderId: 1001, avgPrice: "100", executedQty: "10" };
      }
      if (method === "DELETE" && reqPath === "/fapi/v1/allOpenOrders") {
        cancelledAll = true;
        return { code: 200 };
      }
      return {};
    };

    const engine = new ExecutionEngine(db, breaker, client);
    try {
      const liveCfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "LIVE" as const };
      engine.setCredentials({ apiKey: "k", apiSecret: "s", testnet: true });
      await engine.refreshLiveBalanceIfNeeded(liveCfg);

      await expect(
        engine.placeOrder(
          {
            symbol: "SOLUSDT",
            side: "LONG",
            entryPrice: 100,
            slPrice: 95,
            tpPrice: 115,
            leverage: 10,
            orderType: "MARKET",
          },
          liveCfg
        )
      ).rejects.toThrow("tự động hủy/đóng bảo vệ vị thế");

      expect(emergencyClosed).toBe(true);
      expect(cancelledAll).toBe(true);
      expect(db.getOrders(10)).toHaveLength(0);
    } finally {
      db.close();
    }
  });

  it("3. Xác nhận đảo chiều 3 chu kỳ (Confirmation Buffer) & tự hủy LIMIT khi trôi Entry", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-chaos-flip-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "flip.sqlite"));
    const breaker = new CircuitBreaker({ name: "TEST_FLIP" });
    const engine = new ExecutionEngine(db, breaker);

    try {
      const cfg = { ...DEFAULT_ENGINE_CONFIG };
      await engine.placeOrder(
        {
          symbol: "BTCUSDT",
          side: "LONG",
          entryPrice: 50000,
          slPrice: 48000,
          tpPrice: 55000,
          leverage: 10,
          orderType: "MARKET",
        },
        cfg
      );
      await engine.placeOrder(
        {
          symbol: "ETHUSDT",
          side: "LONG",
          entryPrice: 2400,
          slPrice: 2300,
          tpPrice: 2700,
          leverage: 10,
          orderType: "LIMIT",
        },
        cfg
      );

      const flipForecast: ForecastSnapshot = {
        evaluatedCount: 2,
        goldenTriggerCount: 0,
        waitingPullbackCount: 0,
        sTierCount: 0,
        evaluatedAt: Date.now(),
        items: [
          {
            symbol: "BTCUSDT",
            sector: "VETERANS & MAJOR COINS",
            tier: "A-TIER",
            score: 72,
            direction: "SHORT",
            triggerState: "WATCHING",
            triggerReason: "Đảo chiều",
            lastPrice: 50100,
            suggestedEntry: 50100,
            stopLoss: 51500,
            takeProfit1: 49000,
            takeProfit2: 48000,
            takeProfit3: 47000,
            riskRewardRatio: 2,
            effectiveRRAtCurrentPrice: 2,
            entryDriftPct: 0.1,
            slDistancePct: 2.8,
            optimalLeverage: 10,
            liquidationPrice: 54000,
            tf1d: { bias: "SHORT", probability: 65, expectedReturnPct: -5, regime: "BEAR", projectedBarsCount: 15 },
            tf1h: { bias: "SHORT", probability: 68, expectedReturnPct: -4, regime: "BEAR", projectedBarsCount: 15 },
            tf5m: { bias: "SHORT", probability: 64, expectedReturnPct: -1, regime: "BEAR", projectedBarsCount: 15 },
            fundingRatePct: 0,
            openInterestUsd: 1e9,
            takerBuyPct1h: 40,
            rsVsBtc24h: 0,
            updatedAt: Date.now(),
          },
          {
            symbol: "ETHUSDT",
            sector: "VETERANS & MAJOR COINS",
            tier: "WATCH",
            score: 55,
            direction: "SHORT",
            triggerState: "CHASE_BLOCKED",
            triggerReason: "Trôi Entry",
            lastPrice: 2550,
            suggestedEntry: 2400,
            stopLoss: 2300,
            takeProfit1: 2500,
            takeProfit2: 2600,
            takeProfit3: 2700,
            riskRewardRatio: 2,
            effectiveRRAtCurrentPrice: 0.5,
            entryDriftPct: 6,
            slDistancePct: 4,
            optimalLeverage: 10,
            liquidationPrice: 2200,
            tf1d: { bias: "SHORT", probability: 60, expectedReturnPct: -3, regime: "BEAR", projectedBarsCount: 15 },
            tf1h: { bias: "SHORT", probability: 60, expectedReturnPct: -3, regime: "BEAR", projectedBarsCount: 15 },
            tf5m: null,
            fundingRatePct: 0,
            openInterestUsd: 1e8,
            takerBuyPct1h: 45,
            rsVsBtc24h: 0,
            updatedAt: Date.now(),
          },
        ],
      };

      const priceMap = new Map([
        ["BTCUSDT", 50100],
        ["ETHUSDT", 2550],
      ]);

      // Chu kỳ 1: ETHUSDT LIMIT bị hủy ngay; BTCUSDT chưa đóng (mới 1/3 chu kỳ)
      let snap = await engine.processCycle({ priceMap, forecast: flipForecast, config: cfg });
      expect(snap.pendingCount).toBe(0);
      expect(snap.activeCount).toBe(1);

      // Chu kỳ 2: BTCUSDT vẫn giữ (2/3 chu kỳ)
      snap = await engine.processCycle({ priceMap, forecast: flipForecast, config: cfg });
      expect(snap.activeCount).toBe(1);

      // Chu kỳ 3: Xác nhận đủ 3 chu kỳ liên tiếp -> tự thoát FORECAST_FLIP_EXIT
      snap = await engine.processCycle({ priceMap, forecast: flipForecast, config: cfg });
      expect(snap.activeCount).toBe(0);
      expect(snap.totalClosedTrades).toBe(1);
    } finally {
      db.close();
    }
  });

  it("4. Stress Test chịu tải 24/7: 40 mã x 1500 nến x 3 khung + SQLite WAL + Evict RAM", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-stress-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "stress.sqlite"));

    try {
      const ringBuffers = new Map<string, CandleRingBuffer>();
      const symbols = Array.from({ length: 40 }, (_, i) => `COIN${i}USDT`);
      const batchRows = [];

      const tStart = Date.now();
      for (const sym of symbols) {
        for (const [iv, ms] of [
          ["1d", 86_400_000],
          ["1h", 3_600_000],
          ["5m", 300_000],
        ] as const) {
          const rb = new CandleRingBuffer(1500);
          const bars = buildCandles(1500, 100, 0.02, ms);
          rb.pushBatch(bars);
          ringBuffers.set(`${sym}:${iv}`, rb);
          for (const b of bars.slice(-200)) {
            batchRows.push({
              symbol: sym,
              interval: iv,
              openTime: b.openTime,
              open: b.open,
              high: b.high,
              low: b.low,
              close: b.close,
              volume: b.volume,
            });
          }
        }
      }

      const written = db.upsertCandlesBatch(batchRows);
      const elapsedMs = Date.now() - tStart;

      expect(written).toBe(40 * 3 * 200);
      expect(ringBuffers.size).toBe(120);
      expect(elapsedMs).toBeLessThan(5000);

      // Giả lập dọn cache khi chỉ còn 10 mã hoạt động
      const forecastEngine = new MultiTimeframeForecastEngine();
      const keep = new Set(symbols.slice(0, 10));
      forecastEngine.evictUnusedCache(keep);
      for (const key of ringBuffers.keys()) {
        if (!keep.has(key.split(":")[0])) ringBuffers.delete(key);
      }
      expect(ringBuffers.size).toBe(30);

      // Kiểm chứng CircuitBreaker ngắt ngay khi dính HTTP 418
      const cb = new CircuitBreaker({ name: "STRESS_FAPI" });
      cb.recordFailure("HTTP 418 IP banned", 120_000);
      expect(cb.canExecute()).toBe(false);
    } finally {
      db.close();
    }
  });
});
