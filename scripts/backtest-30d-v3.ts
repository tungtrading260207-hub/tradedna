import pLimit from "p-limit";
import {
  computeQuickPOC,
  runQuantumKineticFractal30,
  type ProjectedKline,
} from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import { getLiquidation } from "../src/core/orderRisk";
import { computeCVDHistorical, detectTrueCvdDivergences } from "../src/core/superIndicatorMath";
import { calculateTachyonAnalytics } from "../src/core/tachyon";
import { CircuitBreaker } from "../electron/core/circuitBreaker";
import { type RingBufferCandle } from "../electron/core/ringBuffer";
import { BinanceFapiClient } from "../electron/market/binanceFapi";
import { filterAndGroupBySector } from "../electron/market/junkFilter";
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
  tpPrice: number;
  qty: number;
  leverage: number;
  entryTime: number;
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

interface CandidateV3 {
  symbol: string;
  side: "LONG" | "SHORT";
  entryZonePrice: number;
  immediateTrigger: boolean;
  slPrice: number;
  tpPrice: number;
  leverage: number;
  prob1h: number;
  expectedReturn1h: number;
  effectiveRR: number;
  priorityScore: number;
  projectedTarget1H: number;
  bias5m: "LONG" | "SHORT" | "NEUTRAL";
  smartFlow: {
    whaleAction: "WHALE_ACCUMULATION" | "WHALE_DISTRIBUTION" | "WHALE_NEUTRAL";
    absorptionType: "BULL_TRAP" | "BEAR_TRAP" | null;
    cvdDivType: "BULLISH" | "BEARISH" | null;
    pocPrice: number;
    oiChange6hPct: number | null;
    priceChange6hPct: number;
  };
}

