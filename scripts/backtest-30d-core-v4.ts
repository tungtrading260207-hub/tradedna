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

interface CandidateV4 {
  symbol: string;
  side: "LONG" | "SHORT";
  entryZonePrice: number;
  immediateTrigger: boolean;
  slPrice: number;
  tpPrice: number;
  leverage: number;
  trueProb1h: number;
  effectiveRR: number;
  priorityScore: number;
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

function computeTrueCoreForecast(
  bars: RingBufferCandle[],
  oiSlice1h: OiPoint[],
  retThresholdPct: number,
  lookbackHistory: number
) {
  const kl = toKlines(bars);
  const res = runQuantumKineticFractal30(kl, {
    futureBarsCount: 30,
    isCrypto: true,
    lookbackHistory,
  });

  // Bỏ ép sàn xác suất giả: tính đúng % đồng thuận thật của các mẫu quá khứ
  const totalMatches = res.matches.length;
  const bullCount = res.matches.filter((m) => m.actualReturnPct > 0.2).length;
  const bearCount = res.matches.filter((m) => m.actualReturnPct < -0.2).length;
  const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
  const expectedRet = dom?.expectedReturnPct ?? 0;

  // Tôn trọng cầu dao isLowConfidence của lõi
  let bias: "LONG" | "SHORT" | "NEUTRAL" = "NEUTRAL";
  if (!res.isLowConfidence && totalMatches >= 3) {
    if (expectedRet >= retThresholdPct) bias = "LONG";
    else if (expectedRet <= -retThresholdPct) bias = "SHORT";
  }

  const trueProb =
    totalMatches > 0
      ? Math.round((Math.max(bullCount, bearCount) / totalMatches) * 1000) / 10
      : 0;

  // Tính SmartFlow Score từ Whale + Absorption + CVD Divergence + OI
  let smartBiasScore = 0;
  const tachyon = calculateTachyonAnalytics(kl, "1h");
  if (tachyon?.whaleStatus?.action === "WHALE_ACCUMULATION") smartBiasScore += 0.4;
  if (tachyon?.whaleStatus?.action === "WHALE_DISTRIBUTION") smartBiasScore -= 0.4;
  if (tachyon?.absorptionStatus?.type === "BEAR_TRAP") smartBiasScore += 0.4;
  if (tachyon?.absorptionStatus?.type === "BULL_TRAP") smartBiasScore -= 0.4;

  const cvdArr = computeCVDHistorical(kl);
  const cvdDivs = detectTrueCvdDivergences(kl, cvdArr);
  for (let i = cvdDivs.length - 1; i >= Math.max(0, cvdDivs.length - 6); i--) {
    if (cvdDivs[i]) {
      smartBiasScore += cvdDivs[i]!.type === "BULLISH" ? 0.3 : -0.3;
      break;
    }
  }

  const cvdUp = cvdArr.length >= 6 ? cvdArr[cvdArr.length - 1] > cvdArr[cvdArr.length - 6] : false;
  if (oiSlice1h.length >= 7) {
    const oiNow = oiSlice1h[oiSlice1h.length - 1].sumOpenInterestValue;
    const oi6h = oiSlice1h[oiSlice1h.length - 7].sumOpenInterestValue;
    if (oi6h > 0) {
      const oiChg = ((oiNow - oi6h) / oi6h) * 100;
      if (oiChg > 2.0) smartBiasScore += cvdUp ? 0.25 : -0.25;
    }
  }

  const poc = computeQuickPOC(kl.slice(-60), 24);

  return {
    bias,
    trueProb,
    isLowConfidence: res.isLowConfidence,
    atrNow: res.atrNow,
    bars: dom?.bars ?? ([] as ProjectedKline[]),
    smartBiasScore,
    pocPrice: poc.poc,
  };
}

async function main() {
  const breaker = new CircuitBreaker({ name: "V4_CORE_FAPI" });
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

  console.log("2. Dang tai du lieu lich su sau (1D: 500, 1H: 2000 nen ~83 ngay, 5M: 9500, OI: 750)...");
  await Promise.all(
    testAssets.map((asset) =>
      limit(async () => {
        const [b1d, b1h, b5m, oi1h] = await Promise.all([
          fetchDeepKlines(asset.symbol, "1d", 500),
          fetchDeepKlines(asset.symbol, "1h", 2000),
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
  const startIdx = Math.max(1200, endIdx - 720);
  const startTimeMs = ref1h[startIdx].closeTime;
  const endTimeMs = ref1h[endIdx].closeTime;
  console.log(
    `3. Bat dau Walk-Forward V4_CORE_FORECAST (Zero Look-Ahead): ${new Date(startTimeMs).toISOString()} -> ${new Date(endTimeMs).toISOString()}`
  );

  let equity = 10_000;
  let peakEquity = 10_000;
  let maxDrawdownPct = 0;
  const openPositions: SimPosition[] = [];
  const closedTrades: ClosedSimTrade[] = [];
  const dailyPnlMap = new Map<string, number>();
  let killSwitchHours = 0;
  let blockedLowConfidence = 0;
  let blockedSmartConflict = 0;

  const cache1d = new Map<string, { barTime: number; bias: "LONG" | "SHORT" | "NEUTRAL" }>();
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
      console.log(`   ... Tien do V4 ${pct}% | Equity: $${equity.toFixed(2)} | Lenh da chot: ${closedTrades.length}`);
    }

    const candidates: CandidateV4[] = [];
    const stateMap = new Map<
      string,
      { curPrice: number; bias1h: "LONG" | "SHORT" | "NEUTRAL"; smartBiasScore: number; isLowConf: boolean }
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
      const slice1h = arr1h.slice(Math.max(0, i1h - 1200), i1h);
      const slice5m = arr5m.slice(Math.max(0, i5m - 500), i5m);
      const sliceOi = arrOi.slice(Math.max(0, iOi - 30), iOi);
      if (slice1d.length < 120 || slice1h.length < 300 || slice5m.length < 120) continue;

      const curPrice = slice5m[slice5m.length - 1].close;

      // 1D
      const last1dTime = slice1d[slice1d.length - 1].openTime;
      let ana1d = cache1d.get(sym);
      if (!ana1d || ana1d.barTime !== last1dTime) {
        const f1d = computeTrueCoreForecast(slice1d, [], 1.5, 500);
        ana1d = { barTime: last1dTime, bias: f1d.bias };
        cache1d.set(sym, ana1d);
      }

      // 1H với ký ức sâu 1200 nến + kiểm tra isLowConfidence + bỏ ép sàn xác suất giả + SmartFlow
      const f1h = computeTrueCoreForecast(slice1h, sliceOi, 1.2, 1200);
      stateMap.set(sym, {
        curPrice,
        bias1h: f1h.bias,
        smartBiasScore: f1h.smartBiasScore,
        isLowConf: f1h.isLowConfidence,
      });

      if (f1h.isLowConfidence) {
        blockedLowConfidence++;
        continue;
      }
      if (f1h.bias === "NEUTRAL" || f1h.trueProb < 62.5) continue;
      if (ana1d.bias !== "NEUTRAL" && ana1d.bias !== f1h.bias) continue;

      const isLong = f1h.bias === "LONG";
      // Phủ quyết nếu cá mập/CVD/OI đang xả ngược chiều mạnh
      if ((isLong && f1h.smartBiasScore <= -0.35) || (!isLong && f1h.smartBiasScore >= 0.35)) {
        blockedSmartConflict++;
        continue;
      }

      // 5M để lấy điểm vào lệnh tối ưu
      const f5m = computeTrueCoreForecast(slice5m, [], 0.35, 500);
      const bodies5m = f5m.bars.map((b) => (isLong ? Math.min(b.open, b.close) : Math.max(b.open, b.close)));
      const extreme5m = bodies5m.length > 0 ? (isLong ? Math.min(...bodies5m) : Math.max(...bodies5m)) : curPrice;
      const entryZonePrice =
        isLong && extreme5m < curPrice && curPrice - extreme5m <= curPrice * 0.02
          ? extreme5m
          : !isLong && extreme5m > curPrice && extreme5m - curPrice <= curPrice * 0.02
          ? extreme5m
          : curPrice;

      // SL lấy theo cấu trúc khung 1H
      const atr1h = f1h.atrNow || curPrice * 0.015;
      const wicks1h = f1h.bars.map((b) => (isLong ? b.low : b.high));
      const bodies1h = f1h.bars.map((b) => (isLong ? Math.max(b.open, b.close) : Math.min(b.open, b.close)));
      const rawSl = isLong ? Math.min(...wicks1h) - atr1h * 0.3 : Math.max(...wicks1h) + atr1h * 0.3;
      const tpPrice = isLong ? Math.max(...bodies1h) : Math.min(...bodies1h);

      const minSlGap = Math.max(curPrice * 0.015, atr1h * 1.8);
      const maxSlGap = curPrice * 0.08;
      const slGap = Math.max(minSlGap, Math.min(maxSlGap, Math.abs(entryZonePrice - rawSl)));
      const slPrice = isLong ? entryZonePrice - slGap : entryZonePrice + slGap;

      const reward = isLong ? tpPrice - entryZonePrice : entryZonePrice - tpPrice;
      if (reward <= 0) continue;
      const effectiveRR = reward / slGap;
      if (effectiveRR < 1.5) continue;

      // Lá chắn POC
      if (f1h.pocPrice > 0) {
        if (isLong && entryZonePrice < f1h.pocPrice && f1h.pocPrice - entryZonePrice < slGap * 0.4) continue;
        if (!isLong && entryZonePrice > f1h.pocPrice && entryZonePrice - f1h.pocPrice < slGap * 0.4) continue;
      }

      // Đòn bẩy khớp sát SL (Margin ≈ Risk)
      const slDistPct = (slGap / entryZonePrice) * 100;
      let leverage = Math.max(1, Math.min(20, Math.floor(100 / (slDistPct + 0.6))));
      while (leverage > 1) {
        const liq = getLiquidation(entryZonePrice, leverage, f1h.bias);
        const safe = isLong ? liq < slPrice * 0.995 : liq > slPrice * 1.005;
        if (safe) break;
        leverage--;
      }

      const driftPct = Math.abs(curPrice - entryZonePrice) / entryZonePrice;
      const immediateTrigger = driftPct <= 0.005 && f5m.bias === f1h.bias;

      candidates.push({
        symbol: sym,
        side: f1h.bias,
        entryZonePrice,
        immediateTrigger,
        slPrice,
        tpPrice,
        leverage,
        trueProb1h: f1h.trueProb,
        effectiveRR,
        priorityScore: effectiveRR * (f1h.trueProb / 100),
        });
    }

    // A. Quản trị đơn giản nhất theo đúng nguyên tắc: Dự phóng đổi chiều hoặc mất độ tin cậy -> Đóng!
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx];
      const st = stateMap.get(pos.symbol);
      if (!st) continue;

      const flippedDirection = st.bias1h !== "NEUTRAL" && st.bias1h !== pos.side;
      const whaleReversed =
        (pos.side === "LONG" && st.smartBiasScore <= -0.4) ||
        (pos.side === "SHORT" && st.smartBiasScore >= 0.4);

      if (flippedDirection || whaleReversed) {
        const curPrice = st.curPrice;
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
          reason: flippedDirection ? "FORECAST_REVERSED" : "WHALE_REVERSED",
          entryTime: pos.entryTime,
          exitTime: t,
        });
        openPositions.splice(idx, 1);
      }
    }

    // B. Mở lệnh mới ưu tiên R:R * TrueProb
    candidates.sort((a, b) => b.priorityScore - a.priorityScore);
    const dayPnl = dailyPnlMap.get(dayKey) ?? 0;
    const isKillSwitch = dayPnl <= -(equity * 0.06);
    if (isKillSwitch) killSwitchHours++;

    const watchPullbackPool: CandidateV4[] = [];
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

    // C. Quét nến 5M trong (t, nextT]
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

    for (let mIdx = 0; mIdx < 12; mIdx++) {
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

      if (!isKillSwitch && openPositions.length < 5) {
        for (const cand of watchPullbackPool) {
          if (openPositions.length >= 5) break;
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

  console.log("\n==================== KET QUA KIEM THU V4_CORE_FORECAST (30 NGAY) ====================");
  console.log(`Von cuoi ky          : $${equity.toFixed(2)} USDT`);
  console.log(
    `Tong Lai/Lo rong     : ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)} (${((totalPnl / 10_000) * 100).toFixed(2)}%) ~ ${Math.round(totalPnl * rate).toLocaleString("vi-VN")} VND`
  );
  console.log(`Tong lenh / Winrate  : ${closedTrades.length} lenh (Win: ${wins.length} | Loss: ${losses.length} | Winrate: ${closedTrades.length > 0 ? ((wins.length / closedTrades.length) * 100).toFixed(1) : 0}%)`);
  console.log(`Profit Factor        : ${profitFactor.toFixed(2)}`);
  console.log(`Max Drawdown         : ${maxDrawdownPct.toFixed(2)}%`);
  console.log(`Kill-Switch          : ${killSwitchHours} gio`);
  console.log(`Bo loc loi du phong  : Chan LowConfidence=${blockedLowConfidence} | Chan SmartFlow Conflict=${blockedSmartConflict}`);
  console.log(`Ly do dong lenh      :`, reasonCounts);
  console.log("=======================================================================================");
}

main().catch((err) => {
  console.error("V4 TEST ERROR:", err);
  process.exit(1);
});
