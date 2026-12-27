import { describe, expect, it } from "vitest";
import { CandleRingBuffer, type RingBufferCandle } from "../core/ringBuffer";
import { MultiTimeframeForecastEngine } from "../forecast/multiTimeframeEngine";
import type { CleanAssetItem } from "../market/junkFilter";
import { DEFAULT_ENGINE_CONFIG } from "../storage/sqlite";

function makeSyntheticCandles(count: number, startPrice: number, driftPerBar: number, intervalMs: number): RingBufferCandle[] {
  const out: RingBufferCandle[] = [];
  let price = startPrice;
  const baseTime = 1_700_000_000_000;
  for (let i = 0; i < count; i++) {
    const wave = Math.sin(i * 0.35) * (startPrice * 0.008);
    const open = price;
    const close = Math.max(1, price + driftPerBar + wave * 0.2);
    const high = Math.max(open, close) + startPrice * 0.005;
    const low = Math.min(open, close) - startPrice * 0.005;
    out.push({
      openTime: baseTime + i * intervalMs,
      open,
      high,
      low,
      close,
      volume: 10_000 + (i % 7) * 1500,
      closeTime: baseTime + i * intervalMs + intervalMs - 1,
      quoteVolume: 1_000_000,
      takerBuyQuoteVolume: 560_000,
    });
    price = close;
  }
  return out;
}

describe("Bước 3 — Động cơ Dự phóng Đa khung (1D -> 1H -> 5M)", () => {
  it("Đánh giá hợp lưu đa khung, tính Entry/SL/TP, R:R và xếp hạng từ RingBuffer", () => {
    const ringBuffers = new Map<string, CandleRingBuffer>();

    const rb1d = new CandleRingBuffer(500);
    rb1d.pushBatch(makeSyntheticCandles(220, 100, 0.2, 86_400_000));
    ringBuffers.set("SOLUSDT:1d", rb1d);

    const rb1h = new CandleRingBuffer(500);
    rb1h.pushBatch(makeSyntheticCandles(220, 135, 0.05, 3_600_000));
    ringBuffers.set("SOLUSDT:1h", rb1h);

    const rb5m = new CandleRingBuffer(500);
    rb5m.pushBatch(makeSyntheticCandles(200, 145, 0.01, 300_000));
    ringBuffers.set("SOLUSDT:5m", rb5m);

    const lastPrice = rb5m.latest()!.close;
    const cleanAssets: CleanAssetItem[] = [
      {
        symbol: "SOLUSDT",
        sector: "HIGH-PERFORMANCE LAYER 1",
        lastPrice,
        priceChangePercent: 3.5,
        rsVsBtc24h: 2.1,
        quoteVolume24h: 500_000_000,
        tradesCount24h: 350_000,
        volatility24hPct: 4.5,
        liquidityRankScore: 95,
        fundingRatePct: 0.01,
        openInterestUsd: 250_000_000,
        takerBuyPct1h: 56.0,
      },
    ];

    const engine = new MultiTimeframeForecastEngine();
    const snap = engine.evaluateAll({
      cleanAssets,
      ringBuffers,
      config: DEFAULT_ENGINE_CONFIG,
    });

    expect(snap.evaluatedCount).toBe(1);
    const item = snap.items[0];
    expect(item.symbol).toBe("SOLUSDT");
    expect(item.score).toBeGreaterThanOrEqual(0);
    expect(item.score).toBeLessThanOrEqual(100);
    expect(item.tf1d.probability).toBeGreaterThan(0);
    expect(item.tf1h.probability).toBeGreaterThan(0);
    expect(item.tf5m?.probability).toBeGreaterThan(0);
    expect(item.suggestedEntry).toBeGreaterThan(0);
    expect(item.stopLoss).toBeGreaterThan(0);
    expect(item.takeProfit3).toBeGreaterThan(0);
    expect(item.optimalLeverage).toBeGreaterThanOrEqual(1);
    expect(item.optimalLeverage).toBeLessThanOrEqual(20);
    // Nếu 1D ngược pha với 1H, tuyệt đối không được cấp GOLDEN_TRIGGER
    if (item.tf1d.bias !== "NEUTRAL" && item.tf1d.bias !== item.direction) {
      expect(item.triggerState).toBe("WATCHING");
    }

    const bundle = engine.getSymbolChartBundle({
      symbol: "SOLUSDT",
      ringBuffers,
      item,
    });
    expect(bundle.timeframes.d1.historyBars.length).toBeGreaterThan(0);
    expect(bundle.timeframes.h1.historyBars.length).toBeGreaterThan(0);
    expect(bundle.timeframes.m5.historyBars.length).toBeGreaterThan(0);
    expect(bundle.timeframes.h1.basis26.length).toBeGreaterThan(0);
    expect(bundle.timeframes.h1.volMa26.length).toBeGreaterThan(0);
    expect(bundle.timeframes.h1.volMa26.every((v) => v >= 0)).toBe(true);

    // Kiểm chứng prioritySymbols: mã nằm ngoài Top 40 nhưng đang giữ lệnh vẫn được dự phóng liên tục
    const filler = Array.from({ length: 42 }, (_, i) => ({
      ...cleanAssets[0],
      symbol: `TOP${i}USDT`,
    }));
    const snapWithPriority = engine.evaluateAll({
      cleanAssets: [...filler, cleanAssets[0]],
      ringBuffers,
      config: DEFAULT_ENGINE_CONFIG,
      prioritySymbols: new Set(["SOLUSDT"]),
    });
    expect(snapWithPriority.items.some((i) => i.symbol === "SOLUSDT")).toBe(true);
  });
});
