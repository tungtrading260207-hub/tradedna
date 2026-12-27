import pLimit from "p-limit";
import { computeQuickPOC } from "../src/core/chronoFractalEngine";
import {
  computeCVDHistorical,
  detectTrueCvdDivergences,
} from "../src/core/superIndicatorMath";
import { calculateTachyonAnalytics } from "../src/core/tachyon";
import { CircuitBreaker } from "../electron/core/circuitBreaker";
import { CandleRingBuffer, type RingBufferCandle } from "../electron/core/ringBuffer";
import {
  MultiTimeframeForecastEngine,
  type ForecastRankingItem,
} from "../electron/forecast/multiTimeframeEngine";
import { BinanceFapiClient } from "../electron/market/binanceFapi";
import { filterAndGroupBySector, type CleanAssetItem } from "../electron/market/junkFilter";
import { DEFAULT_ENGINE_CONFIG } from "../electron/storage/sqlite";

interface OiPoint {
  timestamp: number;
  sumOpenInterestValue: number;
}

interface SimPosition {
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tp1Price: number;
  tpPrice: number;
  breakevenMoved: boolean;
  qty: number;
  leverage: number;
  entryTime: number;
  flipCount: number;
  profitExhaustCount: number;
}

interface ClosedSimTrade {
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  exitPrice: number;
  netPnl: number;
  reason: string;
  entryTime: number;
  exitTime: number;
}

interface SmartFlowSignals {
  whaleAction: "WHALE_ACCUMULATION" | "WHALE_DISTRIBUTION" | "WHALE_NEUTRAL";
  absorptionType: "BULL_TRAP" | "BEAR_TRAP" | null;
  cvdDivType: "BULLISH" | "BEARISH" | null;
  pocPrice: number;
  oiChange6hPct: number | null;
  priceChange6hPct: number;
  cvdSlopePositive: boolean;
}

async function fetchDeepKlines(
  symbol: string,
  interval: "1d" | "1h" | "5m",
  totalBars: number
): Promise<RingBufferCandle[]> {
  const all: RingBufferCandle[] = [];
  let endTime: number | undefined = undefined;
  const maxChunk = 1500;

  while (all.length < totalBars) {
    const need = Math.min(maxChunk, totalBars - all.length);
    const qs = endTime ? `&endTime=${endTime}` : "";
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${need}${qs}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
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
    if (chunk.length < need) break;
    await new Promise((r) => setTimeout(r, 100));
  }

  const map = new Map<number, RingBufferCandle>();
  for (const b of all) map.set(b.openTime, b);
  return Array.from(map.values()).sort((a, b) => a.openTime - b.openTime);
}

async function fetchOiHistory1h(symbol: string, totalPoints = 720): Promise<OiPoint[]> {
  const all: OiPoint[] = [];
  let endTime: number | undefined = undefined;
  while (all.length < totalPoints) {
    const need = Math.min(500, totalPoints - all.length);
    const qs = endTime ? `&endTime=${endTime}` : "";
    const url = `https://fapi.binance.com/futures/data/openInterestHist?symbol=${symbol}&period=1h&limit=${need}${qs}`;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
      if (!res.ok) break;
      const raw = (await res.json()) as Array<{ timestamp: number; sumOpenInterestValue: string }>;
      if (!Array.isArray(raw) || raw.length === 0) break;
      const chunk = raw.map((r) => ({
        timestamp: Number(r.timestamp),
        sumOpenInterestValue: Number(r.sumOpenInterestValue),
      }));
      all.unshift(...chunk);
      endTime = chunk[0].timestamp - 1;
      if (chunk.length < need) break;
      await new Promise((r) => setTimeout(r, 120));
    } catch {
      break;
    }
  }
  const map = new Map<number, OiPoint>();
  for (const p of all) map.set(p.timestamp, p);
  return Array.from(map.values()).sort((a, b) => a.timestamp - b.timestamp);
}

