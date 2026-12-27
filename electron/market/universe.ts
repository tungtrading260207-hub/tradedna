import { CRYPTO_SECTORS } from "../../src/core/cryptoSectors";

/**
 * Tập hợp các stablecoin ghép cặp hoặc tài sản không phù hợp để trade xu hướng.
 */
export const EXCLUDED_STABLE_BASES = new Set([
  "USDC",
  "FDUSD",
  "TUSD",
  "BUSD",
  "USDP",
  "DAI",
  "USDE",
  "EUR",
  "GBP",
  "AUD",
]);

// Bổ sung phân ngành cho các mã thanh khoản lớn mới niêm yết hoặc chưa có trong bản đồ cũ
const EXTRA_SECTORS: Record<string, string> = {
  MOVE: "LAYER 2 & MODULAR SCALING NETWORKS",
  INIT: "LAYER 2 & MODULAR SCALING NETWORKS",
  SKYAI: "AI, DATA NETWORKS & DECENTRALIZED COMPUTE",
  AI16Z: "AI, DATA NETWORKS & DECENTRALIZED COMPUTE",
  VIRTUAL: "AI, DATA NETWORKS & DECENTRALIZED COMPUTE",
  ZEC: "VETERANS & MAJOR COINS",
  XMR: "VETERANS & MAJOR COINS",
  DASH: "VETERANS & MAJOR COINS",
  HOME: "DeFi, DEXs, AGGREGATORS & LIQUID RESTAKING",
  HYPE: "DeFi, DEXs, AGGREGATORS & LIQUID RESTAKING",
};

export function extractBaseAsset(symbol: string): string {
  const upper = symbol.toUpperCase().trim();
  let base = upper.endsWith("USDT") ? upper.slice(0, -4) : upper;
  if (base.startsWith("1000") && base.length > 4) {
    base = base.slice(4);
  }
  return base;
}

export function getCryptoSector(symbol: string): string {
  const base = extractBaseAsset(symbol);
  const raw = EXTRA_SECTORS[base] ?? CRYPTO_SECTORS[base];
  if (!raw) return "EMERGING / OTHER";

  const normalized = raw.trim();
  const upper = normalized.toUpperCase();
  if (upper === "KHÁC" || upper === "KHAC" || upper === "OTHER" || upper === "OTHERS") {
    return "EMERGING / OTHER";
  }
  return normalized;
}

export function isEligibleUsdtPerpSymbol(symbol: string): boolean {
  const upper = symbol.toUpperCase().trim();
  if (!upper.endsWith("USDT")) return false;
  if (upper.includes("_")) return false;
  const base = extractBaseAsset(upper);
  if (!base || EXCLUDED_STABLE_BASES.has(base)) return false;
  return true;
}
