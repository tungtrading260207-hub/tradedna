import { describe, expect, it } from "vitest";
import { askMrTungBrain, type BrainFullContext } from "../../src/core/mrtungBrainChat";

describe("MrTung Brain Chat Local", () => {
  const sampleCtx: BrainFullContext = {
    forecastItems: [
      {
        symbol: "BTWUSDT",
        sector: "EMERGING / OTHER",
        tier: "S-TIER",
        score: 84,
        direction: "SHORT",
        triggerState: "GOLDEN_TRIGGER",
        triggerReason: "Đồng pha SHORT 1D + 1H + 5M tại vùng Entry",
        lastPrice: 0.6894,
        suggestedEntry: 0.69,
        stopLoss: 0.74,
        takeProfit1: 0.66,
        takeProfit3: 0.62,
        riskRewardRatio: 1.5,
        effectiveRRAtCurrentPrice: 1.5,
        entryDriftPct: 0.1,
        slDistancePct: 7.1,
        optimalLeverage: 7,
        tf1d: { bias: "SHORT", probability: 55, expectedReturnPct: -4.8 },
        tf1h: { bias: "SHORT", probability: 63, expectedReturnPct: -9.7 },
        tf5m: { bias: "SHORT", probability: 60, expectedReturnPct: -2.6 },
        fundingRatePct: 0.01,
        takerBuyPct1h: 44,
        rsVsBtc24h: -2.1,
      },
    ],
    market: null,
    execution: {
      mode: "PAPER",
      autoTradeEnabled: false,
      availableBalanceUsdt: 10000,
      dailyRealizedPnlUsd: 4.5,
      dailyDrawdownPct: 0,
      killSwitchActive: false,
      maxOpenPositions: 5,
      winRatePct: 100,
      openOrders: [
        {
          symbol: "BTWUSDT",
          side: "SHORT",
          status: "ACTIVE",
          entryPrice: 0.6902,
          slPrice: 0.7447,
          tpPrice: 0.6224,
          qty: 3669.7,
          leverage: 7,
          pnl: 2.94,
        },
      ],
    },
    livePrices: { BTWUSDT: { p: 0.6894, c: -3.2 } },
    selectedSymbol: "BTWUSDT",
    lastDiscussedSymbol: null,
  };

  it("Trả lời đúng Top Kèo Vàng hiện có", () => {
    const res = askMrTungBrain("Kèo nào ngon nhất lúc này?", sampleCtx);
    expect(res.intent).toBe("TOP_GOLDEN");
    expect(res.text).toContain("BTWUSDT");
    expect(res.text).toContain("SHORT");
  });

  it("Nhận diện mã coin trong câu hỏi tiếng Việt tự nhiên và phân tích đa khung", () => {
    const res = askMrTungBrain("Phân tích giúp tao con btw thế nào", sampleCtx);
    expect(res.intent).toBe("SYMBOL_DEEP_ANALYSIS");
    expect(res.resolvedSymbol).toBe("BTWUSDT");
    expect(res.text).toContain("84/100");
  });

  it("Kiểm tra chính xác trạng thái các lệnh đang mở", () => {
    const res = askMrTungBrain("Kiểm tra các lệnh đang mở", sampleCtx);
    expect(res.intent).toBe("EXECUTION_STATUS");
    expect(res.text).toContain("BTWUSDT");
    expect(res.text).toContain("+$2.94");
    expect(res.followUpSuggestions.length).toBeGreaterThan(0);
  });

  it("Đào sâu mạch hội thoại Level 2 và Level 3 theo ngữ cảnh Lyly", () => {
    const ctxFollow: BrainFullContext = { ...sampleCtx, lastDiscussedSymbol: "BTWUSDT" };
    const deep = askMrTungBrain("Giải thích sâu dòng tiền và funding con này", ctxFollow);
    expect(deep.intent).toBe("SYMBOL_DEEP_DIVE_LEVEL2");
    expect(deep.text).toContain("BTWUSDT");

    const tactical = askMrTungBrain("Cách chốt lời và dời SL thế nào?", ctxFollow);
    expect(tactical.intent).toBe("SYMBOL_TACTICAL_LEVEL3");
    expect(tactical.text).toContain("TP1");
    expect(tactical.text).toContain("TP3");
  });

  it("Tư vấn chia vốn $300 và hướng dẫn kết nối LIVE / Khóa trần / Đặt vốn Paper", () => {
    const capRes = askMrTungBrain("Vốn 300 đô thì cấu hình sao?", sampleCtx);
    expect(capRes.intent).toBe("CAPITAL_ADVISOR");
    expect(capRes.text).toContain("Risk 2.5%");

    const guideRes = askMrTungBrain("Hướng dẫn chuyển sang LIVE và khóa trần vốn", sampleCtx);
    expect(guideRes.intent).toBe("USER_GUIDE");
    expect(guideRes.text).toContain("Két sắt DPAPI");
    expect(guideRes.text).toContain("Đặt vốn Paper");
  });

  it("Phân tầng rạch ròi các intent hướng dẫn mới (Sync/Crash, API Key/Testnet, Terminal/TradingView)", () => {
    const syncRes = askMrTungBrain("Đang có lệnh mà tắt app đột ngột hoặc mất điện thì có đồng bộ lại không?", sampleCtx);
    expect(syncRes.intent).toBe("SYNC_AND_CRASH_RECOVERY_GUIDE");
    expect(syncRes.text).toContain("STOP_MARKET");
    expect(syncRes.text).toContain("LIMIT");

    const apiRes = askMrTungBrain("Hướng dẫn tạo API Key demo.binance.com và sửa lỗi -2015", sampleCtx);
    expect(apiRes.intent).toBe("BINANCE_API_KEY_GUIDE");
    expect(apiRes.text).toContain("demo.binance.com");
    expect(apiRes.text).toContain("-2015");

    const tvRes = askMrTungBrain("Cách dùng trang Phân tích Mã đơn và Biểu đồ TradingView", sampleCtx);
    expect(tvRes.intent).toBe("TERMINAL_AND_TV_GUIDE");
    expect(tvRes.text).toContain("ChronoFractal");
    expect(tvRes.text).toContain("TradingView");

    const tsRes = askMrTungBrain("Tại sao tiền ví bị trừ mà không thấy lệnh chạy, có phải lỗi cần bảo trì không?", sampleCtx);
    expect(tsRes.intent).toBe("TROUBLESHOOTING_MATRIX_GUIDE");
    expect(tsRes.text).toContain("EMERGENCY_CLOSE_SL_TP_FAILED");
    expect(tsRes.text).toContain("Regime Shield");
    expect(tsRes.text).toContain("Chẩn đoán trực tiếp máy anh");

    const follow2 = askMrTungBrain("2", { ...sampleCtx, lastIntent: tsRes.intent });
    expect(follow2.intent).toBe("TROUBLESHOOT_FOLLOWUP");
    expect(follow2.text).toContain("Đào sâu Nhánh 2");

    const onboardRes = askMrTungBrain("Người mới bắt đầu từ đâu để vận hành tối ưu nhất?", sampleCtx);
    expect(onboardRes.intent).toBe("ONBOARDING_AND_OPTIMAL_WORKFLOW");
    expect(onboardRes.text).toContain("Bước 1");
    expect(onboardRes.text).toContain("Bước 4");

    const termRes = askMrTungBrain("POC và CVD là gì?", sampleCtx);
    expect(termRes.intent).toBe("GLOSSARY_GUIDE");
    expect(termRes.text).toContain("Point of Control");
    expect(termRes.text).toContain("True CVD");

    const fullDictRes = askMrTungBrain("Xem toàn bộ từ điển thuật ngữ tiếng Anh", sampleCtx);
    expect(fullDictRes.intent).toBe("GLOSSARY_GUIDE");
    expect(fullDictRes.text).toContain("Chỉ báo & Dự phóng");
    expect(fullDictRes.text).toContain("Vận hành Hệ thống");
    expect(fullDictRes.text).toContain("Kill-Switch");
    expect(fullDictRes.text).toContain("Reconcile");

    const opsTermRes = askMrTungBrain("Reconcile và Full-Auto là gì?", sampleCtx);
    expect(opsTermRes.intent).toBe("GLOSSARY_GUIDE");
    expect(opsTermRes.text).toContain("Vận hành Hệ thống");

    const goldenBlockRes = askMrTungBrain("tại sao đang kèo vàng mà hệ thống không tự động vào lệnh.", sampleCtx);
    expect(goldenBlockRes.intent).toBe("TROUBLESHOOTING_MATRIX_GUIDE");
    expect(goldenBlockRes.text).toContain("Full-Auto không vào lệnh");

    const ksTermRes = askMrTungBrain("Kill-Switch là gì?", sampleCtx);
    expect(ksTermRes.intent).toBe("GLOSSARY_GUIDE");
    expect(ksTermRes.text).toContain("Kill-Switch");

    // Kiểm chứng Ma trận Tình huống Thực chiến đa nhánh (không bị tầng trên cướp intent)
    const autoCloseRes = askMrTungBrain("Tại sao lệnh đang lãi mà hệ thống tự động đóng lệnh hoặc tự hủy LIMIT?", sampleCtx);
    expect(autoCloseRes.intent).toBe("TROUBLESHOOTING_MATRIX_GUIDE");
    expect(autoCloseRes.text).toContain("FORECAST_FLAT_PROFIT_EXIT");

    const levRes = askMrTungBrain("Tại sao Kèo Vàng đòn bẩy chỉ 20x còn bên Mã đơn lên 125x?", sampleCtx);
    expect(levRes.intent).toBe("TROUBLESHOOTING_MATRIX_GUIDE");
    expect(levRes.text).toContain("leverageBracket");

    const usbRes = askMrTungBrain("Tại sao cắm USB sang máy khác lại bắt nhập lại API Key?", sampleCtx);
    expect(usbRes.intent).toBe("TROUBLESHOOTING_MATRIX_GUIDE");
    expect(usbRes.text).toContain("DPAPI");

    const liqShieldRes = askMrTungBrain("Liq Shield là gì?", sampleCtx);
    expect(liqShieldRes.intent).toBe("GLOSSARY_GUIDE");
    expect(liqShieldRes.text).toContain("Pivot 1H");

    const fiveChanRes = askMrTungBrain("5 kênh Kèo Vàng là gì?", sampleCtx);
    expect(fiveChanRes.intent).toBe("GLOSSARY_GUIDE");
    expect(fiveChanRes.text).toContain("Whale Trap");

    const sectorRes = askMrTungBrain("Ngành nào đang hút tiền mạnh?", sampleCtx);
    expect(sectorRes.intent).toBe("MARKET_SECTORS");
  });

  it("Nhận diện và báo cáo kèo SCALP 1H·5M khi chưa có GOLDEN_TRIGGER", () => {
    const scalpCtx: BrainFullContext = {
      ...sampleCtx,
      forecastItems: [
        {
          ...sampleCtx.forecastItems[0]!,
          symbol: "SUIUSDT",
          tier: "S-TIER",
          score: 89,
          direction: "LONG",
          triggerState: "WATCHING",
          lastPrice: 100,
          suggestedEntry: 100,
          stopLoss: 95,
          takeProfit3: 108,
          effectiveRRAtCurrentPrice: 1.6,
          entryDriftPct: 0.2,
          rsVsBtc24h: 2.8,
          smartBias: 0.42,
          tf1h: { bias: "LONG", probability: 90, expectedReturnPct: 8 },
          tf5m: { bias: "LONG", probability: 78, expectedReturnPct: 2 },
        },
      ],
    };
    const res = askMrTungBrain("Kèo nào ngon nhất lúc này?", scalpCtx);
    expect(res.intent).toBe("TOP_GOLDEN");
    expect(res.text).toContain("SCALP 1H·5M");
    expect(res.text).toContain("SUIUSDT");
    expect(res.text).toContain("TP 1.8R");
  });
});
