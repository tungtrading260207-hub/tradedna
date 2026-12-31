import { describe, expect, it } from "vitest";
import { CandleRingBuffer } from "../core/ringBuffer";
import { selectSmartCandidates } from "../market/funnelScheduler";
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

  it("Phễu 4 nguồn (selectSmartCandidates) giữ đủ Sector Leader hạng #40 và mã RS tách đàn hạng #45", () => {
    const assets = Array.from({ length: 55 }, (_, i) => ({
      symbol: `COIN${i}USDT`,
      sector: i === 39 ? "AI, DATA NETWORKS & DECENTRALIZED COMPUTE" : "EMERGING / OTHER",
      lastPrice: 10,
      priceChangePercent: i === 39 ? 12 : i === 44 ? 9.5 : 0.2,
      rsVsBtc24h: i === 39 ? 11 : i === 44 ? 8.5 : 0.1,
      quoteVolume24h: 500_000_000 - i * 5_000_000,
      tradesCount24h: 100_000,
      volatility24hPct: i === 44 ? 10 : 1.2,
      liquidityRankScore: 100 - i,
      fundingRatePct: 0.01,
      openInterestUsd: 50_000_000,
      takerBuyPct1h: 55,
    }));

    const picked = selectSmartCandidates({
      cleanAssets: assets,
      sectors: [
        {
          sector: "AI, DATA NETWORKS & DECENTRALIZED COMPUTE",
          assetCount: 5,
          totalQuoteVolume24h: 300_000_000,
          weightedChange24hPct: 7.5,
          leaderSymbol: "COIN39USDT",
          leaderChange24hPct: 12,
        },
      ],
      openOrderSymbols: ["COIN54USDT"],
      maxTotal: 50,
    });

    const syms = picked.map((a) => a.symbol);
    expect(syms).toContain("COIN54USDT"); // Nguồn 1: Open Order
    expect(syms).toContain("COIN0USDT");  // Nguồn 2: Top Volume
    expect(syms).toContain("COIN39USDT"); // Nguồn 3: Sector Leader ngoài Top 25
    expect(syms).toContain("COIN44USDT"); // Nguồn 4: RS Breakout ngoài Top 25 và không phải Leader
    expect(picked.length).toBeLessThanOrEqual(50);
  });

  it("selectSmartCandidates hỗ trợ Nguồn 5 (Funding Extreme & Trades Intensity) và mở rộng phễu tối đa 60 mã", () => {
    const assets = Array.from({ length: 70 }, (_, idx) => ({
      symbol: `TOK${idx}USDT`,
      sector: `SECTOR_${idx % 5}`,
      lastPrice: 1,
      priceChangePercent: 0.5,
      rsVsBtc24h: 0.2,
      quoteVolume24h: (70 - idx) * 1_000_000,
      tradesCount24h: idx === 69 ? 950_000 : 1_000 + idx,
      volatility24hPct: 1.5,
      liquidityRankScore: 100 - idx,
      fundingRatePct: idx === 68 ? -0.15 : 0.005,
      openInterestUsd: 10_000_000,
      takerBuyPct1h: 50,
    }));

    const picked = selectSmartCandidates({
      cleanAssets: assets,
      sectors: [],
      openOrderSymbols: [],
      maxTotal: 60,
    });

    const syms = picked.map((a) => a.symbol);
    expect(syms).toContain("TOK0USDT");  // Nguồn 2: Top Volume
    expect(syms).toContain("TOK68USDT"); // Nguồn 5: Funding Extreme
    expect(syms).toContain("TOK69USDT"); // Nguồn 5: Trades Intensity
    expect(picked.length).toBeLessThanOrEqual(60);
  });

  it("Phễu V13 (có ringBuffers) loại bỏ mã đi ngang (không nhồi rác) và mở trần tối đa 120 mã", () => {
    const ringBuffers = new Map<string, CandleRingBuffer>();
    const assets = Array.from({ length: 40 }, (_, idx) => {
      const sym = `V13_${idx}USDT`;
      const rb1h = new CandleRingBuffer(120);
      const isActive = idx < 15; // Chỉ 15 mã có sóng khỏe (ATR >= 1.8%), 25 mã còn lại đi ngang (ATR ~0.3%)
      for (let k = 0; k < 65; k++) {
        const base = 100 + (isActive ? k * 0.6 : (k % 2) * 0.1);
        const spread = isActive ? 2.2 : 0.3;
        rb1h.push({
          openTime: k * 3600_000,
          closeTime: (k + 1) * 3600_000 - 1,
          open: base,
          high: base + spread,
          low: base - spread * 0.5,
          close: base + (isActive ? 0.5 : 0.05),
          volume: isActive && k === 64 ? 5000 : 1000,
          quoteVolume: 100_000,
          tradesCount: 200,
        });
      }
      ringBuffers.set(`${sym}:1h`, rb1h);
      return {
        symbol: sym,
        sector: `SEC_${idx % 4}`,
        lastPrice: 120,
        priceChangePercent: isActive ? 5 : 0.2,
        rsVsBtc24h: isActive ? 4 : 0.1,
        quoteVolume24h: isActive ? 20_000_000 : 30_000_000, // Mã đi ngang thậm chí Vol to hơn!
        tradesCount24h: 10_000,
        volatility24hPct: isActive ? 6 : 0.5,
        liquidityRankScore: 100 - idx,
        fundingRatePct: 0.01,
        openInterestUsd: 10_000_000,
        takerBuyPct1h: 55,
      };
    });

    const picked = selectSmartCandidates({
      cleanAssets: assets,
      sectors: [],
      openOrderSymbols: ["V13_39USDT"],
      maxTotal: 120,
      ringBuffers,
    });

    const syms = picked.map((a) => a.symbol);
    expect(syms).toContain("V13_39USDT"); // Luôn giữ mã đang mở lệnh
    expect(syms).toContain("V13_0USDT");  // Giữ mã sóng khỏe
    expect(syms).not.toContain("V13_20USDT"); // Loại thẳng mã đi ngang dù Vol to hơn, KHÔNG nhồi rác!
    expect(picked.length).toBe(16); // 15 mã khỏe + 1 open order
  });
});