function toKlines(bars: RingBufferCandle[]): Kline[] {
  return bars.map((b) => ({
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
}

async function fetchDeepKlines(
  symbol: string,
  interval: "1d" | "1h" | "5m",
  totalBars: number
): Promise<RingBufferCandle[]> {
  const all: RingBufferCandle[] = [];
  let endTime: number | undefined = undefined;
  while (all.length < totalBars) {
    const need = Math.min(1500, totalBars - all.length);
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

async function fetchOiHistory1h(symbol: string, totalPoints = 750): Promise<OiPoint[]> {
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

function resolveBias(retPct: number, thresholdPct: number): "LONG" | "SHORT" | "NEUTRAL" {
  if (retPct >= thresholdPct) return "LONG";
  if (retPct <= -thresholdPct) return "SHORT";
  return "NEUTRAL";
}

function getSmartFlow(slice1h: RingBufferCandle[], oiSlice1h: OiPoint[]) {
  const kl = toKlines(slice1h);
  const tachyon = calculateTachyonAnalytics(kl, "1h");
  const cvdArr = computeCVDHistorical(kl);
  const cvdDivs = detectTrueCvdDivergences(kl, cvdArr);
  let cvdDivType: "BULLISH" | "BEARISH" | null = null;
  for (let i = cvdDivs.length - 1; i >= Math.max(0, cvdDivs.length - 6); i--) {
    if (cvdDivs[i]) {
      cvdDivType = cvdDivs[i]!.type;
      break;
    }
  }
  const poc = computeQuickPOC(kl.slice(-60), 24);
  const priceNow = kl[kl.length - 1]?.close ?? 0;
  const price6h = kl[Math.max(0, kl.length - 7)]?.close ?? priceNow;
  const priceChange6hPct = price6h > 0 ? ((priceNow - price6h) / price6h) * 100 : 0;
  let oiChange6hPct: number | null = null;
  if (oiSlice1h.length >= 7) {
    const oiNow = oiSlice1h[oiSlice1h.length - 1].sumOpenInterestValue;
    const oi6h = oiSlice1h[oiSlice1h.length - 7].sumOpenInterestValue;
    if (oi6h > 0) oiChange6hPct = ((oiNow - oi6h) / oi6h) * 100;
  }
  return {
    whaleAction: tachyon?.whaleStatus?.action ?? "WHALE_NEUTRAL",
    absorptionType: tachyon?.absorptionStatus?.type ?? null,
    cvdDivType,
    pocPrice: poc.poc,
    oiChange6hPct,
    priceChange6hPct,
  };
}

async function main() {
  const breaker = new CircuitBreaker({ name: "V3_TEST_FAPI" });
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
    `3. Bat dau Walk-Forward V3_PRECISION (Zero Look-Ahead): ${new Date(startTimeMs).toISOString()} -> ${new Date(endTimeMs).toISOString()}`
  );

  let equity = 10_000;
  let peakEquity = 10_000;
  let maxDrawdownPct = 0;
  const openPositions: SimPosition[] = [];
  const closedTrades: ClosedSimTrade[] = [];
  const dailyPnlMap = new Map<string, number>();
  let killSwitchHours = 0;
  let blockedBy1DNeutral = 0;
  let blockedBySmartFlow = 0;
  let triggeredOn5mPullback = 0;

  const cache1d = new Map<string, { barTime: number; bias: "LONG" | "SHORT" | "NEUTRAL"; prob: number }>();
  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const ptr5m = new Map<string, number>();
  const ptrOi = new Map<string, number>();

  for (let step = startIdx; step < endIdx; step += 1) {
    const t = ref1h[step].closeTime;
    const nextT = ref1h[Math.min(endIdx, step + 1)].closeTime;
    const dayKey = new Date(t).toISOString().slice(0, 10);

    if ((step - startIdx) % 144 === 0) {
      const pct = Math.round(((step - startIdx) / (endIdx - startIdx)) * 100);
      console.log(`   ... Tien do V3 ${pct}% | Equity: $${equity.toFixed(2)} | Lenh da chot: ${closedTrades.length}`);
    }

    const candidates: CandidateV3[] = [];
    const evalMap = new Map<
      string,
      {
        curPrice: number;
        bias1h: "LONG" | "SHORT" | "NEUTRAL";
        prob1h: number;
        bias5m: "LONG" | "SHORT" | "NEUTRAL";
        projectedTarget1H: number;
        smartFlow: ReturnType<typeof getSmartFlow>;
      }
    >();

    for (const asset of testAssets) {
      const sym = asset.symbol;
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

      const curPrice = slice5m[slice5m.length - 1].close;

      // 1D (cache theo nến đóng 1D để đúng thực tế & tối ưu tốc độ)
      const last1dTime = slice1d[slice1d.length - 1].openTime;
      let ana1d = cache1d.get(sym);
      if (!ana1d || ana1d.barTime !== last1dTime) {
        const r1d = runQuantumKineticFractal30(toKlines(slice1d), {
          futureBarsCount: 30,
          isCrypto: true,
          lookbackHistory: slice1d.length,
        });
        const dom1d = r1d.scenarios.find((s) => s.id === "DOMINANT") ?? r1d.scenarios[0];
        ana1d = {
          barTime: last1dTime,
          bias: resolveBias(dom1d?.expectedReturnPct ?? 0, 1.5),
          prob: dom1d?.probability ?? 50,
        };
        cache1d.set(sym, ana1d);
      }

      // 1H
      const r1h = runQuantumKineticFractal30(toKlines(slice1h), {
        futureBarsCount: 30,
        isCrypto: true,
        lookbackHistory: slice1h.length,
      });
      const dom1h = r1h.scenarios.find((s) => s.id === "DOMINANT") ?? r1h.scenarios[0];
      const bias1h = resolveBias(dom1h?.expectedReturnPct ?? 0, 1.2);
      const prob1h = dom1h?.probability ?? 50;
      const projBars1h: ProjectedKline[] = dom1h?.bars ?? [];
      const projectedTarget1H = projBars1h[projBars1h.length - 1]?.close ?? curPrice;

      // 5M
      const r5m = runQuantumKineticFractal30(toKlines(slice5m), {
        futureBarsCount: 30,
        isCrypto: true,
        lookbackHistory: slice5m.length,
      });
      const dom5m = r5m.scenarios.find((s) => s.id === "DOMINANT") ?? r5m.scenarios[0];
      const bias5m = resolveBias(dom5m?.expectedReturnPct ?? 0, 0.35);
      const projBars5m: ProjectedKline[] = dom5m?.bars ?? [];

      const smartFlow = getSmartFlow(slice1h, sliceOi);
      evalMap.set(sym, {
        curPrice,
        bias1h,
        prob1h,
        bias5m,
        projectedTarget1H,
        smartFlow,
      });

      // Lọc ứng viên vào lệnh V3:
      // 1. BẮT BUỘC 1D đồng pha rõ ràng (loại bỏ 1D NEUTRAL)
      if (bias1h === "NEUTRAL" || ana1d.bias !== bias1h) {
        if (bias1h !== "NEUTRAL" && ana1d.bias === "NEUTRAL") blockedBy1DNeutral++;
        continue;
      }
      if (prob1h < 58) continue;

      // 2. SL lấy theo cấu trúc khung 1H (>= 1.8 * ATR 1H, tối đa 8%)
      const isLong = bias1h === "LONG";
      const atr1h = r1h.atrNow || curPrice * 0.015;
      const wicks1h = projBars1h.map((b) => (isLong ? b.low : b.high));
      const bodies1h = projBars1h.map((b) => (isLong ? Math.max(b.open, b.close) : Math.min(b.open, b.close)));
      const rawSl = isLong ? Math.min(...wicks1h) - atr1h * 0.3 : Math.max(...wicks1h) + atr1h * 0.3;
      const tpPrice = isLong ? Math.max(...bodies1h) : Math.min(...bodies1h);

      // 3. Entry lấy từ vùng đỉnh/đáy dự phóng 5M (nếu gần giá hiện tại)
      const bodies5m = projBars5m.map((b) => (isLong ? Math.min(b.open, b.close) : Math.max(b.open, b.close)));
      const extreme5m = bodies5m.length > 0 ? (isLong ? Math.min(...bodies5m) : Math.max(...bodies5m)) : curPrice;
      // Chỉ hợp lệ nếu vùng Entry 5M không quá xa giá hiện tại (trong phạm vi 2.2%)
      const entryZonePrice =
        isLong && extreme5m < curPrice && curPrice - extreme5m <= curPrice * 0.022
          ? extreme5m
          : !isLong && extreme5m > curPrice && extreme5m - curPrice <= curPrice * 0.022
          ? extreme5m
          : curPrice;

      const minSlGap = Math.max(curPrice * 0.015, atr1h * 1.8);
      const maxSlGap = curPrice * 0.08;
      const slGap = Math.max(minSlGap, Math.min(maxSlGap, Math.abs(entryZonePrice - rawSl)));
      const slPrice = isLong ? entryZonePrice - slGap : entryZonePrice + slGap;

      const reward = isLong ? tpPrice - entryZonePrice : entryZonePrice - tpPrice;
      if (reward <= 0) continue;
      const effectiveRR = reward / slGap;
      if (effectiveRR < 1.5) continue;

      // 4. Lọc SmartFlow / POC / OI
      if (
        isLong &&
        (smartFlow.absorptionType === "BULL_TRAP" ||
          smartFlow.whaleAction === "WHALE_DISTRIBUTION" ||
          smartFlow.cvdDivType === "BEARISH")
      ) {
        blockedBySmartFlow++;
        continue;
      }
      if (
        !isLong &&
        (smartFlow.absorptionType === "BEAR_TRAP" ||
          smartFlow.whaleAction === "WHALE_ACCUMULATION" ||
          smartFlow.cvdDivType === "BULLISH")
      ) {
        blockedBySmartFlow++;
        continue;
      }
      if (smartFlow.pocPrice > 0) {
        if (isLong && entryZonePrice < smartFlow.pocPrice && smartFlow.pocPrice - entryZonePrice < slGap * 0.4) {
          blockedBySmartFlow++;
          continue;
        }
        if (!isLong && entryZonePrice > smartFlow.pocPrice && entryZonePrice - smartFlow.pocPrice < slGap * 0.4) {
          blockedBySmartFlow++;
          continue;
        }
      }
      if (isLong && smartFlow.oiChange6hPct !== null && smartFlow.priceChange6hPct > 2.0 && smartFlow.oiChange6hPct < -2.0) {
        blockedBySmartFlow++;
        continue;
      }

      // 5. Đòn bẩy khớp sát SL (chỉ đệm 0.6% cho MMR + phí, thanh lý nằm ngoài SL)
      const slDistPct = (slGap / entryZonePrice) * 100;
      let leverage = Math.max(1, Math.min(20, Math.floor(100 / (slDistPct + 0.6))));
      while (leverage > 1) {
        const liq = getLiquidation(entryZonePrice, leverage, bias1h);
        const safe = isLong ? liq < slPrice * 0.995 : liq > slPrice * 1.005;
        if (safe) break;
        leverage--;
      }

      const driftPct = Math.abs(curPrice - entryZonePrice) / entryZonePrice;
      const immediateTrigger = driftPct <= 0.005 && bias5m === bias1h;

      // 6. Ưu tiên kèo theo R:R * Xác suất 1H (thằng nào lãi dày + chắc ăn hơn lên đầu!)
      const oiBonus =
        smartFlow.oiChange6hPct !== null && smartFlow.oiChange6hPct > 2.0 ? 1.1 : 1.0;
      const priorityScore = effectiveRR * (prob1h / 100) * oiBonus;

      candidates.push({
        symbol: sym,
        side: bias1h,
        entryZonePrice,
        immediateTrigger,
        slPrice,
        tpPrice,
        leverage,
        prob1h,
        expectedReturn1h: dom1h?.expectedReturnPct ?? 0,
        effectiveRR,
        priorityScore,
        projectedTarget1H,
        bias5m,
        smartFlow,
      });
    }

    // A. Quản trị vị thế đang mở tại thời điểm t (bỏ dời SL, đóng ngay theo dự phóng)
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx];
      const ev = evalMap.get(pos.symbol);
      if (!ev) continue;

      const curPrice = ev.curPrice;
      const unrealizedGross =
        pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
      const isInProfit = unrealizedGross > 0;
      const remainingRoomPct =
        ev.projectedTarget1H > 0 && curPrice > 0
          ? ((pos.side === "LONG" ? ev.projectedTarget1H - curPrice : curPrice - ev.projectedTarget1H) / curPrice) *
            100
          : 99;
      const is5mNotSupporting = ev.bias5m !== pos.side;
      const is1hFlatOrExhausted = ev.bias1h === "NEUTRAL" || (remainingRoomPct < 0.5 && is5mNotSupporting);
      const isOpposite1hMod = ev.bias1h !== "NEUTRAL" && ev.bias1h !== pos.side && ev.prob1h >= 55;
      const isOpposite1hStrong = ev.bias1h !== "NEUTRAL" && ev.bias1h !== pos.side && ev.prob1h >= 60;
      const isOpposite5m = ev.bias5m !== "NEUTRAL" && ev.bias5m !== pos.side;

      const sf = ev.smartFlow;
      const whaleAgainst =
        (pos.side === "LONG" &&
          (sf.absorptionType === "BULL_TRAP" || sf.whaleAction === "WHALE_DISTRIBUTION" || sf.cvdDivType === "BEARISH")) ||
        (pos.side === "SHORT" &&
          (sf.absorptionType === "BEAR_TRAP" || sf.whaleAction === "WHALE_ACCUMULATION" || sf.cvdDivType === "BULLISH"));

      const takeProfitNow = isInProfit && (is1hFlatOrExhausted || (isOpposite1hMod && isOpposite5m) || whaleAgainst);
      const cutLossNow = !isInProfit && ((isOpposite1hStrong && isOpposite5m) || (whaleAgainst && is5mNotSupporting));

      if (takeProfitNow || cutLossNow) {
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
          reason: takeProfitNow ? "V3_FORECAST_PROFIT_EXIT" : "V3_SMART_EARLY_STOP",
          entryTime: pos.entryTime,
          exitTime: t,
        });
        openPositions.splice(idx, 1);
      }
    }

    // B. Sắp xếp ứng viên ưu tiên R:R * Xác suất cao nhất và mở lệnh
    candidates.sort((a, b) => b.priorityScore - a.priorityScore);

    const dayPnl = dailyPnlMap.get(dayKey) ?? 0;
    const isKillSwitch = dayPnl <= -(equity * 0.06);
    if (isKillSwitch) killSwitchHours++;

    // Danh sách các kèo đang theo dõi chờ giá hồi vào vùng Entry 5M trong giờ tới (KHÔNG đặt Limit khóa vốn)
    const watchPullbackPool: CandidateV3[] = [];

    if (!isKillSwitch) {
      for (const cand of candidates) {
        if (openPositions.length >= 5) break;
        if (openPositions.some((p) => p.symbol === cand.symbol)) continue;

        if (cand.immediateTrigger) {
          const riskUsd = equity * 0.02;
          const slDist = Math.abs(cand.entryZonePrice - cand.slPrice);
          let qty = riskUsd / slDist;
          const maxNotional = equity * 0.9 * cand.leverage;
          if (qty * cand.entryZonePrice > maxNotional) qty = maxNotional / cand.entryZonePrice;
          if (qty > 0) {
            openPositions.push({
              symbol: cand.symbol,
              side: cand.side,
              entryPrice: cand.entryZonePrice,
              slPrice: cand.slPrice,
              tpPrice: cand.tpPrice,
              qty,
              leverage: cand.leverage,
              entryTime: t,
            });
          }
        } else {
          watchPullbackPool.push(cand);
        }
      }
    }

    // C. Theo dõi từng nến 5M trong (t, nextT]:
    //    1) Nếu kèo đang theo dõi chạm vùng Entry 5M và còn slot trống -> Đẩy lên vào ngay!
    //    2) Kiểm tra SL/TP các vị thế đang mở (worst-case SL trước TP).
    const stepBars5mMap = new Map<string, RingBufferCandle[]>();
    for (const sym of new Set([
      ...openPositions.map((p) => p.symbol),
      ...watchPullbackPool.map((c) => c.symbol),
    ])) {
      stepBars5mMap.set(
        sym,
        (data5m.get(sym) ?? []).filter((b) => b.openTime > t && b.closeTime <= nextT)
      );
    }

    // Mô phỏng theo tuần tự thời gian từng mốc 5M (12 nến 5M trong 1H)
    for (let mIdx = 0; mIdx < 12; mIdx++) {
      // 1) Kiểm tra đóng vị thế đang mở tại nến 5M thứ mIdx
      for (let idx = openPositions.length - 1; idx >= 0; idx--) {
        const pos = openPositions[idx];
        const b = stepBars5mMap.get(pos.symbol)?.[mIdx];
        if (!b) continue;
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;
        if (hitSl || hitTp) {
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const reason = hitSl ? "STOP_LOSS" : "TAKE_PROFIT";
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
        }
      }

      // 2) Nếu còn slot trống và không Kill-Switch, kiểm tra kèo trong watchPullbackPool chạm vùng Entry 5M
      if (!isKillSwitch && openPositions.length < 5) {
        for (let cIdx = 0; cIdx < watchPullbackPool.length; cIdx++) {
          if (openPositions.length >= 5) break;
          const cand = watchPullbackPool[cIdx];
          if (openPositions.some((p) => p.symbol === cand.symbol)) continue;
          const b = stepBars5mMap.get(cand.symbol)?.[mIdx];
          if (!b) continue;

          const enteredZone =
            cand.side === "LONG"
              ? b.low <= cand.entryZonePrice * 1.003 && b.close > cand.slPrice
              : b.high >= cand.entryZonePrice * 0.997 && b.close < cand.slPrice;

          if (enteredZone) {
            const fillPrice = cand.entryZonePrice;
            const riskUsd = equity * 0.02;
            const slDist = Math.abs(fillPrice - cand.slPrice);
            let qty = riskUsd / slDist;
            const maxNotional = equity * 0.9 * cand.leverage;
            if (qty * fillPrice > maxNotional) qty = maxNotional / fillPrice;
            if (qty > 0) {
              triggeredOn5mPullback++;
              openPositions.push({
                symbol: cand.symbol,
                side: cand.side,
                entryPrice: fillPrice,
                slPrice: cand.slPrice,
                tpPrice: cand.tpPrice,
                qty,
                leverage: cand.leverage,
                entryTime: b.closeTime,
              });
            }
          }
        }
      }
    }

    if (equity > peakEquity) peakEquity = equity;
    const dd = ((peakEquity - equity) / peakEquity) * 100;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  for (const pos of openPositions) {
    const bars1h = data1h.get(pos.symbol) ?? [];
    const lastPrice = bars1h[bars1h.length - 1]?.close ?? pos.entryPrice;
    const rawPnl =
      pos.side === "LONG" ? (lastPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - lastPrice) * pos.qty;
    const fee = (pos.entryPrice + lastPrice) * pos.qty * 0.0005;
    equity += rawPnl - fee;
    closedTrades.push({
      symbol: pos.symbol,
      side: pos.side,
      entryPrice: pos.entryPrice,
      exitPrice: lastPrice,
      netPnl: rawPnl - fee,
      reason: "END_OF_PERIOD_MARK",
      entryTime: pos.entryTime,
      exitTime: endTimeMs,
    });
  }

  const wins = closedTrades.filter((t) => t.netPnl > 0);
  const losses = closedTrades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
  const totalPnl = equity - 10_000;
  const rate = vndRate ?? 25_500;
  const reasonCounts: Record<string, number> = {};
  for (const tr of closedTrades) reasonCounts[tr.reason] = (reasonCounts[tr.reason] ?? 0) + 1;

  console.log("\n==================== KET QUA KIEM THU V3_PRECISION (30 NGAY) ====================");
  console.log(`Von cuoi ky          : $${equity.toFixed(2)} USDT`);
  console.log(
    `Tong Lai/Lo rong     : ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)} (${((totalPnl / 10_000) * 100).toFixed(2)}%) ~ ${Math.round(totalPnl * rate).toLocaleString("vi-VN")} VND`
  );
  console.log(`Tong lenh / Winrate  : ${closedTrades.length} lenh (Win: ${wins.length} | Loss: ${losses.length} | Winrate: ${closedTrades.length > 0 ? ((wins.length / closedTrades.length) * 100).toFixed(1) : 0}%)`);
  console.log(`Profit Factor        : ${profitFactor.toFixed(2)}`);
  console.log(`Max Drawdown         : ${maxDrawdownPct.toFixed(2)}%`);
  console.log(`Kill-Switch          : ${killSwitchHours} gio`);
  console.log(`Thong ke bo loc      : Chan 1D Neutral=${blockedBy1DNeutral} | Chan SmartFlow/POC/OI=${blockedBySmartFlow} | Khop 5M Pullback=${triggeredOn5mPullback}`);
  console.log(`Ly do dong lenh      :`, reasonCounts);
  console.log("=================================================================================");
}

main().catch((err) => {
  console.error("V3 TEST ERROR:", err);
  process.exit(1);
});
