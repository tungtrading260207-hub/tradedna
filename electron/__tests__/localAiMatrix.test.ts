import { describe, expect, it } from "vitest";
import { evaluateLocalAiMatrix } from "../../src/core/localAiMatrix";

describe("AI Local & Ma trận Tình huống (Lyly-style)", () => {
  it("Cảnh báo ngược sóng lớn 1D khi 1H đi ngược chiều 1D", () => {
    const v = evaluateLocalAiMatrix({
      symbol: "RIVERUSDT",
      lastPrice: 1.23,
      direction: "LONG",
      triggerState: "WATCHING",
      tf1d: { bias: "SHORT", probability: 65, expectedReturnPct: -5.2 },
      tf1h: { bias: "LONG", probability: 63, expectedReturnPct: 4.1 },
      tf5m: { bias: "LONG", probability: 58, expectedReturnPct: 1.2 },
    });
    expect(v.code).toBe("COUNTER_1D_BLOCKED");
    expect(v.tone).toBe("CAUTION");
  });

  it("Báo Thời điểm Vàng khi 1D + 1H + 5M đồng pha tại vùng Entry", () => {
    const v = evaluateLocalAiMatrix({
      symbol: "BTWUSDT",
      lastPrice: 0.69,
      direction: "SHORT",
      triggerState: "GOLDEN_TRIGGER",
      score: 84,
      entryDriftPct: 0.4,
      riskRewardRatio: 1.8,
      tf1d: { bias: "SHORT", probability: 60, expectedReturnPct: -4.8 },
      tf1h: { bias: "SHORT", probability: 68, expectedReturnPct: -9.5 },
      tf5m: { bias: "SHORT", probability: 62, expectedReturnPct: -2.6 },
      takerBuyPct1h: 42,
    });
    expect(v.code).toBe("GOLDEN_TRIGGER_READY");
    expect(v.tone).toBe("BEARISH");
  });

  it("Cảnh báo đảo chiều nguy hiểm khi đang giữ lệnh mà cả 1H và 5M quay đầu", () => {
    const v = evaluateLocalAiMatrix({
      symbol: "MAGMAUSDT",
      lastPrice: 0.36,
      direction: "LONG",
      tf1d: { bias: "SHORT", probability: 57, expectedReturnPct: -8 },
      tf1h: { bias: "LONG", probability: 70, expectedReturnPct: 6 },
      tf5m: { bias: "LONG", probability: 66, expectedReturnPct: 3 },
      activeOrder: {
        side: "SHORT",
        status: "ACTIVE",
        entryPrice: 0.35,
        slPrice: 0.38,
        tpPrice: 0.31,
        pnl: -12,
      },
    });
    expect(v.code).toBe("POS_FLIP_WARNING");
    expect(v.tone).toBe("DANGER");
  });
});