function computeSmartFlowSignals(
  slice1h: RingBufferCandle[],
  oiSlice1h: OiPoint[]
): SmartFlowSignals {
  const klines = slice1h.map((b) => ({
    openTime: b.openTime,
    open: b.open,
    high: b.high,
    low: b.low,
    close: b.close,
    volume: b.volume,
    closeTime: b.closeTime,
    quoteVolume: b.quoteVolume,
    tradesCount: b.tradesCount,
    takerBuyVolume: b.takerBuyVolume,
    takerBuyQuoteVolume: b.takerBuyQuoteVolume,
  }));

  const tachyon = calculateTachyonAnalytics(klines, "1h");
  const cvdArr = computeCVDHistorical(klines);
  const cvdDivs = detectTrueCvdDivergences(klines, cvdArr);
  let recentDiv: "BULLISH" | "BEARISH" | null = null;
  for (let i = cvdDivs.length - 1; i >= Math.max(0, cvdDivs.length - 6); i--) {
    if (cvdDivs[i]) {
      recentDiv = cvdDivs[i]!.type;
      break;
    }
  }

  const poc = computeQuickPOC(klines.slice(-60), 24);
  const len = klines.length;
  const priceNow = klines[len - 1]?.close ?? 0;
  const price6h = klines[Math.max(0, len - 7)]?.close ?? priceNow;
  const priceChange6hPct = price6h > 0 ? ((priceNow - price6h) / price6h) * 100 : 0;
  const cvdSlopePositive = cvdArr.length >= 6 ? cvdArr[cvdArr.length - 1] > cvdArr[cvdArr.length - 6] : false;

  let oiChange6hPct: number | null = null;
  if (oiSlice1h.length >= 7) {
    const oiNow = oiSlice1h[oiSlice1h.length - 1].sumOpenInterestValue;
    const oi6h = oiSlice1h[oiSlice1h.length - 7].sumOpenInterestValue;
    if (oi6h > 0) {
      oiChange6hPct = ((oiNow - oi6h) / oi6h) * 100;
    }
  }

  return {
    whaleAction: tachyon?.whaleStatus?.action ?? "WHALE_NEUTRAL",
    absorptionType: tachyon?.absorptionStatus?.type ?? null,
    cvdDivType: recentDiv,
    pocPrice: poc.poc,
    oiChange6hPct,
    priceChange6hPct,
    cvdSlopePositive,
  };
}

interface StepSnapshot {
  t: number;
  nextT: number;
  dayKey: string;
  items: ForecastRankingItem[];
  smartFlowMap: Map<string, SmartFlowSignals>;
}

