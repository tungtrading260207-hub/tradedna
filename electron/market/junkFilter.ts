import { getCryptoSector, isEligibleUsdtPerpSymbol } from "./universe";

export interface RawTicker24h {
  symbol: string;
  lastPrice: number;
  priceChangePercent: number;
  highPrice: number;
  lowPrice: number;
  volume: number;
  quoteVolume: number;
  count: number;
  updatedAt: number;
}

export type OiFlowRegime = "GOM_LONG" | "GOM_SHORT" | "SHORT_COVER" | "LONG_LIQ" | "FLAT";

export interface CleanAssetItem {
  symbol: string;
  sector: string;
  lastPrice: number;
  priceChangePercent: number;
  rsVsBtc24h: number;
  quoteVolume24h: number;
  tradesCount24h: number;
  volatility24hPct: number;
  liquidityRankScore: number;
  fundingRatePct: number | null;
  openInterestUsd: number | null;
  takerBuyPct1h: number | null;
  rOi1h?: number | null;
  oiChange1hPct?: number | null;
  oiRegime?: OiFlowRegime | null;
  oiReady?: boolean;
}

export interface SectorSummary {
  sector: string;
  assetCount: number;
  totalQuoteVolume24h: number;
  weightedChange24hPct: number;
  leaderSymbol: string;
  leaderChange24hPct: number;
}

export interface JunkFilterResult {
  totalScanned: number;
  passedCount: number;
  rejectedCount: number;
  rejectedReasons: {
    ineligibleContract: number;
    lowLiquidity: number;
    invalidOrNoisyPrice: number;
  };
  cleanAssets: CleanAssetItem[];
  sectors: SectorSummary[];
  filteredAt: number;
}

export interface JunkFilterOptions {
  minQuoteVolume24hUsdt: number;
  minTradesCount24h?: number;
  maxVolatility24hPct?: number;
  tradableSymbolsSet?: Set<string>;
}

export function filterAndGroupBySector(
  tickers: RawTicker24h[],
  options: JunkFilterOptions
): JunkFilterResult {
  const minVol = Math.max(1_000_000, options.minQuoteVolume24hUsdt);
  const minTrades = options.minTradesCount24h ?? 2_500;
  const maxVolPct = options.maxVolatility24hPct ?? 85;

  const btcTicker = tickers.find((t) => t.symbol === "BTCUSDT");
  const btcChange24h = btcTicker && Number.isFinite(btcTicker.priceChangePercent) ? btcTicker.priceChangePercent : 0;

  let ineligibleContract = 0;
  let lowLiquidity = 0;
  let invalidOrNoisyPrice = 0;

  const cleanAssets: CleanAssetItem[] = [];

  for (const t of tickers) {
    if (!isEligibleUsdtPerpSymbol(t.symbol)) {
      ineligibleContract++;
      continue;
    }
    if (options.tradableSymbolsSet && !options.tradableSymbolsSet.has(t.symbol)) {
      ineligibleContract++;
      continue;
    }

    if (!Number.isFinite(t.lastPrice) || t.lastPrice <= 0 || t.highPrice <= 0 || t.lowPrice <= 0) {
      invalidOrNoisyPrice++;
      continue;
    }

    if (t.quoteVolume < minVol || t.count < minTrades) {
      lowLiquidity++;
      continue;
    }

    const volatility24hPct = ((t.highPrice - t.lowPrice) / t.lastPrice) * 100;
    if (!Number.isFinite(volatility24hPct) || volatility24hPct > maxVolPct) {
      invalidOrNoisyPrice++;
      continue;
    }

    const sector = getCryptoSector(t.symbol);
    const liquidityRankScore =
      Math.log10(Math.max(1, t.quoteVolume)) * 10 + Math.log10(Math.max(1, t.count)) * 2;

    cleanAssets.push({
      symbol: t.symbol,
      sector,
      lastPrice: t.lastPrice,
      priceChangePercent: t.priceChangePercent,
      rsVsBtc24h: Math.round((t.priceChangePercent - btcChange24h) * 100) / 100,
      quoteVolume24h: t.quoteVolume,
      tradesCount24h: t.count,
      volatility24hPct: Math.round(volatility24hPct * 100) / 100,
      liquidityRankScore: Math.round(liquidityRankScore * 100) / 100,
      fundingRatePct: null,
      openInterestUsd: null,
      takerBuyPct1h: null,
    });
  }

  cleanAssets.sort((a, b) => b.quoteVolume24h - a.quoteVolume24h);

  const sectorMap = new Map<
    string,
    {
      count: number;
      totalVol: number;
      weightedSum: number;
      leaderSymbol: string;
      leaderChange: number;
      bestScore: number;
    }
  >();

  for (const item of cleanAssets) {
    const entry = sectorMap.get(item.sector) ?? {
      count: 0,
      totalVol: 0,
      weightedSum: 0,
      leaderSymbol: item.symbol,
      leaderChange: item.priceChangePercent,
      bestScore: -Infinity,
    };

    entry.count++;
    entry.totalVol += item.quoteVolume24h;
    entry.weightedSum += item.priceChangePercent * item.quoteVolume24h;

    if (item.liquidityRankScore > entry.bestScore) {
      entry.bestScore = item.liquidityRankScore;
      entry.leaderSymbol = item.symbol;
      entry.leaderChange = item.priceChangePercent;
    }

    sectorMap.set(item.sector, entry);
  }

  const sectors: SectorSummary[] = Array.from(sectorMap.entries())
    .map(([sector, s]) => ({
      sector,
      assetCount: s.count,
      totalQuoteVolume24h: s.totalVol,
      weightedChange24hPct: s.totalVol > 0 ? Math.round((s.weightedSum / s.totalVol) * 100) / 100 : 0,
      leaderSymbol: s.leaderSymbol,
      leaderChange24hPct: Math.round(s.leaderChange * 100) / 100,
    }))
    .sort((a, b) => b.totalQuoteVolume24h - a.totalQuoteVolume24h);

  return {
    totalScanned: tickers.length,
    passedCount: cleanAssets.length,
    rejectedCount: tickers.length - cleanAssets.length,
    rejectedReasons: {
      ineligibleContract,
      lowLiquidity,
      invalidOrNoisyPrice,
    },
    cleanAssets,
    sectors,
    filteredAt: Date.now(),
  };
}
