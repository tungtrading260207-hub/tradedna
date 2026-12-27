import fs from "node:fs";
import path from "node:path";
import pLimit from "p-limit";
import { CircuitBreaker } from "../electron/core/circuitBreaker";
import type { RingBufferCandle } from "../electron/core/ringBuffer";
import { BinanceFapiClient } from "../electron/market/binanceFapi";
import { filterAndGroupBySector } from "../electron/market/junkFilter";
import { DEFAULT_ENGINE_CONFIG } from "../electron/storage/sqlite";

async function fetchDeepKlines(
  symbol: string,
  interval: "1d" | "1h" | "15m" | "5m",
  totalBars: number
): Promise<RingBufferCandle[]> {
  const all: RingBufferCandle[] = [];
  let endTime: number | undefined = undefined;
  while (all.length < totalBars) {
    const need = Math.min(1500, totalBars - all.length);
    const qs = endTime ? `&endTime=${endTime}` : "";
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${need}${qs}`;
    let ok = false;
    for (let retry = 0; retry < 3; retry++) {
      try {
        const res = await fetch(url, { signal: AbortSignal.timeout(15_000) });
        if (res.status === 429 || res.status === 418) {
          await new Promise((r) => setTimeout(r, 2000 * (retry + 1)));
          continue;
        }
        if (!res.ok) break;
        const raw = (await res.json()) as Array<Array<string | number>>;
        if (!Array.isArray(raw) || raw.length === 0) break;
        const chunk: RingBufferCandle[] = raw.map((d) => ({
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
        all.unshift(...chunk);
        endTime = chunk[0].openTime - 1;
        ok = chunk.length === need;
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (!ok) break;
    await new Promise((r) => setTimeout(r, 80));
  }
  const map = new Map<number, RingBufferCandle>();
  for (const b of all) map.set(b.openTime, b);
  return Array.from(map.values()).sort((a, b) => a.openTime - b.openTime);
}

async function main() {
  const breaker = new CircuitBreaker({ name: "RESEARCH_FETCH" });
  const client = new BinanceFapiClient(breaker);
  const limit = pLimit(4);

  console.log("1. Lay Top 40 ma thanh khoan cao nhat (bo loc sach giong app thuc te)...");
  const [tradableSet, tickers, vndRate] = await Promise.all([
    client.fetchTradablePerpSymbols(),
    client.fetch24hrTickers(),
    client.fetchUsdtVndRate(),
  ]);

  const filtered = filterAndGroupBySector(tickers, {
    minQuoteVolume24hUsdt: DEFAULT_ENGINE_CONFIG.minQuoteVolume24hUsdt,
    tradableSymbolsSet: tradableSet,
  });

  const top40 = filtered.cleanAssets.slice(0, 40);
  console.log(`-> Da chon ${top40.length} ma thanh khoan cao nhat.`);

  const cacheDir = path.join(process.cwd(), "scripts", ".research-cache");
  fs.mkdirSync(cacheDir, { recursive: true });

  let done = 0;
  await Promise.all(
    top40.map((asset) =>
      limit(async () => {
        const outPath = path.join(cacheDir, `${asset.symbol}.json`);
        if (fs.existsSync(outPath)) {
          const stat = fs.statSync(outPath);
          if (Date.now() - stat.mtimeMs < 6 * 3600_000 && stat.size > 100_000) {
            done++;
            return;
          }
        }
        // Tải 1D (500), 1H (2600 ~ 108 ngay), 15M (9000 ~ 93 ngay), 5M (9000 ~ 31 ngay)
        const [d1, h1, m15, m5] = await Promise.all([
          fetchDeepKlines(asset.symbol, "1d", 500),
          fetchDeepKlines(asset.symbol, "1h", 2600),
          fetchDeepKlines(asset.symbol, "15m", 9000),
          fetchDeepKlines(asset.symbol, "5m", 9000),
        ]);
        fs.writeFileSync(
          outPath,
          JSON.stringify({
            symbol: asset.symbol,
            sector: asset.sector,
            asset,
            d1,
            h1,
            m15,
            m5,
          })
        );
        done++;
        if (done % 5 === 0 || done === top40.length) {
          console.log(`   ... Da tai & cache ${done}/${top40.length} ma (${asset.symbol})`);
        }
      })
    )
  );

  fs.writeFileSync(
    path.join(cacheDir, "_meta.json"),
    JSON.stringify({
      fetchedAt: Date.now(),
      vndRate: vndRate ?? 25_500,
      symbols: top40.map((a) => ({ symbol: a.symbol, sector: a.sector })),
    }, null, 2)
  );
  console.log("HOAN TAT TAI KHO DU LIEU 40 MA x 90 NGAY!");
}

main().catch((err) => {
  console.error("FETCH ERROR:", err);
  process.exit(1);
});