function simulateVariant(params: {
  variant: "V1_BASELINE" | "V2_PRO_SMART_FLOW";
  steps: StepSnapshot[];
  data5m: Map<string, RingBufferCandle[]>;
  data1h: Map<string, RingBufferCandle[]>;
  endTimeMs: number;
}) {
  const isV2 = params.variant === "V2_PRO_SMART_FLOW";
  let equity = 10_000;
  let peakEquity = 10_000;
  let maxDrawdownPct = 0;
  const openPositions: SimPosition[] = [];
  const closedTrades: ClosedSimTrade[] = [];
  const dailyPnlMap = new Map<string, number>();
  let killSwitchHours = 0;
  let blockedBySmartFlow = 0;

  for (const step of params.steps) {
    const { t, nextT, dayKey, items, smartFlowMap } = step;
    const fcMap = new Map(items.map((i) => [i.symbol, i]));

    // A. Quản trị vị thế đang mở tại thời điểm t
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx];
      const fc = fcMap.get(pos.symbol);
      if (!fc) continue;

      const curPrice = fc.lastPrice;
      const unrealizedGross =
        pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
      const isInProfit = unrealizedGross > 0 || pos.breakevenMoved;

      const remainingRoomPct =
        fc.projectedTarget1H > 0 && curPrice > 0
          ? ((pos.side === "LONG" ? fc.projectedTarget1H - curPrice : curPrice - fc.projectedTarget1H) / curPrice) *
            100
          : 99;
      const is5mNotSupporting = fc.tf5m !== null && fc.tf5m.bias !== pos.side;
      const is1hFlatOrExhausted = fc.direction === "NEUTRAL" || (remainingRoomPct < 0.5 && is5mNotSupporting);
      const isOpposite1hMod = fc.direction !== "NEUTRAL" && fc.direction !== pos.side && fc.tf1h.probability >= 55;
      const isOpposite1hStrong = fc.direction !== "NEUTRAL" && fc.direction !== pos.side && fc.tf1h.probability >= 60;
      const isOpposite5m = fc.tf5m !== null && fc.tf5m.bias !== "NEUTRAL" && fc.tf5m.bias !== pos.side;

      const sf = smartFlowMap.get(pos.symbol);
      const whaleBearishAgainstLong =
        pos.side === "LONG" &&
        sf &&
        (sf.absorptionType === "BULL_TRAP" ||
          sf.whaleAction === "WHALE_DISTRIBUTION" ||
          sf.cvdDivType === "BEARISH");
      const whaleBullishAgainstShort =
        pos.side === "SHORT" &&
        sf &&
        (sf.absorptionType === "BEAR_TRAP" ||
          sf.whaleAction === "WHALE_ACCUMULATION" ||
          sf.cvdDivType === "BULLISH");
      const isOiSqueezeExhausted =
        pos.side === "LONG" &&
        sf &&
        sf.oiChange6hPct !== null &&
        sf.priceChange6hPct > 1.5 &&
        sf.oiChange6hPct < -2.0;

      if (isV2) {
        // V2: Đóng lệnh NGAY theo dự phóng (không chờ 2 chu kỳ)
        const shouldTakeProfitNow =
          isInProfit &&
          (is1hFlatOrExhausted ||
            (isOpposite1hMod && isOpposite5m) ||
            whaleBearishAgainstLong ||
            whaleBullishAgainstShort ||
            isOiSqueezeExhausted);
        const shouldCutLossNow =
          !isInProfit &&
          ((isOpposite1hStrong && isOpposite5m) ||
            ((whaleBearishAgainstLong || whaleBullishAgainstShort) && is5mNotSupporting));

        if (shouldTakeProfitNow || shouldCutLossNow) {
          const rawPnl =
            pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
          const fee = (pos.entryPrice + curPrice) * pos.qty * 0.0005;
          const netPnl = rawPnl - fee;
          equity += netPnl;
          dailyPnlMap.set(dayKey, (dailyPnlMap.get(dayKey) ?? 0) + netPnl);
          closedTrades.push({
            symbol: pos.symbol,
            side: pos.side,
            entryPrice: pos.entryPrice,
            exitPrice: curPrice,
            netPnl,
            reason: shouldTakeProfitNow ? "V2_FORECAST_PROFIT_EXIT" : "V2_SMART_EARLY_STOP",
            entryTime: pos.entryTime,
            exitTime: t,
          });
          openPositions.splice(idx, 1);
          continue;
        }
      } else {
        // V1 Baseline: Chờ 2 chu kỳ liên tiếp
        if (isInProfit && (is1hFlatOrExhausted || (isOpposite1hMod && isOpposite5m))) {
          pos.profitExhaustCount++;
          if (pos.profitExhaustCount >= 2) {
            const rawPnl =
              pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
            const fee = (pos.entryPrice + curPrice) * pos.qty * 0.0005;
            const netPnl = rawPnl - fee;
            equity += netPnl;
            dailyPnlMap.set(dayKey, (dailyPnlMap.get(dayKey) ?? 0) + netPnl);
            closedTrades.push({
              symbol: pos.symbol,
              side: pos.side,
              entryPrice: pos.entryPrice,
              exitPrice: curPrice,
              netPnl,
              reason: isOpposite1hMod ? "FORECAST_PROFIT_PROTECT_EXIT" : "FORECAST_FLAT_PROFIT_EXIT",
              entryTime: pos.entryTime,
              exitTime: t,
            });
            openPositions.splice(idx, 1);
            continue;
          }
        } else {
          pos.profitExhaustCount = 0;
        }

        if (!isInProfit && isOpposite1hStrong && isOpposite5m) {
          pos.flipCount++;
          if (pos.flipCount >= 2) {
            const rawPnl =
              pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
            const fee = (pos.entryPrice + curPrice) * pos.qty * 0.0005;
            const netPnl = rawPnl - fee;
            equity += netPnl;
            dailyPnlMap.set(dayKey, (dailyPnlMap.get(dayKey) ?? 0) + netPnl);
            closedTrades.push({
              symbol: pos.symbol,
              side: pos.side,
              entryPrice: pos.entryPrice,
              exitPrice: curPrice,
              netPnl,
              reason: "FORECAST_FLIP_EXIT",
              entryTime: pos.entryTime,
              exitTime: t,
            });
            openPositions.splice(idx, 1);
          }
        } else {
          pos.flipCount = 0;
        }
      }
    }

    // B. Mở lệnh mới
    const dayPnl = dailyPnlMap.get(dayKey) ?? 0;
    const isKillSwitch = dayPnl <= -(equity * 0.06);
    if (isKillSwitch) killSwitchHours++;

    if (!isKillSwitch) {
      for (const item of items) {
        if (openPositions.length >= 5) break;
        if (openPositions.some((p) => p.symbol === item.symbol)) continue;
        if (item.triggerState !== "GOLDEN_TRIGGER") continue;
        if (item.tier !== "S-TIER" && item.tier !== "A-TIER") continue;
        if (item.direction === "NEUTRAL") continue;

        const slDist = Math.abs(item.lastPrice - item.stopLoss);
        if (slDist <= 0) continue;

        if (isV2) {
          const sf = smartFlowMap.get(item.symbol);
          if (sf) {
            // 1. Chặn nếu có dấu chân cá mập / phân kỳ CVD / bẫy hấp thụ ngược chiều
            if (
              item.direction === "LONG" &&
              (sf.absorptionType === "BULL_TRAP" ||
                sf.whaleAction === "WHALE_DISTRIBUTION" ||
                sf.cvdDivType === "BEARISH")
            ) {
              blockedBySmartFlow++;
              continue;
            }
            if (
              item.direction === "SHORT" &&
              (sf.absorptionType === "BEAR_TRAP" ||
                sf.whaleAction === "WHALE_ACCUMULATION" ||
                sf.cvdDivType === "BULLISH")
            ) {
              blockedBySmartFlow++;
              continue;
            }
            // 2. Lá chắn POC: Không đâm đầu vào vùng POC cản dày đặc ngay sát điểm vào
            if (sf.pocPrice > 0) {
              if (
                item.direction === "LONG" &&
                item.lastPrice < sf.pocPrice &&
                sf.pocPrice - item.lastPrice < slDist * 0.4
              ) {
                blockedBySmartFlow++;
                continue;
              }
              if (
                item.direction === "SHORT" &&
                item.lastPrice > sf.pocPrice &&
                item.lastPrice - sf.pocPrice < slDist * 0.4
              ) {
                blockedBySmartFlow++;
                continue;
              }
            }
            // 3. Chặn Short Squeeze cạn lực khi OI tụt mạnh mà giá đã kéo cao
            if (
              item.direction === "LONG" &&
              sf.oiChange6hPct !== null &&
              sf.priceChange6hPct > 2.0 &&
              sf.oiChange6hPct < -2.0
            ) {
              blockedBySmartFlow++;
              continue;
            }
          }
        }

        const riskUsd = equity * 0.02;
        let qty = riskUsd / slDist;
        const maxNotional = equity * 0.9 * item.optimalLeverage;
        if (qty * item.lastPrice > maxNotional) qty = maxNotional / item.lastPrice;
        if (qty <= 0) continue;

        openPositions.push({
          symbol: item.symbol,
          side: item.direction,
          entryPrice: item.lastPrice,
          slPrice: item.stopLoss,
          tp1Price: item.takeProfit1,
          tpPrice: item.takeProfit3,
          breakevenMoved: false,
          qty,
          leverage: item.optimalLeverage,
          entryTime: t,
          flipCount: 0,
          profitExhaustCount: 0,
        });
      }
    }

    // C. Quét nến 5M trong (t, nextT]
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx];
      const bars5m = (params.data5m.get(pos.symbol) ?? []).filter((b) => b.openTime > t && b.closeTime <= nextT);
      for (const b of bars5m) {
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;

        if (hitSl || hitTp) {
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const reason = hitSl ? (pos.breakevenMoved ? "BREAKEVEN_STOP" : "STOP_LOSS") : "TAKE_PROFIT";
          const rawPnl =
            pos.side === "LONG" ? (exitPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - exitPrice) * pos.qty;
          const exitFeeRate = hitSl ? 0.0005 : 0.0002;
          const totalFee = pos.entryPrice * pos.qty * 0.0005 + exitPrice * pos.qty * exitFeeRate;
          const netPnl = rawPnl - totalFee;
          equity += netPnl;
          dailyPnlMap.set(dayKey, (dailyPnlMap.get(dayKey) ?? 0) + netPnl);
          closedTrades.push({
            symbol: pos.symbol,
            side: pos.side,
            entryPrice: pos.entryPrice,
            exitPrice,
            netPnl,
            reason,
            entryTime: pos.entryTime,
            exitTime: b.closeTime,
          });
          openPositions.splice(idx, 1);
          break;
        }

        // Chỉ V1 Baseline mới dời SL về hòa vốn khi chạm TP1; V2 bỏ hoàn toàn tính năng dời SL!
        if (!isV2 && !pos.breakevenMoved && pos.tp1Price > 0) {
          const hitTp1 = pos.side === "LONG" ? b.high >= pos.tp1Price : b.low <= pos.tp1Price;
          if (hitTp1) {
            pos.slPrice = pos.side === "LONG" ? pos.entryPrice * 1.0012 : pos.entryPrice * 0.9988;
            pos.breakevenMoved = true;
          }
        }
      }
    }

    if (equity > peakEquity) peakEquity = equity;
    const dd = ((peakEquity - equity) / peakEquity) * 100;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  for (const pos of openPositions) {
    const bars1h = params.data1h.get(pos.symbol) ?? [];
    const lastPrice = bars1h[bars1h.length - 1]?.close ?? pos.entryPrice;
    const rawPnl =
      pos.side === "LONG" ? (lastPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - lastPrice) * pos.qty;
    const fee = (pos.entryPrice + lastPrice) * pos.qty * 0.0005;
    const netPnl = rawPnl - fee;
    equity += netPnl;
    closedTrades.push({
      symbol: pos.symbol,
      side: pos.side,
      entryPrice: pos.entryPrice,
      exitPrice: lastPrice,
      netPnl,
      reason: "END_OF_PERIOD_MARK",
      entryTime: pos.entryTime,
      exitTime: params.endTimeMs,
    });
  }

  const wins = closedTrades.filter((t) => t.netPnl > 0);
  const losses = closedTrades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
  const reasonCounts: Record<string, number> = {};
  for (const tr of closedTrades) {
    reasonCounts[tr.reason] = (reasonCounts[tr.reason] ?? 0) + 1;
  }

  return {
    variant: params.variant,
    finalEquity: equity,
    netPnl: equity - 10_000,
    returnPct: ((equity - 10_000) / 10_000) * 100,
    totalTrades: closedTrades.length,
    wins: wins.length,
    losses: losses.length,
    winrate: closedTrades.length > 0 ? (wins.length / closedTrades.length) * 100 : 0,
    profitFactor,
    maxDrawdownPct,
    killSwitchHours,
    blockedBySmartFlow,
    reasonCounts,
  };
}

