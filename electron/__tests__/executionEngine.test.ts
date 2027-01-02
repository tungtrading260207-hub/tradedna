import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CircuitBreaker } from "../core/circuitBreaker";
import { BinanceTradeClient } from "../execution/binanceTradeClient";
import {
  computeOiRegimeExecutionAdjustments,
  ExecutionEngine,
  quantizeByStep,
} from "../execution/executionEngine";
import { analyzeSingleAsset } from "../forecast/singleAssetAnalyzer";
import { DEFAULT_ENGINE_CONFIG, LocalDatabase } from "../storage/sqlite";

describe("Bước 4 — ExecutionEngine & Lá chắn Rủi ro (2% / 5 lệnh / Kill-Switch)", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function setupEngine() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-exec-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "exec.sqlite"));
    const breaker = new CircuitBreaker({ name: "TEST_TRADE" });
    const engine = new ExecutionEngine(db, breaker);
    return { db, engine };
  }

  it("Tính đúng khối lượng theo 2% rủi ro, chặn trùng mã và giới hạn tối đa 5 lệnh", async () => {
    const { db, engine } = setupEngine();
    try {
      const cfg = { ...DEFAULT_ENGINE_CONFIG, riskPct: 2, maxOpenPositions: 5 };

      // Balance = $10,000, Risk = 2% ($200). Entry = 100, SL = 95 (dist = 5) => qty = 40
      const order1 = await engine.placeOrder(
        {
          symbol: "SOLUSDT",
          side: "LONG",
          entryPrice: 100,
          slPrice: 95,
          tpPrice: 115,
          leverage: 10,
          orderType: "MARKET",
        },
        cfg
      );
      expect(order1.qty).toBe(40);
      expect(order1.status).toBe("ACTIVE");

      // Chống trùng mã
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
          cfg
        )
      ).rejects.toThrow("đã có vị thế");

      // Mở thêm 4 mã khác cho đủ trần 5 lệnh
      for (const sym of ["ETHUSDT", "BNBUSDT", "AVAXUSDT", "LINKUSDT"]) {
        await engine.placeOrder(
          {
            symbol: sym,
            side: "LONG",
            entryPrice: 100,
            slPrice: 96,
            tpPrice: 112,
            leverage: 10,
            orderType: "MARKET",
          },
          cfg
        );
      }

      // Lệnh thứ 6 phải bị chặn
      await expect(
        engine.placeOrder(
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
        )
      ).rejects.toThrow("giới hạn 5 lệnh");
    } finally {
      db.close();
    }
  });

  it("Kích hoạt Kill-Switch khi lỗ ngày chạm ngưỡng và tự đóng TP ở chế độ PAPER", async () => {
    const { db, engine } = setupEngine();
    try {
      const cfg = { ...DEFAULT_ENGINE_CONFIG, riskPct: 5, dailyMaxDrawdownPct: 5 };

      const order = await engine.placeOrder(
        {
          symbol: "ETHUSDT",
          side: "LONG",
          entryPrice: 2000,
          slPrice: 1900,
          tpPrice: 2200,
          leverage: 10,
          orderType: "MARKET",
        },
        cfg
      );

      // Giả lập giá rớt chạm SL -> processCycle tự đóng và trừ tiền PAPER
      const priceMap = new Map<string, number>([["ETHUSDT", 1890]]);
      const snap = await engine.processCycle({ priceMap, forecast: null, config: cfg });

      expect(snap.activeCount).toBe(0);
      expect(snap.dailyRealizedPnlUsd).toBeLessThan(0);
      expect(snap.killSwitchActive).toBe(true);

      // Khi Kill-Switch đang bật, cấm mở lệnh mới
      await expect(
        engine.placeOrder(
          {
            symbol: "SOLUSDT",
            side: "LONG",
            entryPrice: 100,
            slPrice: 95,
            tpPrice: 110,
            leverage: 10,
            orderType: "MARKET",
          },
          cfg
        )
      ).rejects.toThrow("Kill-Switch");

      expect(order.clientOrderId).toContain("TDNA_ETHUSDT");
    } finally {
      db.close();
    }
  });

  it("quantizeByStep làm tròn chuẩn theo stepSize/tickSize Binance Futures", () => {
    expect(quantizeByStep(12.3456, 0.01, 0.01)).toBe(12.34);
    expect(quantizeByStep(0.12345, 0.001, 0.001)).toBe(0.123);
    expect(quantizeByStep(0.0004, 0.001, 0.001)).toBe(0);
    expect(quantizeByStep(98765.43, 0.1, 0)).toBe(98765.4);
  });

  it("Unrealized PnL tại giây mở lệnh bằng $0.00 (khớp sàn Binance, không âm giả)", async () => {
    const { db, engine } = setupEngine();
    try {
      const cfg = { ...DEFAULT_ENGINE_CONFIG };
      const order = await engine.placeOrder(
        {
          symbol: "BTCUSDT",
          side: "SHORT",
          entryPrice: 50000,
          slPrice: 52000,
          tpPrice: 46000,
          leverage: 10,
          orderType: "MARKET",
        },
        cfg
      );
      const snap = await engine.processCycle({
        priceMap: new Map([["BTCUSDT", 50000]]),
        forecast: null,
        config: cfg,
        persistActivePnl: false,
      });
      expect(snap.openOrders[0].clientOrderId).toBe(order.clientOrderId);
      expect(snap.openOrders[0].pnl).toBe(0);
    } finally {
      db.close();
    }
  });

  it("reconcileLiveState đồng bộ 2 chiều với sàn Binance (SL/TP trên sàn, hủy lệnh thừa, nhập vị thế ngoài)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-live-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "live.sqlite"));
    const breaker = new CircuitBreaker({ name: "TEST_LIVE" });

    let cancelledSymbol = "";
    const mockClient = {
      fetchUsdtAvailableBalance: async () => 5000,
      ensureIsolatedAndLeverage: async () => {},
      placeOrderWithSlTp: async () => ({
        exchangeOrderId: "EX_1001",
        filledPrice: 100,
        filledQty: 10,
      }),
      fetchOpenPositionsRisk: async () => [
        // Vị thế SOLUSDT đã đóng trên sàn (không còn trong positionRisk),
        // nhưng có vị thế ETHUSDT mở ngoài sàn!
        {
          symbol: "ETHUSDT",
          positionAmt: 2,
          entryPrice: 2500,
          markPrice: 2550,
          unRealizedProfit: 100,
          liquidationPrice: 2250,
          leverage: 10,
        },
      ],
      fetchOpenOrders: async () => [],
      cancelAllOpenOrders: async (_creds: unknown, symbol: string) => {
        cancelledSymbol = symbol;
      },
      fetchRecentNetIncome: async () => 145.5,
    };

    const engine = new ExecutionEngine(db, breaker, mockClient as never);
    try {
      const liveCfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "LIVE" as const };
      engine.setCredentials({ apiKey: "k", apiSecret: "s", testnet: true });
      await engine.refreshLiveBalanceIfNeeded(liveCfg);

      // Mở lệnh SOLUSDT LIVE trên App
      const ord = await engine.placeOrder(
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
      );
      expect(ord.status).toBe("ACTIVE");

      // Sàn báo SOLUSDT đã đóng + có ETHUSDT mở ngoài sàn
      const reconciled = await engine.reconcileLiveState(liveCfg);
      expect(reconciled).not.toBeNull();
      expect(cancelledSymbol).toBe("SOLUSDT");

      // SOLUSDT phải chuyển sang CLOSED với đúng PnL 145.5 từ sàn
      const closedSol = reconciled!.closedOrders.find((o) => o.clientOrderId === ord.clientOrderId);
      expect(closedSol?.status).toBe("CLOSED");
      expect(closedSol?.pnl).toBe(145.5);

      // ETHUSDT mở ngoài sàn phải được nhập vào App
      const adoptedEth = reconciled!.openOrders.find((o) => o.symbol === "ETHUSDT");
      expect(adoptedEth?.status).toBe("ACTIVE");
      expect(adoptedEth?.pnl).toBe(100);
    } finally {
      db.close();
    }
  });

  it("Giữ nguyên SL gốc khi chạm TP1 (không dời SL) và Đang lãi + Dự phóng đi ngang tự đóng chốt lời ngay", async () => {
    const { db, engine } = setupEngine();
    try {
      const cfg = { ...DEFAULT_ENGINE_CONFIG };
      const ord = await engine.placeOrder(
        {
          symbol: "SOLUSDT",
          side: "LONG",
          entryPrice: 100,
          slPrice: 95,
          tpPrice: 115,
          tp1Price: 105,
          leverage: 10,
          orderType: "MARKET",
        },
        cfg
      );

      // Giá chạm TP1 (105.5) -> GIỮ NGUYÊN SL gốc = 95 (không dời SL hòa vốn)
      let snap = await engine.processCycle({
        priceMap: new Map([["SOLUSDT", 105.5]]),
        forecast: null,
        config: cfg,
      });
      const updated = snap.openOrders.find((o) => o.clientOrderId === ord.clientOrderId)!;
      expect(updated.slPrice).toBe(95);

      // Dự phóng 1H chuyển sang NEUTRAL (đi ngang) khi lệnh đang lãi -> tự đóng chốt lời NGAY!
      const flatForecast = {
        evaluatedCount: 1,
        goldenTriggerCount: 0,
        waitingPullbackCount: 0,
        sTierCount: 0,
        evaluatedAt: Date.now(),
        items: [
          {
            symbol: "SOLUSDT",
            sector: "HIGH-PERFORMANCE LAYER 1",
            tier: "WATCH" as const,
            score: 55,
            direction: "NEUTRAL" as const,
            triggerState: "WATCHING" as const,
            triggerReason: "Đi ngang",
            lastPrice: 106,
            suggestedEntry: 106,
            stopLoss: 100,
            takeProfit1: 108,
            takeProfit2: 110,
            takeProfit3: 112,
            projectedTarget1H: 106.2,
            riskRewardRatio: 1,
            effectiveRRAtCurrentPrice: 1,
            entryDriftPct: 0,
            slDistancePct: 5,
            optimalLeverage: 10,
            liquidationPrice: 95,
            tf1d: { bias: "LONG" as const, probability: 60, expectedReturnPct: 3, regime: "BULL", projectedBarsCount: 30 },
            tf1h: { bias: "NEUTRAL" as const, probability: 52, expectedReturnPct: 0.2, regime: "RANGE", projectedBarsCount: 30 },
            tf5m: { bias: "NEUTRAL" as const, probability: 50, expectedReturnPct: 0.1, regime: "RANGE", projectedBarsCount: 30 },
            fundingRatePct: 0,
            openInterestUsd: 1e8,
            takerBuyPct1h: 50,
            rsVsBtc24h: 0,
            updatedAt: Date.now(),
          },
        ],
      };

      await engine.processCycle({ priceMap: new Map([["SOLUSDT", 106]]), forecast: flatForecast, config: cfg });
      snap = await engine.processCycle({ priceMap: new Map([["SOLUSDT", 106]]), forecast: flatForecast, config: cfg });

      expect(snap.activeCount).toBe(0);
      expect(snap.closedOrders[0].status).toBe("CLOSED");
      expect(snap.closedOrders[0].pnl).toBeGreaterThan(0);
    } finally {
      db.close();
    }
  });

  it("Chống dồn ngành (Max 1/ngành), Cooldown 6h sau lệnh lỗ và giữ lệnh đi ngang dưới 0.35R", async () => {
    const { db, engine } = setupEngine();
    try {
      const autoCfg = { ...DEFAULT_ENGINE_CONFIG, autoTradeEnabled: true, maxOpenPositions: 4 };
      // Đặt trước 1 lệnh lỗ cho AVAXUSDT -> kích hoạt Cooldown 6h
      const lossOrd = await engine.placeOrder(
        {
          symbol: "AVAXUSDT",
          sector: "HIGH-PERFORMANCE LAYER 1",
          side: "LONG",
          entryPrice: 100,
          slPrice: 95,
          tpPrice: 115,
          leverage: 10,
          orderType: "MARKET",
        },
        autoCfg
      );
      await engine.closeOrCancelOrder(lossOrd.clientOrderId, 96, "STOP_LOSS", autoCfg);

      const forecast = {
        evaluatedCount: 3,
        goldenTriggerCount: 3,
        waitingPullbackCount: 0,
        sTierCount: 3,
        marketRegimeBlocked: false,
        evaluatedAt: Date.now(),
        items: [
          {
            symbol: "AVAXUSDT",
            sector: "LAYER 2",
            tier: "S-TIER" as const,
            score: 90,
            direction: "LONG" as const,
            triggerState: "GOLDEN_TRIGGER" as const,
            triggerReason: "Test",
            lastPrice: 100,
            suggestedEntry: 100,
            stopLoss: 95,
            takeProfit1: 105,
            takeProfit2: 108,
            takeProfit3: 115,
            projectedTarget1H: 115,
            riskRewardRatio: 3,
            effectiveRRAtCurrentPrice: 3,
            entryDriftPct: 0,
            slDistancePct: 5,
            optimalLeverage: 10,
            liquidationPrice: 90,
            tf1d: { bias: "LONG" as const, probability: 70, expectedReturnPct: 4, regime: "BULL", projectedBarsCount: 30 },
            tf1h: { bias: "LONG" as const, probability: 70, expectedReturnPct: 3, regime: "BULL", projectedBarsCount: 30 },
            tf5m: { bias: "LONG" as const, probability: 70, expectedReturnPct: 1, regime: "BULL", projectedBarsCount: 30 },
            fundingRatePct: 0,
            openInterestUsd: 1e8,
            takerBuyPct1h: 60,
            rsVsBtc24h: 2.5,
            smartBias: 0.3,
            updatedAt: Date.now(),
          },
          {
            symbol: "SOLUSDT",
            sector: "HIGH-PERFORMANCE LAYER 1",
            tier: "S-TIER" as const,
            score: 88,
            direction: "LONG" as const,
            triggerState: "GOLDEN_TRIGGER" as const,
            triggerReason: "Test",
            lastPrice: 100,
            suggestedEntry: 100,
            stopLoss: 95,
            takeProfit1: 105,
            takeProfit2: 108,
            takeProfit3: 115,
            projectedTarget1H: 115,
            riskRewardRatio: 3,
            effectiveRRAtCurrentPrice: 3,
            entryDriftPct: 0,
            slDistancePct: 5,
            optimalLeverage: 10,
            liquidationPrice: 90,
            tf1d: { bias: "LONG" as const, probability: 70, expectedReturnPct: 4, regime: "BULL", projectedBarsCount: 30 },
            tf1h: { bias: "LONG" as const, probability: 70, expectedReturnPct: 3, regime: "BULL", projectedBarsCount: 30 },
            tf5m: { bias: "LONG" as const, probability: 70, expectedReturnPct: 1, regime: "BULL", projectedBarsCount: 30 },
            fundingRatePct: 0,
            openInterestUsd: 1e8,
            takerBuyPct1h: 60,
            rsVsBtc24h: 2.5,
            smartBias: 0.3,
            updatedAt: Date.now(),
          },
          {
            symbol: "SUIUSDT",
            sector: "HIGH-PERFORMANCE LAYER 1",
            tier: "S-TIER" as const,
            score: 85,
            direction: "LONG" as const,
            triggerState: "GOLDEN_TRIGGER" as const,
            triggerReason: "Test",
            lastPrice: 100,
            suggestedEntry: 100,
            stopLoss: 95,
            takeProfit1: 105,
            takeProfit2: 108,
            takeProfit3: 115,
            projectedTarget1H: 115,
            riskRewardRatio: 3,
            effectiveRRAtCurrentPrice: 3,
            entryDriftPct: 0,
            slDistancePct: 5,
            optimalLeverage: 10,
            liquidationPrice: 90,
            tf1d: { bias: "LONG" as const, probability: 70, expectedReturnPct: 4, regime: "BULL", projectedBarsCount: 30 },
            tf1h: { bias: "LONG" as const, probability: 70, expectedReturnPct: 3, regime: "BULL", projectedBarsCount: 30 },
            tf5m: { bias: "LONG" as const, probability: 70, expectedReturnPct: 1, regime: "BULL", projectedBarsCount: 30 },
            fundingRatePct: 0,
            openInterestUsd: 1e8,
            takerBuyPct1h: 60,
            rsVsBtc24h: 2.5,
            smartBias: 0.3,
            updatedAt: Date.now(),
          },
        ],
      };

      const priceMap = new Map([
        ["AVAXUSDT", 100],
        ["SOLUSDT", 100],
        ["SUIUSDT", 100],
      ]);
      const snap = await engine.processCycle({ priceMap, forecast, config: autoCfg });
      // AVAXUSDT bị chặn bởi Cooldown 6h; SUIUSDT bị chặn bởi Max 1/ngành -> Chỉ mở duy nhất SOLUSDT!
      expect(snap.activeCount).toBe(1);
      expect(snap.openOrders[0].symbol).toBe("SOLUSDT");
      // Kiểm tra khấu trừ ký quỹ khỏi Số dư khả dụng (Notional = 40 * 100 = 4000, lev = 10 -> Margin = 400)
      expect(snap.lockedMarginUsdt).toBeGreaterThan(0);
      expect(snap.availableBalanceUsdt).toBeLessThan(snap.walletBalanceUsdt);

      // Kiểm tra Đóng tất cả lệnh giải phóng hoàn toàn ký quỹ
      const closedAll = await engine.closeAllOrders(priceMap, "Test đóng tất cả", autoCfg);
      expect(closedAll.activeCount).toBe(0);
      expect(closedAll.lockedMarginUsdt).toBe(0);
      expect(closedAll.availableBalanceUsdt).toBe(closedAll.walletBalanceUsdt);
    } finally {
      db.close();
    }
  });

  it("Vốn nhỏ $200: Chặn lệnh dưới MIN_NOTIONAL ($100 của BTC) nhưng vẫn khớp được Altcoin ($5)", async () => {
    const { db, engine } = setupEngine();
    try {
      db.setPaperBalance(200);
      engine.setSymbolSpecs(
        new Map([
          ["BTCUSDT", { symbol: "BTCUSDT", tickSize: 0.1, stepSize: 0.001, minQty: 0.001, minNotional: 100 }],
          ["SOLUSDT", { symbol: "SOLUSDT", tickSize: 0.01, stepSize: 0.1, minQty: 0.1, minNotional: 5 }],
        ])
      );
      const smallCfg = { ...DEFAULT_ENGINE_CONFIG, riskPct: 4.5, maxOpenPositions: 5, dailyMaxDrawdownPct: 12 };
      // Vốn $200, Risk 4.5% = $9. Với BTCUSDT (50000, SL 44000 -> slDist 6000): qty = 9/6000 = 0.0015 -> round stepSize 0.001 = $50 < $100 MIN_NOTIONAL -> bị chặn!
      await expect(
        engine.placeOrder(
          {
            symbol: "BTCUSDT",
            side: "LONG",
            entryPrice: 50000,
            slPrice: 44000,
            tpPrice: 62000,
            leverage: 10,
            orderType: "MARKET",
          },
          smallCfg
        )
      ).rejects.toThrow("tối thiểu của sàn");

      // Với SOLUSDT (100, SL 95 -> slDist 5): qty = 9/5 = 1.8 SOL -> Notional $180 >= $5 -> Khớp chuẩn!
      const solOrd = await engine.placeOrder(
        {
          symbol: "SOLUSDT",
          side: "LONG",
          entryPrice: 100,
          slPrice: 95,
          tpPrice: 115,
          leverage: 10,
          orderType: "MARKET",
        },
        smallCfg
      );
      expect(solOrd.qty).toBe(1.8);
    } finally {
      db.close();
    }
  });

  it("Khóa trần Vốn tính Risk ($500): Lãi lên $1,000 vẫn giữ size $500; lỗ xuống $350 tự hạ theo $350 và cảnh báo", async () => {
    const { db, engine } = setupEngine();
    try {
      const cappedCfg = { ...DEFAULT_ENGINE_CONFIG, riskPct: 3, maxRiskCapitalUsdt: 500 };

      // 1. Tài khoản lãi lên $1,000 -> Vốn tính Risk vẫn bị khóa trần tại $500 (3% * 500 = $15; SL dist = 5 -> qty = 3)
      db.setPaperBalance(1000);
      const snapWin = engine.getSnapshot(cappedCfg);
      expect(snapWin.effectiveRiskCapitalUsdt).toBe(500);
      expect(snapWin.capitalBelowCapWarning).toBeNull();
      const ordAt1k = await engine.placeOrder(
        {
          symbol: "SOLUSDT",
          side: "LONG",
          entryPrice: 100,
          slPrice: 95,
          tpPrice: 115,
          leverage: 10,
          orderType: "MARKET",
        },
        cappedCfg
      );
      expect(ordAt1k.qty).toBe(3);

      // 2. Tài khoản giảm xuống $350 (< trần $500) -> Tự động hạ Risk về $350 và bật cảnh báo
      await engine.closeOrCancelOrder(ordAt1k.clientOrderId, 100, "Đóng", cappedCfg);
      db.setPaperBalance(350);
      const snapLow = engine.getSnapshot(cappedCfg);
      expect(snapLow.effectiveRiskCapitalUsdt).toBe(350);
      expect(snapLow.capitalBelowCapWarning).toContain("thấp hơn mốc khóa trần");
    } finally {
      db.close();
    }
  });

  it("Terminal Mã đơn: Cho phép customQty, SL/TP tùy chọn (0) và bảo vệ lệnh thủ công khi tắt Full-Auto", async () => {
    const { db, engine } = setupEngine();
    try {
      const manualCfg = { ...DEFAULT_ENGINE_CONFIG, autoTradeEnabled: false };

      // 1. Đặt lệnh LIMIT thủ công với customQty = 0.25 và SL/TP = 0 (không bắt buộc)
      const manualLimit = await engine.placeOrder(
        {
          symbol: "BTCUSDT",
          side: "LONG",
          entryPrice: 60000,
          slPrice: 0,
          tpPrice: 0,
          leverage: 10,
          orderType: "LIMIT",
          customQty: 0.25,
          isManualTerminal: true,
          reason: "Test Terminal Limit",
        },
        manualCfg
      );
      expect(manualLimit.qty).toBe(0.25);
      expect(manualLimit.slPrice).toBe(0);
      expect(manualLimit.tpPrice).toBe(0);
      expect(manualLimit.status).toBe("PENDING");

      // Chạy processCycle khi giá chưa chạm 60000 và dự phóng đảo chiều -> Lệnh LIMIT thủ công KHÔNG bị hủy
      const oppositeForecast = {
        evaluatedCount: 1,
        goldenTriggerCount: 0,
        waitingPullbackCount: 0,
        sTierCount: 0,
        evaluatedAt: Date.now(),
        items: [
          {
            symbol: "BTCUSDT",
            sector: "BITCOIN",
            tier: "WATCH" as const,
            score: 70,
            direction: "SHORT" as const,
            triggerState: "WATCHING" as const,
            triggerReason: "Đảo chiều",
            lastPrice: 65000,
            suggestedEntry: 65000,
            stopLoss: 67000,
            takeProfit1: 63000,
            takeProfit2: 62000,
            takeProfit3: 60000,
            projectedTarget1H: 63000,
            riskRewardRatio: 2,
            effectiveRRAtCurrentPrice: 2,
            entryDriftPct: 0,
            slDistancePct: 3,
            optimalLeverage: 10,
            liquidationPrice: 70000,
            tf1d: { bias: "SHORT" as const, probability: 70, expectedReturnPct: -3, regime: "BEAR", projectedBarsCount: 30 },
            tf1h: { bias: "SHORT" as const, probability: 70, expectedReturnPct: -2, regime: "BEAR", projectedBarsCount: 30 },
            tf5m: { bias: "SHORT" as const, probability: 70, expectedReturnPct: -1, regime: "BEAR", projectedBarsCount: 30 },
            fundingRatePct: 0,
            openInterestUsd: 1e9,
            takerBuyPct1h: 45,
            rsVsBtc24h: 0,
            updatedAt: Date.now(),
          },
        ],
      };

      const snap = await engine.processCycle({
        priceMap: new Map([["BTCUSDT", 65000]]),
        forecast: oppositeForecast,
        config: manualCfg,
      });
      expect(snap.pendingCount).toBe(1);
      expect(snap.openOrders[0].clientOrderId).toBe(manualLimit.clientOrderId);

      // 2. Đặt lệnh MARKET thủ công với SL = 0, TP = 0 -> Không bị đóng nhầm bởi SL=0 hoặc Auto-Exit khi tắt Auto
      const manualMarket = await engine.placeOrder(
        {
          symbol: "ETHUSDT",
          side: "LONG",
          entryPrice: 3000,
          slPrice: 0,
          tpPrice: 0,
          leverage: 5,
          orderType: "MARKET",
          customQty: 1.5,
          isManualTerminal: true,
        },
        manualCfg
      );
      expect(manualMarket.status).toBe("ACTIVE");
      const snap2 = await engine.processCycle({
        priceMap: new Map([
          ["BTCUSDT", 65000],
          ["ETHUSDT", 2950],
        ]),
        forecast: oppositeForecast,
        config: manualCfg,
      });
      expect(snap2.activeCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it("SingleAssetAnalyzer: Xuất đầy đủ 4 biểu đồ Quant, 4 AI nhận định & AI Tổng hợp", () => {
    const baseTs = Date.now() - 200 * 3600_000;
    const makeCandles = (count: number, stepMs: number, startPrice: number) =>
      Array.from({ length: count }, (_, idx) => {
        const wave = Math.sin(idx / 8) * 150 + idx * 12;
        const open = startPrice + wave;
        const close = open + (idx % 3 === 0 ? -45 : 65);
        const high = Math.max(open, close) + 80;
        const low = Math.min(open, close) - 70;
        const volume = 1200 + (idx % 7) * 250;
        return {
          openTime: baseTs + idx * stepMs,
          open,
          high,
          low,
          close,
          volume,
          closeTime: baseTs + (idx + 1) * stepMs - 1,
          quoteVolume: volume * close,
          tradesCount: 500,
          takerBuyVolume: idx % 2 === 0 ? volume * 0.58 : volume * 0.44,
          takerBuyQuoteVolume: volume * close * 0.52,
        };
      });

    const bundle = analyzeSingleAsset({
      symbol: "BTCUSDT",
      interval: "1h",
      mainBars: makeCandles(200, 3600_000, 62000),
      d1Bars: makeCandles(120, 86400_000, 58000),
      h1Bars: makeCandles(200, 3600_000, 62000),
      m5Bars: makeCandles(200, 300_000, 64000),
      lastPrice: 64400,
      change24hPct: 2.4,
      fundingRatePct: 0.01,
      openInterestUsd: 3_500_000_000,
      quoteVolume24h: 12_000_000_000,
    });

    expect(bundle).not.toBeNull();
    expect(bundle!.symbol).toBe("BTCUSDT");
    expect(bundle!.interval).toBe("1h");
    expect(bundle!.chart1Chrono.historyBars.length).toBeGreaterThan(20);
    expect(bundle!.chart1Chrono.projectedBars.length).toBe(30);
    expect(bundle!.chart1Chrono.aiVerdict.headline.length).toBeGreaterThan(5);
    expect(bundle!.chart2WaveVwap.bars.length).toBeGreaterThan(20);
    expect(bundle!.chart2WaveVwap.aiVerdict.headline.length).toBeGreaterThan(5);
    expect(bundle!.chart3CvdWhale.bars.length).toBeGreaterThan(20);
    expect(bundle!.chart3CvdWhale.aiVerdict.headline.length).toBeGreaterThan(5);
    expect(bundle!.chart4Tachyon.bars.length).toBeGreaterThan(20);
    expect(bundle!.chart4Tachyon.aiVerdict.headline.length).toBeGreaterThan(5);
    expect(bundle!.chiefVerdict.suggestedPlan.entryPrice).toBeGreaterThan(0);
    expect(bundle!.chiefVerdict.suggestedPlan.stopLoss).toBeGreaterThan(0);
  });

  it("Xác thực API Key & Nạp trần đòn bẩy thật (verifyCredentials) cập nhật số dư ví & leverageMap", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-verify-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "test.sqlite"));
    try {
      const mockTradeClient = {
        verifyAccountConnection: async () => ({
          ok: true,
          testnet: false,
          walletBalance: 1250.5,
          availableBalance: 1100.25,
          isHedgeMode: false,
          bracketsCount: 2,
          leverageMap: { BTCUSDT: 125, MYXUSDT: 20 },
          checkedAt: Date.now(),
        }),
      } as unknown as import("../execution/binanceTradeClient").BinanceTradeClient;

      const engine = new ExecutionEngine(
        db,
        new CircuitBreaker({ name: "verify-test", failureThreshold: 3, cooldownMs: 10_000 }),
        mockTradeClient
      );
      const res = await engine.verifyCredentials({ apiKey: "k", apiSecret: "s", testnet: false });
      expect(res.ok).toBe(true);
      expect(res.walletBalance).toBe(1250.5);
      expect(engine.getLeverageBrackets().BTCUSDT).toBe(125);
      expect(engine.getLeverageBrackets().MYXUSDT).toBe(20);
    } finally {
      db.close();
    }
  });

  it("reconcileLiveState (LIVE) adopt vị thế mở kèm SL/TP stopPrice và adopt lệnh LIMIT ngoài sàn vào PENDING", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-reconcile-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "test.sqlite"));
    try {
      const mockTradeClient = {
        verifyAccountConnection: async () => ({
          ok: true,
          testnet: false,
          walletBalance: 1500,
          availableBalance: 1200,
          isHedgeMode: false,
          bracketsCount: 1,
          leverageMap: { ETHUSDT: 75, SOLUSDT: 50 },
          checkedAt: Date.now(),
        }),
        fetchUsdtBalanceDetails: async () => ({
          walletBalance: 1500,
          availableBalance: 1200,
        }),
        fetchOpenPositionsRisk: async () => [
          {
            symbol: "ETHUSDT",
            positionAmt: 0.5,
            entryPrice: 3000,
            markPrice: 3050,
            unRealizedProfit: 25,
            leverage: 10,
            liquidationPrice: 2710,
            marginType: "isolated",
          },
        ],
        fetchOpenOrders: async () => [
          {
            orderId: 9001,
            symbol: "ETHUSDT",
            side: "SELL",
            type: "STOP_MARKET",
            status: "NEW",
            price: 0,
            stopPrice: 2900,
            origQty: 0.5,
            reduceOnly: true,
          },
          {
            orderId: 9002,
            symbol: "ETHUSDT",
            side: "SELL",
            type: "TAKE_PROFIT_MARKET",
            status: "NEW",
            price: 0,
            stopPrice: 3300,
            origQty: 0.5,
            reduceOnly: true,
          },
          {
            orderId: 9003,
            symbol: "SOLUSDT",
            side: "BUY",
            type: "LIMIT",
            status: "NEW",
            price: 140,
            stopPrice: 0,
            origQty: 2,
            reduceOnly: false,
          },
        ],
      } as unknown as import("../execution/binanceTradeClient").BinanceTradeClient;

      const engine = new ExecutionEngine(
        db,
        new CircuitBreaker({ name: "reconcile-test", failureThreshold: 3, cooldownMs: 10_000 }),
        mockTradeClient
      );
      const liveCfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "LIVE" as const };
      engine.setCredentials({ apiKey: "k", apiSecret: "s", testnet: false });
      await engine.reconcileLiveState(liveCfg);

      const orders = db.getOrders(50);
      const ethActive = orders.find((o) => o.symbol === "ETHUSDT" && o.status === "ACTIVE");
      const solPending = orders.find((o) => o.symbol === "SOLUSDT" && o.status === "PENDING");

      expect(ethActive).toBeDefined();
      expect(ethActive!.clientOrderId).toContain("TDNA_EX_ETHUSDT");
      expect(ethActive!.side).toBe("LONG");
      expect(ethActive!.slPrice).toBe(2900);
      expect(ethActive!.tpPrice).toBe(3300);

      expect(solPending).toBeDefined();
      expect(solPending!.clientOrderId).toContain("TDNA_EX_LIM_SOLUSDT_");
      expect(solPending!.side).toBe("LONG");
      expect(solPending!.entryPrice).toBe(140);
      expect(solPending!.qty).toBe(2);
    } finally {
      db.close();
    }
  });

  it("Cách ly PAPER/LIVE: Lệnh ACTIVE bên PAPER không chặn Full-Auto bên LIVE và lỗi 1 mã không làm dừng mã sau", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-isolation-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "test.sqlite"));
    try {
      const mockTradeClient = {
        fetchUsdtBalanceDetails: async () => ({ walletBalance: 5000, availableBalance: 5000 }),
        fetchIsHedgeMode: async () => false,
        ensureIsolatedAndLeverage: async () => {},
        placeOrderWithSlTp: async (_creds: unknown, req: { symbol: string; entryPrice: number; qty: number }) => {
          if (req.symbol === "BADCOINUSDT") {
            throw new Error("Binance -4164: Order notional quá nhỏ");
          }
          return {
            exchangeOrderId: "777",
            filledPrice: req.entryPrice,
            filledQty: req.qty,
          };
        },
      } as unknown as import("../execution/binanceTradeClient").BinanceTradeClient;

      const engine = new ExecutionEngine(
        db,
        new CircuitBreaker({ name: "isolation-test", failureThreshold: 5, cooldownMs: 10_000 }),
        mockTradeClient
      );

      // 1. Mở sẵn BIGTIMEUSDT (cùng ngành GAMEFI) ở chế độ PAPER
      const paperCfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "PAPER" as const, autoTradeEnabled: false };
      await engine.placeOrder(
        {
          symbol: "BIGTIMEUSDT",
          sector: "GAMEFI",
          side: "SHORT",
          entryPrice: 0.0045,
          slPrice: 0.0047,
          tpPrice: 0.004,
          leverage: 20,
          orderType: "MARKET",
        },
        paperCfg
      );

      // 2. Chuyển sang chế độ LIVE Full-Auto: BADCOINUSDT lỗi riêng lẻ -> phải ghi log & tiếp tục mở BIGTIMEUSDT thành công
      const liveCfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "LIVE" as const, autoTradeEnabled: true };
      engine.setCredentials({ apiKey: "k", apiSecret: "s", testnet: true });
      await engine.refreshLiveBalanceIfNeeded(liveCfg);

      const forecast = {
        evaluatedCount: 2,
        goldenTriggerCount: 2,
        waitingPullbackCount: 0,
        sTierCount: 2,
        marketRegimeBlocked: false,
        evaluatedAt: Date.now(),
        items: [
          {
            symbol: "BADCOINUSDT",
            sector: "MEME",
            tier: "S-TIER" as const,
            score: 99,
            direction: "SHORT" as const,
            triggerState: "GOLDEN_TRIGGER" as const,
            triggerReason: "Test",
            lastPrice: 1,
            suggestedEntry: 1,
            stopLoss: 1.05,
            takeProfit1: 0.95,
            takeProfit2: 0.9,
            takeProfit3: 0.85,
            projectedTarget1H: 0.85,
            riskRewardRatio: 3,
            effectiveRRAtCurrentPrice: 3,
            entryDriftPct: 0,
            slDistancePct: 5,
            optimalLeverage: 10,
            liquidationPrice: 1.1,
            tf1d: { bias: "SHORT" as const, probability: 70, expectedReturnPct: -4, regime: "BEAR", projectedBarsCount: 30 },
            tf1h: { bias: "SHORT" as const, probability: 70, expectedReturnPct: -3, regime: "BEAR", projectedBarsCount: 30 },
            tf5m: { bias: "SHORT" as const, probability: 70, expectedReturnPct: -1, regime: "BEAR", projectedBarsCount: 30 },
            fundingRatePct: 0,
            openInterestUsd: 1e8,
            takerBuyPct1h: 40,
            rsVsBtc24h: -2.5,
            smartBias: -0.3,
            updatedAt: Date.now(),
          },
          {
            symbol: "BIGTIMEUSDT",
            sector: "GAMEFI",
            tier: "S-TIER" as const,
            score: 98,
            direction: "SHORT" as const,
            triggerState: "GOLDEN_TRIGGER" as const,
            triggerReason: "Test",
            lastPrice: 0.0045,
            suggestedEntry: 0.0045,
            stopLoss: 0.0047,
            takeProfit1: 0.0043,
            takeProfit2: 0.0041,
            takeProfit3: 0.004,
            projectedTarget1H: 0.004,
            riskRewardRatio: 2.5,
            effectiveRRAtCurrentPrice: 2.5,
            entryDriftPct: 0,
            slDistancePct: 4.4,
            optimalLeverage: 20,
            liquidationPrice: 0.00472,
            tf1d: { bias: "SHORT" as const, probability: 63, expectedReturnPct: -12, regime: "BEAR", projectedBarsCount: 30 },
            tf1h: { bias: "SHORT" as const, probability: 63, expectedReturnPct: -8, regime: "BEAR", projectedBarsCount: 30 },
            tf5m: { bias: "SHORT" as const, probability: 50, expectedReturnPct: -2, regime: "BEAR", projectedBarsCount: 30 },
            fundingRatePct: 0,
            openInterestUsd: 1e8,
            takerBuyPct1h: 40,
            rsVsBtc24h: -2.5,
            smartBias: -0.3,
            updatedAt: Date.now(),
          },
        ],
      };

      const snap = await engine.processCycle({
        priceMap: new Map([
          ["BADCOINUSDT", 1],
          ["BIGTIMEUSDT", 0.0045],
        ]),
        forecast,
        config: liveCfg,
      });

      expect(snap.openOrders.some((o) => o.symbol === "BIGTIMEUSDT" && o.mode === "LIVE")).toBe(true);
      const logs = db.getRecentLogs(20);
      expect(logs.some((l) => l.message.includes("Full-Auto bỏ qua BADCOINUSDT"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("Kẹp trần MARKET_LOT_SIZE.maxQty và tự phục hồi khi sàn trả lỗi -4005 (Quantity greater than max quantity)", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-maxqty-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "test.sqlite"));
    try {
      let attempt = 0;
      const mockTradeClient = {
        fetchUsdtBalanceDetails: async () => ({ walletBalance: 5000, availableBalance: 5000 }),
        fetchIsHedgeMode: async () => false,
        ensureIsolatedAndLeverage: async () => {},
        fetchExchangeLotLimits: async () => ({
          BIGTIMEUSDT: { maxQty: 10_000_000, marketMaxQty: attempt === 0 ? 1_200_000 : 1_000_000 },
        }),
        placeOrderWithSlTp: async (_creds: unknown, req: { symbol: string; entryPrice: number; qty: number }) => {
          attempt++;
          if (req.qty > 1_000_000) {
            throw new Error('Binance Trade HTTP 400: {"code":-4005,"msg":"Quantity greater than max quantity."}');
          }
          return {
            exchangeOrderId: "888",
            filledPrice: req.entryPrice,
            filledQty: req.qty,
          };
        },
      } as unknown as import("../execution/binanceTradeClient").BinanceTradeClient;

      const engine = new ExecutionEngine(
        db,
        new CircuitBreaker({ name: "maxqty-test", failureThreshold: 5, cooldownMs: 10_000 }),
        mockTradeClient
      );
      engine.setSymbolSpecs(
        new Map([
          [
            "BIGTIMEUSDT",
            {
              symbol: "BIGTIMEUSDT",
              tickSize: 0.000001,
              stepSize: 1,
              minQty: 1,
              minNotional: 5,
              maxQty: 90_000_000,
              marketMaxQty: 13_000_000,
            },
          ],
        ])
      );

      const liveCfg = {
        ...DEFAULT_ENGINE_CONFIG,
        executionMode: "LIVE" as const,
        riskPct: 4,
        maxRiskCapitalUsdt: 5000,
      };
      engine.setCredentials({ apiKey: "k", apiSecret: "s", testnet: true });
      await engine.refreshLiveBalanceIfNeeded(liveCfg);

      const ord = await engine.placeOrder(
        {
          symbol: "BIGTIMEUSDT",
          sector: "GAMEFI",
          side: "SHORT",
          entryPrice: 0.0045,
          slPrice: 0.00468,
          tpPrice: 0.004,
          leverage: 20,
          orderType: "MARKET",
        },
        liveCfg
      );

      expect(attempt).toBe(2);
      expect(ord.status).toBe("ACTIVE");
      expect(ord.qty).toBe(1_000_000);
      const logs = db.getRecentLogs(10);
      expect(logs.some((l) => l.message.includes("-4005"))).toBe(true);
    } finally {
      db.close();
    }
  });

  it("BinanceTradeClient dùng đúng Algo Order API (/fapi/v1/algoOrder, /openAlgoOrders, /algoOpenOrders) cho SL/TP", async () => {
    const { BinanceTradeClient } = await import("../execution/binanceTradeClient");
    const client = new BinanceTradeClient(
      new CircuitBreaker({ name: "algo-test", failureThreshold: 3, cooldownMs: 10_000 })
    );

    const calls: Array<{ method: string; path: string; params: Record<string, unknown> }> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
      const urlStr = String(input);
      const u = new URL(urlStr);
      const method = init?.method ?? "GET";
      const params: Record<string, unknown> = {};
      u.searchParams.forEach((v, k) => {
        params[k] = v;
      });
      calls.push({ method, path: u.pathname, params });

      if (u.pathname === "/fapi/v1/openOrders") {
        return new Response(
          JSON.stringify([
            { orderId: 111, clientOrderId: "LIM1", symbol: "BTCUSDT", type: "LIMIT", side: "BUY", price: "50000", origQty: "0.01" },
          ]),
          { status: 200 }
        );
      }
      if (u.pathname === "/fapi/v1/openAlgoOrders") {
        return new Response(
          JSON.stringify([
            { algoId: 222, clientAlgoId: "SL1", symbol: "BTCUSDT", orderType: "STOP_MARKET", side: "SELL", triggerPrice: "48000" },
          ]),
          { status: 200 }
        );
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const creds = { apiKey: "k", apiSecret: "s", testnet: true };
      await client.placeSlTpProtection(creds, { symbol: "BTCUSDT", side: "LONG", slPrice: 48000, tpPrice: 55000 });
      const algoPosts = calls.filter((c) => c.method === "POST" && c.path === "/fapi/v1/algoOrder");
      expect(algoPosts).toHaveLength(2);
      expect(algoPosts[0].params.algoType).toBe("CONDITIONAL");
      expect(algoPosts[0].params.type).toBe("STOP_MARKET");
      expect(algoPosts[0].params.triggerPrice).toBe("48000");
      expect(algoPosts[1].params.type).toBe("TAKE_PROFIT_MARKET");
      expect(algoPosts[1].params.triggerPrice).toBe("55000");

      const open = await client.fetchOpenOrders(creds, "BTCUSDT");
      expect(open).toHaveLength(2);
      expect(open.find((o) => o.type === "STOP_MARKET")?.stopPrice).toBe(48000);
      expect(open.find((o) => o.type === "STOP_MARKET")?.isAlgo).toBe(true);

      await client.cancelAllOpenOrders(creds, "BTCUSDT");
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/fapi/v1/allOpenOrders")).toBe(true);
      expect(calls.some((c) => c.method === "DELETE" && c.path === "/fapi/v1/algoOpenOrders")).toBe(true);
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Khóa placingSymbols chống Adopt trùng trong lúc đặt lệnh & tự dọn bản ghi trùng trong reconcileLiveState", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-dedup-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "test.sqlite"));
    try {
      const mockTradeClient = {
        fetchUsdtBalanceDetails: async () => ({ walletBalance: 5000, availableBalance: 4500 }),
        fetchIsHedgeMode: async () => false,
        ensureIsolatedAndLeverage: async () => {},
        fetchOpenOrders: async () => [],
        fetchOpenPositionsRisk: async () => [
          {
            symbol: "BIGTIMEUSDT",
            positionAmt: -1000,
            entryPrice: 0.0044,
            markPrice: 0.0044,
            unRealizedProfit: 0,
            leverage: 20,
            liquidationPrice: 0.0046,
          },
        ],
        placeOrderWithSlTp: async (_creds: unknown, req: { symbol: string; entryPrice: number; qty: number }) => {
          // Giả lập reconcileLiveState chạy xen vào đúng lúc placeOrder đang đợi gắn SL/TP
          await engine.reconcileLiveState(liveCfg);
          return { exchangeOrderId: "555", filledPrice: req.entryPrice, filledQty: req.qty };
        },
      } as unknown as import("../execution/binanceTradeClient").BinanceTradeClient;

      const engine = new ExecutionEngine(
        db,
        new CircuitBreaker({ name: "dedup-test", failureThreshold: 5, cooldownMs: 10_000 }),
        mockTradeClient
      );
      const liveCfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "LIVE" as const };
      engine.setCredentials({ apiKey: "k", apiSecret: "s", testnet: true });
      await engine.refreshLiveBalanceIfNeeded(liveCfg);

      await engine.placeOrder(
        {
          symbol: "BIGTIMEUSDT",
          sector: "GAMEFI",
          side: "SHORT",
          entryPrice: 0.0044,
          slPrice: 0.0046,
          tpPrice: 0.004,
          leverage: 20,
          orderType: "MARKET",
        },
        liveCfg
      );

      // Không được phép đẻ ra bản ghi TDNA_EX_ trùng lặp khi đang placeOrder
      expect(db.getOrders(10).filter((o) => o.symbol === "BIGTIMEUSDT" && o.status === "ACTIVE")).toHaveLength(1);

      // Giả lập trong DB đã lỡ có 1 bản ghi TDNA_EX_ trùng -> reconcileLiveState phải tự dọn sạch còn 1
      db.upsertOrder({
        clientOrderId: "TDNA_EX_BIGTIMEUSDT_999",
        exchangeOrderId: null,
        symbol: "BIGTIMEUSDT",
        side: "SHORT",
        mode: "LIVE",
        status: "ACTIVE",
        entryPrice: 0.0044,
        slPrice: 0,
        tpPrice: 0,
        qty: 1000,
        leverage: 20,
        riskPct: 4,
        pnl: 0,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        metaJson: JSON.stringify({ reason: "Adopt thừa" }),
      });

      await engine.reconcileLiveState(liveCfg);
      const activeAfter = db.getOrders(10).filter((o) => o.symbol === "BIGTIMEUSDT" && o.status === "ACTIVE");
      expect(activeAfter).toHaveLength(1);
      expect(activeAfter[0].clientOrderId.startsWith("TDNA_EX_")).toBe(false);
    } finally {
      db.close();
    }
  });

  it("closeOrCancelOrder (LIVE) xác thực vị thế trên sàn đã đóng sạch — giữ nguyên ACTIVE nếu sàn vẫn còn vị thế", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-closeverify-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "test.sqlite"));
    try {
      let closeCalls = 0;
      const mockTradeClient = {
        fetchUsdtBalanceDetails: async () => ({ walletBalance: 5000, availableBalance: 5000 }),
        fetchIsHedgeMode: async () => false,
        ensureIsolatedAndLeverage: async () => {},
        placeOrderWithSlTp: async (_creds: unknown, req: { entryPrice: number; qty: number }) => ({
          exchangeOrderId: "666",
          filledPrice: req.entryPrice,
          filledQty: req.qty,
        }),
        closePositionMarket: async () => {
          closeCalls++;
        },
        cancelAllOpenOrders: async () => {},
        fetchOpenPositionsRisk: async () => [
          {
            symbol: "BLESSUSDT",
            positionAmt: -213612,
            entryPrice: 0.01181,
            markPrice: 0.0115,
            unRealizedProfit: 65,
            leverage: 12,
            liquidationPrice: 0.0126,
          },
        ],
      } as unknown as import("../execution/binanceTradeClient").BinanceTradeClient;

      const engine = new ExecutionEngine(
        db,
        new CircuitBreaker({ name: "closeverify-test", failureThreshold: 5, cooldownMs: 10_000 }),
        mockTradeClient
      );
      const liveCfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "LIVE" as const };
      engine.setCredentials({ apiKey: "k", apiSecret: "s", testnet: true });
      await engine.refreshLiveBalanceIfNeeded(liveCfg);

      const ord = await engine.placeOrder(
        {
          symbol: "BLESSUSDT",
          sector: "OTHER",
          side: "SHORT",
          entryPrice: 0.01181,
          slPrice: 0.01272,
          tpPrice: 0.0102,
          leverage: 12,
          orderType: "MARKET",
        },
        liveCfg
      );

      await expect(
        engine.closeOrCancelOrder(ord.clientOrderId, 0.01146, "FORECAST_FLAT_PROFIT_EXIT", liveCfg)
      ).rejects.toThrow("Sàn Binance vẫn còn vị thế BLESSUSDT");

      // Đã thử đóng lại phần dư (2 lần) và giữ nguyên ACTIVE trên App để không báo CLOSED giả
      expect(closeCalls).toBe(2);
      expect(db.getOrders(10)[0].status).toBe("ACTIVE");
    } finally {
      db.close();
    }
  });

  it("closeAllOrders (PAPER/LIVE) tiếp tục đóng các lệnh sau ngay cả khi 1 lệnh đầu gặp lỗi", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-closeall-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "test.sqlite"));
    try {
      const closedOnExchange: string[] = [];
      const mockTradeClient = {
        fetchUsdtBalanceDetails: async () => ({ walletBalance: 5000, availableBalance: 5000 }),
        fetchIsHedgeMode: async () => false,
        ensureIsolatedAndLeverage: async () => {},
        fetchOpenOrders: async () => [],
        fetchOpenPositionsRisk: async () => [
          {
            symbol: "IDUSDT",
            positionAmt: -1000,
            entryPrice: 0.02,
            markPrice: 0.019,
            unRealizedProfit: 1,
            leverage: 10,
            liquidationPrice: 0.022,
          },
        ],
        fetchRecentNetIncome: async () => 10,
        cancelAllOpenOrders: async () => {},
        placeOrderWithSlTp: async (_creds: unknown, req: { entryPrice: number; qty: number }) => ({
          exchangeOrderId: "700",
          filledPrice: req.entryPrice,
          filledQty: req.qty,
        }),
        closePositionMarket: async (_creds: unknown, symbol: string) => {
          if (symbol === "IDUSDT") {
            throw new Error("Cầu dao [BINANCE_TRADE] đang NGẮT");
          }
          closedOnExchange.push(symbol);
        },
      } as unknown as import("../execution/binanceTradeClient").BinanceTradeClient;

      const engine = new ExecutionEngine(
        db,
        new CircuitBreaker({ name: "closeall-test", failureThreshold: 5, cooldownMs: 10_000 }),
        mockTradeClient
      );
      const liveCfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "LIVE" as const };
      engine.setCredentials({ apiKey: "k", apiSecret: "s", testnet: true });
      await engine.refreshLiveBalanceIfNeeded(liveCfg);

      await engine.placeOrder(
        { symbol: "IDUSDT", sector: "WEB3", side: "SHORT", entryPrice: 0.02, slPrice: 0.021, tpPrice: 0.018, leverage: 10, orderType: "MARKET" },
        liveCfg
      );
      await engine.placeOrder(
        { symbol: "ETHUSDT", sector: "L1", side: "SHORT", entryPrice: 2000, slPrice: 2100, tpPrice: 1800, leverage: 10, orderType: "MARKET" },
        liveCfg
      );

      await expect(
        engine.closeAllOrders(new Map([["IDUSDT", 0.019], ["ETHUSDT", 1950]]), "Đóng tất cả", liveCfg)
      ).rejects.toThrow("Đã đóng 1/2 lệnh");

      // Dù IDUSDT lỗi, ETHUSDT vẫn phải được đóng sạch!
      expect(closedOnExchange).toContain("ETHUSDT");
      const orders = db.getOrders(10);
      expect(orders.find((o) => o.symbol === "ETHUSDT")?.status).toBe("CLOSED");
      expect(orders.find((o) => o.symbol === "IDUSDT")?.status).toBe("ACTIVE");
    } finally {
      db.close();
    }
  });

  it("Tự động căn đòn bẩy sát khoảng cách Entry -> SL (đệm 2.0%) để Liq nằm ngoài SL mà không phình ký quỹ thừa", async () => {
    const { db, engine } = setupEngine();
    try {
      const cfg = { ...DEFAULT_ENGINE_CONFIG, executionMode: "PAPER" as const, riskPct: 4 };

      // TH1: SL = 3.30% (giống ENAUSDT) -> 100 / (3.30 + 2.0) = 18.86 -> 18x (không hạ quá sâu xuống 15x gây tốn ký quỹ)
      const ord1 = await engine.placeOrder(
        {
          symbol: "ENAUSDT",
          sector: "DEFI",
          side: "SHORT",
          entryPrice: 0.1213,
          slPrice: 0.1253,
          tpPrice: 0.1162,
          leverage: 20,
          orderType: "MARKET",
        },
        cfg
      );
      expect(ord1.leverage).toBe(18);

      // TH2: SL = 2.0% -> 100 / (2.0 + 2.0) = 25 -> giữ nguyên trần 20x tối ưu vốn
      const ord2 = await engine.placeOrder(
        {
          symbol: "BTCUSDT",
          sector: "MAJORS",
          side: "SHORT",
          entryPrice: 50000,
          slPrice: 51000,
          tpPrice: 47000,
          leverage: 20,
          orderType: "MARKET",
        },
        cfg
      );
      expect(ord2.leverage).toBe(20);
    } finally {
      db.close();
    }
  });

  it("BinanceTradeClient tự đồng bộ Time Offset khi gặp -1021 và tách riêng CircuitBreaker Đọc vs Đặt/Đóng lệnh", async () => {
    const orderBreaker = new CircuitBreaker({ name: "TEST_ORDER", failureThreshold: 2, cooldownMs: 60_000 });
    const readBreaker = new CircuitBreaker({ name: "TEST_READ", failureThreshold: 2, cooldownMs: 60_000 });
    const client = new BinanceTradeClient(orderBreaker, readBreaker);
    const creds = { apiKey: "k", apiSecret: "s", testnet: false };

    const origFetch = globalThis.fetch;
    let timeCalls = 0;
    let getCalls = 0;
    try {
      globalThis.fetch = (async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes("/fapi/v1/time")) {
          timeCalls++;
          // Lần 1 giả lập chưa khớp (offset 0), lần 2 (force resync sau -1021) trả serverTime +12s
          const serverTime = timeCalls === 1 ? Date.now() : Date.now() + 12_000;
          return new Response(JSON.stringify({ serverTime }), { status: 200 });
        }
        if (url.includes("/fapi/v2/balance")) {
          getCalls++;
          if (getCalls === 1) {
            return new Response(
              JSON.stringify({ code: -1021, msg: "Timestamp for this request is outside of the recvWindow." }),
              { status: 400 }
            );
          }
          if (getCalls === 2) {
            return new Response(JSON.stringify([{ asset: "USDT", balance: "1234.5", availableBalance: "1000" }]), {
              status: 200,
            });
          }
          return new Response("timeout error", { status: 500 });
        }
        if (url.includes("/fapi/v1/order")) {
          return new Response(JSON.stringify({ orderId: 999, avgPrice: "100", executedQty: "1" }), { status: 200 });
        }
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      // 1. Gặp -1021 ở GET balance -> tự resync /time lần 2 và thành công
      const bal = await client.fetchUsdtBalanceDetails(creds);
      expect(bal.walletBalance).toBe(1234.5);
      expect(timeCalls).toBe(2);

      // 2. Làm readBreaker ngắt mạch (2 lỗi HTTP 500) -> lần 3 bị chặn bởi cầu dao TEST_READ
      await expect(client.fetchUsdtBalanceDetails(creds)).rejects.toThrow();
      await expect(client.fetchUsdtBalanceDetails(creds)).rejects.toThrow();
      await expect(client.fetchUsdtBalanceDetails(creds)).rejects.toThrow("TEST_READ");

      // 3. orderBreaker vẫn CLOSED -> lệnh đóng vị thế khẩn cấp (POST) vẫn hoạt động bình thường!
      await expect(client.closePositionMarket(creds, "BTCUSDT", "LONG", 0.1)).resolves.toBeUndefined();
    } finally {
      globalThis.fetch = origFetch;
    }
  });

  it("Dual-Engine tách quota độc lập giữa TREND (4) và SCALP (6), chống trùng mã và tính Risk % riêng", async () => {
    const { db, engine } = setupEngine();
    try {
      const cfg = {
        ...DEFAULT_ENGINE_CONFIG,
        riskPct: 2.5,
        maxOpenPositions: 2,
        scalpEnabled: true,
        scalpMaxOpenPositions: 3,
        scalpRiskPct: 2.0,
      };
      // Đặt 2 lệnh TREND (đạt trần Trend = 2)
      const t1 = await engine.placeOrder(
        { symbol: "BTCUSDT", side: "LONG", entryPrice: 100, slPrice: 95, tpPrice: 110, leverage: 5, orderType: "MARKET", strategyType: "TREND" },
        cfg
      );
      await engine.placeOrder(
        { symbol: "ETHUSDT", side: "LONG", entryPrice: 100, slPrice: 95, tpPrice: 110, leverage: 5, orderType: "MARKET", strategyType: "TREND" },
        cfg
      );
      expect(t1.riskPct).toBe(2.5);
      expect(JSON.parse(t1.metaJson).strategyType).toBe("TREND");

      // Lệnh TREND thứ 3 phải bị chặn
      await expect(
        engine.placeOrder(
          { symbol: "SOLUSDT", side: "LONG", entryPrice: 100, slPrice: 95, tpPrice: 110, leverage: 5, orderType: "MARKET", strategyType: "TREND" },
          cfg
        )
      ).rejects.toThrow("Nhánh Trend");

      // Nhưng lệnh SCALP trên mã khác vẫn vào bình thường và dùng Risk 2.0%
      const s1 = await engine.placeOrder(
        { symbol: "SOLUSDT", side: "LONG", entryPrice: 100, slPrice: 95, tpPrice: 109, leverage: 5, orderType: "MARKET", strategyType: "SCALP" },
        cfg
      );
      expect(s1.riskPct).toBe(2.0);
      expect(JSON.parse(s1.metaJson).strategyType).toBe("SCALP");

      // Chống trùng mã giữa 2 nhánh: BTCUSDT đang mở ở TREND -> SCALP không được mở trùng
      await expect(
        engine.placeOrder(
          { symbol: "BTCUSDT", side: "LONG", entryPrice: 100, slPrice: 95, tpPrice: 109, leverage: 5, orderType: "MARKET", strategyType: "SCALP" },
          cfg
        )
      ).rejects.toThrow("đang hoạt động");

      const snap = engine.getSnapshot(cfg);
      expect(snap.trendOpenCount).toBe(2);
      expect(snap.scalpOpenCount).toBe(1);
    } finally {
      db.close();
    }
  });

  it("Full-Auto Pass 2 tự vào lệnh SCALP 1H·5M với TP = 1.8R, giới hạn 1/ngành và tôn trọng công tắc tắt", async () => {
    const { db, engine } = setupEngine();
    try {
      const cfg = {
        ...DEFAULT_ENGINE_CONFIG,
        autoTradeEnabled: true,
        scalpEnabled: true,
        scalpMaxOpenPositions: 6,
        scalpRiskPct: 2.0,
      };
      const mkItem = (symbol: string, sector: string, p1h: number, sb: number, rs: number, bias5m: "LONG" | "SHORT" | "NEUTRAL") => ({
        symbol,
        sector,
        tier: "S-TIER" as const,
        score: 88,
        direction: "LONG" as const,
        triggerState: "WATCHING" as const,
        triggerReason: "Test",
        lastPrice: 100,
        suggestedEntry: 100,
        stopLoss: 95,
        takeProfit1: 104,
        takeProfit2: 106,
        takeProfit3: 108, // R:R = 1.6 >= 1.1
        riskRewardRatio: 1.6,
        optimalLeverage: 10,
        rsVsBtc24h: rs,
        smartBias: sb,
        tf1d: { interval: "1d", bias: "NEUTRAL", probability: 55, currentPrice: 100, projectedTarget: 102, projectedChangePct: 2, upperBand: 105, lowerBand: 95 },
        tf1h: { interval: "1h", bias: "LONG", probability: p1h, currentPrice: 100, projectedTarget: 108, projectedChangePct: 8, upperBand: 109, lowerBand: 94 },
        tf5m: { interval: "5m", bias: bias5m, probability: 78, currentPrice: 100, projectedTarget: 102, projectedChangePct: 2, upperBand: 103, lowerBand: 97 },
      });

      const forecast = {
        evaluatedCount: 3,
        goldenTriggerCount: 0,
        waitingPullbackCount: 0,
        sTierCount: 3,
        evaluatedAt: Date.now(),
        items: [
          mkItem("SUIUSDT", "LAYER1", 90, 0.4, 2.5, "LONG"),  // Đạt chuẩn Cổng 1 -> VÀO
          mkItem("APTUSDT", "LAYER1", 91, 0.45, 3.2, "LONG"), // Trùng ngành LAYER1 -> BỎ QUA
          mkItem("PEPEUSDT", "MEME", 86, 0.3, 3.5, "LONG"),   // Đạt chuẩn Cổng 2 (RS-Break) -> VÀO
          mkItem("DOGEUSDT", "MEME", 90, 0.4, 3.5, "SHORT"),  // 5M ngược hướng -> BỎ QUA
        ],
      };

      const snap = await engine.processCycle({
        priceMap: new Map([["SUIUSDT", 100], ["APTUSDT", 100], ["PEPEUSDT", 100], ["DOGEUSDT", 100]]),
        forecast: forecast as never,
        config: cfg,
      });

      expect(snap.scalpOpenCount).toBe(2);
      const sui = snap.openOrders.find((o) => o.symbol === "SUIUSDT")!;
      const pepe = snap.openOrders.find((o) => o.symbol === "PEPEUSDT")!;
      expect(sui).toBeDefined();
      expect(pepe).toBeDefined();
      // Entry 100, SL 95 (dist = 5) -> TP 1.8R = 100 + 5 * 1.8 = 109
      expect(sui.tpPrice).toBeCloseTo(109, 4);
      // Meta-Labeling Cold-Start Prior tự chỉnh Bet Size (không làm vỡ tỷ lệ gốc quá 1.5x)
      expect(sui.riskPct).toBeGreaterThan(1.0);
      expect(sui.riskPct).toBeLessThanOrEqual(3.0);
      const suiMeta = JSON.parse(sui.metaJson);
      expect(suiMeta.strategyType).toBe("SCALP");
      expect(Array.isArray(suiMeta.metaFeatures)).toBe(true);
      expect(suiMeta.metaFeatures.length).toBe(7);
      expect(typeof suiMeta.metaScale).toBe("number");
      expect(snap.openOrders.some((o) => o.symbol === "APTUSDT")).toBe(false);
      expect(snap.openOrders.some((o) => o.symbol === "DOGEUSDT")).toBe(false);
      expect(snap.metaLabelingEnabled).toBe(true);
      expect(snap.metaLearningStatus).toBeDefined();
      expect(snap.metaLearningStatus!.trained).toBe(false);
      expect(snap.metaAdvisoryBySymbol?.["SUIUSDT"]).toBeDefined();

      // Khi tắt chế độ máy học -> metaLearningStatus phải undefined & metaAdvisoryBySymbol rỗng
      const snapOff = engine.getSnapshot({ ...cfg, metaLabelingEnabled: false });
      expect(snapOff.metaLabelingEnabled).toBe(false);
      expect(snapOff.metaLearningStatus).toBeUndefined();
      expect(Object.keys(snapOff.metaAdvisoryBySymbol ?? {}).length).toBe(0);
    } finally {
      db.close();
    }
  });

  it("OnlineMetaLabeler với Time-Decay 0.975 ưu tiên mẫu mới nhất khi chế độ thị trường đảo chiều", async () => {
    const { OnlineMetaLabeler } = await import("../execution/metaLabeler");
    const labeler = new OnlineMetaLabeler();
    // 25 mẫu cũ: [1,0,0,0,0,0,0] -> thua (0); 25 mẫu mới hơn: [1,0,0,0,0,0,0] -> thắng (1)
    const oldLoss = Array.from({ length: 25 }, () => ({ x: [1, 0, 0, 0, 0, 0, 0], y: 0 as const }));
    const newWin = Array.from({ length: 25 }, () => ({ x: [1, 0, 0, 0, 0, 0, 0], y: 1 as const }));
    const ok = labeler.fit([...oldLoss, ...newWin], 250, 0.05, 0.25, 0.975);
    expect(ok).toBe(true);
    // Nhờ Time-Decay 0.975, mẫu mới chiếm ưu thế rõ rệt (> 0.55)
    expect(labeler.predictProb([1, 0, 0, 0, 0, 0, 0])).toBeGreaterThan(0.55);
  });

  it("computeOiRegimeExecutionAdjustments xử lý đúng Fallback, LONG_LIQ, GOM_LONG, Stealth, OI-Break và kẹp trần 1.5x Risk", async () => {
    // 1. Khi OI chưa sẵn sàng -> không chặn lệnh (1.0x)
    const cold = computeOiRegimeExecutionAdjustments({
      direction: "LONG",
      oiReady: false,
      oiRegime: "LONG_LIQ",
      rOi1h: 2.5,
      oiChange1hPct: -3.0,
      rVol1h: 1.0,
      takerBuyPct1h: 45,
      tf1h: { bias: "LONG", probability: 86, expectedReturnPct: 2.1 },
    });
    expect(cold.oiScale).toBe(1.0);
    expect(cold.isOiBreakScalp).toBe(false);

    // 2. LONG_LIQ -> giảm size 0.55x
    const liq = computeOiRegimeExecutionAdjustments({
      direction: "LONG",
      oiReady: true,
      oiRegime: "LONG_LIQ",
      rOi1h: 1.9,
      oiChange1hPct: -1.5,
      rVol1h: 1.8,
      takerBuyPct1h: 42,
      tf1h: { bias: "LONG", probability: 80, expectedReturnPct: 1.5 },
    });
    expect(liq.oiScale).toBe(0.55);
    expect(liq.regimeLabel).toBe("Xả Long");

    // 3. GOM_LONG + Stealth Accumulation + OI-Break
    const stealthBreak = computeOiRegimeExecutionAdjustments({
      direction: "LONG",
      oiReady: true,
      oiRegime: "GOM_LONG",
      rOi1h: 2.3,
      oiChange1hPct: 2.4,
      rVol1h: 1.15,
      takerBuyPct1h: 56,
      tf1h: { bias: "LONG", probability: 84, expectedReturnPct: 2.2 },
    });
    expect(stealthBreak.isStealth).toBe(true);
    expect(stealthBreak.oiScale).toBe(1.3);
    expect(stealthBreak.isOiBreakScalp).toBe(true);
    expect(stealthBreak.regimeLabel).toBe("Gom Long");

    // 4. Kiểm tra placeOrder kẹp trần cứng effectiveRiskPct <= configuredRiskPct * 1.5 khi nhân metaScale * oiScale
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "tradedna-oi-cap-"));
    tempDirs.push(tmpDir);
    const db = new LocalDatabase(path.join(tmpDir, "oi-cap.sqlite"));
    const breaker = new CircuitBreaker({ name: "TEST_OI_CAP" });
    const engine = new ExecutionEngine(db, breaker);
    try {
      const cfg = { ...DEFAULT_ENGINE_CONFIG, riskPct: 2.5 };
      const ord = await engine.placeOrder(
        {
          symbol: "BTCUSDT",
          side: "LONG",
          entryPrice: 90000,
          slPrice: 88000,
          tpPrice: 94000,
          leverage: 10,
          orderType: "MARKET",
          metaScale: 1.35,
          oiScale: 1.3,
          oiRegime: "GOM_LONG",
          rOi1h: 2.3,
        },
        cfg
      );
      expect(ord.riskPct).toBe(3.75); // 2.5 * 1.5 = 3.75 (không bị phình thành 2.5 * 1.35 * 1.3 = 4.39)
      const parsedMeta = JSON.parse(ord.metaJson) as { oiScale?: number; oiRegime?: string; rOi1h?: number };
      expect(parsedMeta.oiScale).toBe(1.3);
      expect(parsedMeta.oiRegime).toBe("GOM_LONG");
      expect(parsedMeta.rOi1h).toBe(2.3);
    } finally {
      db.close();
    }
  });
});
