import { describe, expect, it } from "vitest";
import { filterAndGroupBySector, type RawTicker24h } from "../market/junkFilter";
import { getCryptoSector, isEligibleUsdtPerpSymbol } from "../market/universe";

describe("Bước 2 — Phân ngành & Bộ lọc Siết Mã Rác Động", () => {
  it("Nhận diện hợp đồng USDT-M hợp lệ và ánh xạ đúng ngành", () => {
    expect(isEligibleUsdtPerpSymbol("BTCUSDT")).toBe(true);
    expect(isEligibleUsdtPerpSymbol("1000PEPEUSDT")).toBe(true);
    expect(isEligibleUsdtPerpSymbol("BTCUSDT_260626")).toBe(false);
    expect(isEligibleUsdtPerpSymbol("USDCUSDT")).toBe(false);

    expect(getCryptoSector("FETUSDT")).toBe("AI, DATA NETWORKS & DECENTRALIZED COMPUTE");
    expect(getCryptoSector("ONDOUSDT")).toBe("REAL WORLD ASSETS");
    expect(getCryptoSector("MOVEUSDT")).toBe("LAYER 2 & MODULAR SCALING NETWORKS");
    // Các mã trước đây rơi vào "Khác" phải gộp thống nhất về EMERGING / OTHER
    expect(getCryptoSector("UNKNOWNCOINUSDT")).toBe("EMERGING / OTHER");
  });

  it("Siết loại mã thanh khoản thấp, hợp đồng không hợp lệ và tổng hợp đúng dòng tiền ngành", () => {
    const now = Date.now();
    const tickers: RawTicker24h[] = [
      {
        symbol: "FETUSDT",
        lastPrice: 1.5,
        priceChangePercent: 6.0,
        highPrice: 1.58,
        lowPrice: 1.42,
        volume: 100_000_000,
        quoteVolume: 150_000_000,
        count: 250_000,
        updatedAt: now,
      },
      {
        symbol: "TAOUSDT",
        lastPrice: 400,
        priceChangePercent: 2.0,
        highPrice: 412,
        lowPrice: 390,
        volume: 200_000,
        quoteVolume: 50_000_000,
        count: 90_000,
        updatedAt: now,
      },
      {
        // Rác: Vol 24h dưới ngưỡng 15M
        symbol: "JUNKUSDT",
        lastPrice: 0.01,
        priceChangePercent: 15,
        highPrice: 0.012,
        lowPrice: 0.009,
        volume: 10_000_000,
        quoteVolume: 2_000_000,
        count: 5_000,
        updatedAt: now,
      },
      {
        // Không hợp lệ: Stablecoin
        symbol: "USDCUSDT",
        lastPrice: 1,
        priceChangePercent: 0,
        highPrice: 1.001,
        lowPrice: 0.999,
        volume: 500_000_000,
        quoteVolume: 500_000_000,
        count: 100_000,
        updatedAt: now,
      },
    ];

    const res = filterAndGroupBySector(tickers, {
      minQuoteVolume24hUsdt: 15_000_000,
    });

    expect(res.totalScanned).toBe(4);
    expect(res.passedCount).toBe(2);
    expect(res.rejectedCount).toBe(2);
    expect(res.rejectedReasons.ineligibleContract).toBe(1);
    expect(res.rejectedReasons.lowLiquidity).toBe(1);

    expect(res.cleanAssets[0].symbol).toBe("FETUSDT");
    expect(res.sectors).toHaveLength(1);
    expect(res.sectors[0].sector).toBe("AI, DATA NETWORKS & DECENTRALIZED COMPUTE");
    expect(res.sectors[0].totalQuoteVolume24h).toBe(200_000_000);
    // Weighted avg = (6*150M + 2*50M) / 200M = 5.00%
    expect(res.sectors[0].weightedChange24hPct).toBe(5);
  });
});