async function main() {
  const breaker = new CircuitBreaker({ name: "AB_TEST_FAPI" });
  const client = new BinanceFapiClient(breaker);
  const limit = pLimit(3);

  console.log("1. Dang lay Top 10 ma thanh khoan cao nhat Binance Futures...");
  const [tradableSet, tickers, vndRate] = await Promise.all([
    client.fetchTradablePerpSymbols(),
    client.fetch24hrTickers(),
    client.fetchUsdtVndRate(),
  ]);

  const filtered = filterAndGroupBySector(tickers, {
    minQuoteVolume24hUsdt: DEFAULT_ENGINE_CONFIG.minQuoteVolume24hUsdt,
    tradableSymbolsSet: tradableSet,
  });

  const testAssets = filtered.cleanAssets.slice(0, 10);
  console.log("-> Top 10 ma:", testAssets.map((a) => a.symbol).join(", "));

  const data1d = new Map<string, RingBufferCandle[]>();
  const data1h = new Map<string, RingBufferCandle[]>();
  const data5m = new Map<string, RingBufferCandle[]>();
  const dataOi = new Map<string, OiPoint[]>();

  console.log("2. Dang tai du lieu lich su that (1D, 1H, 5M va OpenInterestHist 1H)...");
  await Promise.all(
    testAssets.map((asset) =>
      limit(async () => {
        const [b1d, b1h, b5m, oi1h] = await Promise.all([
          fetchDeepKlines(asset.symbol, "1d", 500),
          fetchDeepKlines(asset.symbol, "1h", 1500),
          fetchDeepKlines(asset.symbol, "5m", 9500),
          fetchOiHistory1h(asset.symbol, 750),
        ]);
        data1d.set(asset.symbol, b1d);
        data1h.set(asset.symbol, b1h);
        data5m.set(asset.symbol, b5m);
        dataOi.set(asset.symbol, oi1h);
      })
    )
  );

  const ref1h = data1h.get(testAssets[0].symbol) ?? [];
  const endIdx = ref1h.length - 1;
  const startIdx = Math.max(200, endIdx - 720);
  const startTimeMs = ref1h[startIdx].closeTime;
  const endTimeMs = ref1h[endIdx].closeTime;
  console.log(
    `3. Khoi tao Walk-Forward Snapshots (Zero Look-Ahead): ${new Date(startTimeMs).toISOString()} -> ${new Date(endTimeMs).toISOString()}`
  );

  const forecastEngine = new MultiTimeframeForecastEngine();
  const cfg = {
    ...DEFAULT_ENGINE_CONFIG,
    riskPct: 2,
    maxOpenPositions: 5,
    dailyMaxDrawdownPct: 6,
    autoTradeEnabled: true,
  };

  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const ptr5m = new Map<string, number>();
  const ptrOi = new Map<string, number>();
  const steps: StepSnapshot[] = [];

  for (let step = startIdx; step < endIdx; step += 1) {
    const t = ref1h[step].closeTime;
    const nextT = ref1h[Math.min(endIdx, step + 1)].closeTime;
    const dayKey = new Date(t).toISOString().slice(0, 10);

    if ((step - startIdx) % 144 === 0) {
      const pct = Math.round(((step - startIdx) / (endIdx - startIdx)) * 100);
      console.log(`   ... Dang tinh du phong & dong tien lich su: ${pct}%`);
    }

    const rbMap = new Map<string, CandleRingBuffer>();
    const stepAssets: CleanAssetItem[] = [];
    const smartFlowMap = new Map<string, SmartFlowSignals>();

    for (const baseAsset of testAssets) {
      const sym = baseAsset.symbol;
      const arr1d = data1d.get(sym) ?? [];
      const arr1h = data1h.get(sym) ?? [];
      const arr5m = data5m.get(sym) ?? [];
      const arrOi = dataOi.get(sym) ?? [];

      let i1d = ptr1d.get(sym) ?? 0;
      while (i1d < arr1d.length && arr1d[i1d].closeTime <= t) i1d++;
      ptr1d.set(sym, i1d);

      let i1h = ptr1h.get(sym) ?? 0;
      while (i1h < arr1h.length && arr1h[i1h].closeTime <= t) i1h++;
      ptr1h.set(sym, i1h);

      let i5m = ptr5m.get(sym) ?? 0;
      while (i5m < arr5m.length && arr5m[i5m].closeTime <= t) i5m++;
      ptr5m.set(sym, i5m);

      let iOi = ptrOi.get(sym) ?? 0;
      while (iOi < arrOi.length && arrOi[iOi].timestamp <= t) iOi++;
      ptrOi.set(sym, iOi);

      const slice1d = arr1d.slice(Math.max(0, i1d - 500), i1d);
      const slice1h = arr1h.slice(Math.max(0, i1h - 500), i1h);
      const slice5m = arr5m.slice(Math.max(0, i5m - 500), i5m);
      const sliceOi = arrOi.slice(Math.max(0, iOi - 30), iOi);

      if (slice1d.length < 120 || slice1h.length < 120 || slice5m.length < 120) continue;

      const rb1d = new CandleRingBuffer(600);
      rb1d.pushBatch(slice1d);
      const rb1h = new CandleRingBuffer(600);
      rb1h.pushBatch(slice1h);
      const rb5m = new CandleRingBuffer(600);
      rb5m.pushBatch(slice5m);

      rbMap.set(`${sym}:1d`, rb1d);
      rbMap.set(`${sym}:1h`, rb1h);
      rbMap.set(`${sym}:5m`, rb5m);

      const curPrice = slice5m[slice5m.length - 1].close;
      const price24hAgo = slice1h[Math.max(0, slice1h.length - 25)].close;
      const chg24h = price24hAgo > 0 ? ((curPrice - price24hAgo) / price24hAgo) * 100 : 0;

      stepAssets.push({
        ...baseAsset,
        lastPrice: curPrice,
        priceChangePercent: chg24h,
      });

      smartFlowMap.set(sym, computeSmartFlowSignals(slice1h, sliceOi));
    }

    // Dùng prioritySymbols toàn bộ top 10 để cả 2 bản đều có 1H & 5M tươi nhất từng giờ (Zero stale cache)
    const forecast = forecastEngine.evaluateAll({
      cleanAssets: stepAssets,
      ringBuffers: rbMap,
      config: cfg,
      prioritySymbols: new Set(stepAssets.map((a) => a.symbol)),
    });

    steps.push({
      t,
      nextT,
      dayKey,
      items: forecast.items,
      smartFlowMap,
    });
  }

  console.log("4. Dang chay A/B Test (V1_BASELINE vs V2_PRO_SMART_FLOW)...");
  const v1 = simulateVariant({
    variant: "V1_BASELINE",
    steps,
    data5m,
    data1h,
    endTimeMs,
  });
  const v2 = simulateVariant({
    variant: "V2_PRO_SMART_FLOW",
    steps,
    data5m,
    data1h,
    endTimeMs,
  });

  const rate = vndRate ?? 25_500;
  console.log("\n==================== KET QUA KIEM CHUNG A/B 30 NGAY (ZERO LOOK-AHEAD) ====================");
  for (const r of [v1, v2]) {
    console.log(`\n[${r.variant}]`);
    console.log(`  Von cuoi ky       : $${r.finalEquity.toFixed(2)} USDT`);
    console.log(
      `  Lai/Lo rong       : ${r.netPnl >= 0 ? "+" : ""}$${r.netPnl.toFixed(2)} (${r.returnPct >= 0 ? "+" : ""}${r.returnPct.toFixed(2)}%) ~ ${Math.round(r.netPnl * rate).toLocaleString("vi-VN")} VND`
    );
    console.log(`  Tong lenh / Thang : ${r.totalTrades} lenh (Win: ${r.wins} | Loss: ${r.losses} | Winrate: ${r.winrate.toFixed(1)}%)`);
    console.log(`  Profit Factor     : ${r.profitFactor.toFixed(2)}`);
    console.log(`  Max Drawdown      : ${r.maxDrawdownPct.toFixed(2)}%`);
    console.log(`  Kill-Switch       : ${r.killSwitchHours} gio | Chan boi SmartFlow/POC/OI: ${r.blockedBySmartFlow} tin hieu`);
    console.log(`  Ly do dong lenh   :`, r.reasonCounts);
  }
  console.log("==========================================================================================");
}

main().catch((err) => {
  console.error("AB TEST ERROR:", err);
  process.exit(1);
});
