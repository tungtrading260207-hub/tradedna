import fs from "node:fs";
import path from "node:path";
import {
  computeQuickPOC,
  runQuantumKineticFractal30,
  type ProjectedKline,
} from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import { getLiquidation } from "../src/core/orderRisk";
import { type RingBufferCandle } from "../electron/core/ringBuffer";

interface CachedAssetFile {
  symbol: string;
  sector: string;
  d1: RingBufferCandle[];
  h1: RingBufferCandle[];
  m5: RingBufferCandle[];
}

interface LiqZone {
  direction: "LONG" | "SHORT";
  leverage: 50 | 100;
  priceTop: number;
  priceBottom: number;
  isSwept: boolean;
  sweptAtIdx: number;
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

interface ClosedTrade {
  symbol: string;
  side: "LONG" | "SHORT";
  netPnl: number;
  reason: string;
}

const TAKER_PLUS_SLIP = 0.0008;
const MAKER_FEE = 0.0002;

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

function calcAtr(bars: RingBufferCandle[], period = 14): number {
  if (bars.length < period + 2) return 0;
  let sum = 0;
  const start = bars.length - period;
  for (let i = start; i < bars.length; i++) {
    const cur = bars[i]!;
    const prev = bars[i - 1]!;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
    sum += tr;
  }
  return sum / period;
}

function computeForecast(bars: RingBufferCandle[], retThresholdPct: number, lookbackHistory: number) {
  const sliced = bars.length > lookbackHistory ? bars.slice(-lookbackHistory) : bars;
  const klines = toKlines(sliced);
  const res = runQuantumKineticFractal30(klines, {
    futureBarsCount: 30,
    isCrypto: true,
    lookbackHistory: sliced.length,
  });

  const totalMatches = res.matches.length;
  const bullCount = res.matches.filter((m) => m.actualReturnPct > 0.2).length;
  const bearCount = res.matches.filter((m) => m.actualReturnPct < -0.2).length;
  const topSim = res.matches.length > 0 ? res.matches[0]!.similarity : 0;
  const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
  const expectedRet = dom?.expectedReturnPct ?? 0;

  const trueProb =
    totalMatches > 0 ? Math.round((Math.max(bullCount, bearCount) / totalMatches) * 1000) / 10 : 0;

  let rawBias: "LONG" | "SHORT" | "NEUTRAL" = "NEUTRAL";
  if (!res.isLowConfidence && totalMatches >= 4 && topSim >= 0.72) {
    if (expectedRet >= retThresholdPct && bullCount > bearCount) rawBias = "LONG";
    else if (expectedRet <= -retThresholdPct && bearCount > bullCount) rawBias = "SHORT";
  }

  const totalBuy = sliced.slice(-24).reduce((s, b) => s + b.takerBuyVolume, 0);
  const totalVol = sliced.slice(-24).reduce((s, b) => s + b.volume, 0);
  const takerRatio = totalVol > 0 ? totalBuy / totalVol : 0.5;
  const smartBiasScore = (takerRatio - 0.5) * 2;

  return {
    rawBias,
    trueProb,
    isLowConfidence: res.isLowConfidence,
    smartBiasScore,
    atrNow: res.atrNow || calcAtr(sliced, 14),
    pocPrice: res.pocPrice || computeQuickPOC(klines.slice(-120), 24).pocPrice,
    bars: (dom?.bars ?? []) as ProjectedKline[],
  };
}

/** Xây dựng bản đồ thanh khoản Pivot chưa quét trên khung 1H (mô phỏng liquidationLogic.ts) */
function buildActiveLiqZones1h(bars1h: RingBufferCandle[], atr1h: number): {
  activeZones: LiqZone[];
  recentSweeps: LiqZone[];
} {
  const windowBars = bars1h.slice(-120);
  const len = windowBars.length;
  const swingLen = 5;
  const zones: LiqZone[] = [];
  const thick = Math.min(0.012, Math.max(0.003, windowBars[len - 1]!.close > 0 ? atr1h / windowBars[len - 1]!.close : 0.005));

  for (let i = swingLen; i < len - swingLen; i++) {
    let isPivotHigh = true;
    let isPivotLow = true;
    for (let j = i - swingLen; j <= i + swingLen; j++) {
      if (j === i) continue;
      if (windowBars[j]!.high > windowBars[i]!.high) isPivotHigh = false;
      if (windowBars[j]!.low < windowBars[i]!.low) isPivotLow = false;
    }
    if (!isPivotHigh && !isPivotLow) continue;

    const add = (direction: "LONG" | "SHORT", leverage: 50 | 100, center: number) => {
      zones.push({
        direction,
        leverage,
        priceTop: center * (1 + thick),
        priceBottom: center * (1 - thick),
        isSwept: false,
        sweptAtIdx: -1,
      });
    };

    if (isPivotHigh) {
      const h = windowBars[i]!.high;
      add("SHORT", 100, h * 1.005);
      add("SHORT", 50, h * 1.015);
    }
    if (isPivotLow) {
      const l = windowBars[i]!.low;
      add("LONG", 100, l * 0.995);
      add("LONG", 50, l * 0.985);
    }

    for (let zIdx = zones.length - (isPivotHigh && isPivotLow ? 4 : 2); zIdx < zones.length; zIdx++) {
      if (zIdx < 0) continue;
      const z = zones[zIdx]!;
      for (let k = i + 1; k < len; k++) {
        if (windowBars[k]!.high >= z.priceBottom && windowBars[k]!.low <= z.priceTop) {
          z.isSwept = true;
          z.sweptAtIdx = k;
          break;
        }
      }
    }
  }

  return {
    activeZones: zones.filter((z) => !z.isSwept),
    recentSweeps: zones.filter((z) => z.isSwept && z.sweptAtIdx >= len - 4),
  };
}

function runSimulation(assets: CachedAssetFile[], mode: "BASE" | "SHIELD" | "STRICT_SHIELD") {
  const maxTime = Math.min(...assets.map((a) => a.h1[a.h1.length - 1]!.closeTime));
  const startTime = maxTime - 14 * 24 * 60 * 60 * 1000;

  let equity = 10_000;
  let peakEquity = 10_000;
  let maxDrawdownPct = 0;
  const openPositions: SimPosition[] = [];
  const closedTrades: ClosedTrade[] = [];
  let slAdjustedCount = 0;
  let liqPenaltyCount = 0;
  let sweepBonusCount = 0;

  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const ptr5m = new Map<string, number>();
  const cache1d = new Map<string, { barTime: number; bias: "LONG" | "SHORT" | "NEUTRAL" }>();

  for (let t = startTime; t <= maxTime; t += 60 * 60 * 1000) {
    // 1. Kiểm tra SL / TP trên nến 5M trong giờ qua
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx]!;
      const asset = assets.find((a) => a.symbol === pos.symbol)!;
      const bars5m = asset.m5.filter((b) => b.closeTime > t - 60 * 60 * 1000 && b.closeTime <= t);
      let closed = false;
      for (const b of bars5m) {
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;
        if (hitSl || hitTp) {
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const feeRate = hitSl ? TAKER_PLUS_SLIP : MAKER_FEE;
          const rawPnl =
            pos.side === "LONG" ? (exitPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - exitPrice) * pos.qty;
          const fee = pos.entryPrice * pos.qty * TAKER_PLUS_SLIP + exitPrice * pos.qty * feeRate;
          equity += rawPnl - fee;
          closedTrades.push({
            symbol: pos.symbol,
            side: pos.side,
            netPnl: rawPnl - fee,
            reason: hitSl ? "STOP_LOSS" : "TAKE_PROFIT",
          });
          openPositions.splice(idx, 1);
          closed = true;
          break;
        }
      }
      if (closed) continue;
    }

    if (openPositions.length >= 6) {
      if (equity > peakEquity) peakEquity = equity;
      const dd = ((peakEquity - equity) / peakEquity) * 100;
      if (dd > maxDrawdownPct) maxDrawdownPct = dd;
      continue;
    }

    interface Cand {
      symbol: string;
      side: "LONG" | "SHORT";
      entryPrice: number;
      slPrice: number;
      tpPrice: number;
      leverage: number;
      priorityScore: number;
      immediateTrigger: boolean;
    }
    const candidates: Cand[] = [];

    for (const asset of assets) {
      const sym = asset.symbol;
      if (openPositions.some((p) => p.symbol === sym)) continue;

      let i1d = ptr1d.get(sym) ?? 0;
      while (i1d < asset.d1.length && asset.d1[i1d]!.closeTime <= t) i1d++;
      ptr1d.set(sym, i1d);

      let i1h = ptr1h.get(sym) ?? 0;
      while (i1h < asset.h1.length && asset.h1[i1h]!.closeTime <= t) i1h++;
      ptr1h.set(sym, i1h);

      let i5m = ptr5m.get(sym) ?? 0;
      while (i5m < asset.m5.length && asset.m5[i5m]!.closeTime <= t) i5m++;
      ptr5m.set(sym, i5m);

      const slice1d = asset.d1.slice(Math.max(0, i1d - 160), i1d);
      const slice1h = asset.h1.slice(Math.max(0, i1h - 240), i1h);
      const slice5m = asset.m5.slice(Math.max(0, i5m - 150), i5m);
      if (slice1d.length < 100 || slice1h.length < 180 || slice5m.length < 120) continue;

      const curPrice = slice5m[slice5m.length - 1]!.close;
      const last1dTime = slice1d[slice1d.length - 1]!.openTime;
      let ana1d = cache1d.get(sym);
      if (!ana1d || ana1d.barTime !== last1dTime) {
        const f1d = computeForecast(slice1d, 1.5, 160);
        ana1d = { barTime: last1dTime, bias: f1d.rawBias };
        cache1d.set(sym, ana1d);
      }

      const f1h = computeForecast(slice1h, 1.2, 240);
      if (f1h.isLowConfidence || f1h.rawBias === "NEUTRAL" || f1h.trueProb < 62.5) continue;
      if (ana1d.bias !== "NEUTRAL" && ana1d.bias !== f1h.rawBias) continue;

      const isLong = f1h.rawBias === "LONG";
      if ((isLong && f1h.smartBiasScore <= -0.35) || (!isLong && f1h.smartBiasScore >= 0.35)) continue;

      const f5m = computeForecast(slice5m, 0.35, 150);
      const bodies5m = f5m.bars.map((b) => (isLong ? Math.min(b.open, b.close) : Math.max(b.open, b.close)));
      const extreme5m = bodies5m.length > 0 ? (isLong ? Math.min(...bodies5m) : Math.max(...bodies5m)) : curPrice;
      const entryZonePrice =
        isLong && extreme5m < curPrice && curPrice - extreme5m <= curPrice * 0.02
          ? extreme5m
          : !isLong && extreme5m > curPrice && extreme5m - curPrice <= curPrice * 0.02
          ? extreme5m
          : curPrice;

      const atr1h = f1h.atrNow || curPrice * 0.015;
      const wicks1h = f1h.bars.map((b) => (isLong ? b.low : b.high));
      const bodies1h = f1h.bars.map((b) => (isLong ? Math.max(b.open, b.close) : Math.min(b.open, b.close)));
      const rawSl = isLong ? Math.min(...wicks1h) - atr1h * 0.3 : Math.max(...wicks1h) + atr1h * 0.3;
      const tpPrice = isLong ? Math.max(...bodies1h) : Math.min(...bodies1h);

      const minSlGap = Math.max(curPrice * 0.015, atr1h * 1.8);
      const maxSlGap = curPrice * 0.08;
      let slGap = Math.max(minSlGap, Math.min(maxSlGap, Math.abs(entryZonePrice - rawSl)));
      let slPrice = isLong ? entryZonePrice - slGap : entryZonePrice + slGap;

      let reward = isLong ? tpPrice - entryZonePrice : entryZonePrice - tpPrice;
      if (reward <= 0) continue;
      let effectiveRR = reward / slGap;
      if (effectiveRR < 1.5) continue;

      let priorityScore = effectiveRR * (f1h.trueProb / 100);

      if (mode !== "BASE") {
        const { activeZones, recentSweeps } = buildActiveLiqZones1h(slice1h, atr1h);
        const riskWalls = activeZones.filter((z) =>
          isLong
            ? z.direction === "LONG" && z.priceTop <= entryZonePrice
            : z.direction === "SHORT" && z.priceBottom >= entryZonePrice
        );
        // Tìm tường gần SL nhất
        let nearestWall: LiqZone | null = null;
        let minWallDist = Infinity;
        for (const w of riskWalls) {
          const wallEdge = isLong ? w.priceBottom : w.priceTop;
          const dist = Math.abs(slPrice - wallEdge) / entryZonePrice;
          if (dist < minWallDist) {
            minWallDist = dist;
            nearestWall = w;
          }
        }

        if (nearestWall) {
          const outerEdge = isLong ? nearestWall.priceBottom : nearestWall.priceTop;
          const slInsideOrBeforeWall = isLong ? slPrice >= outerEdge : slPrice <= outerEdge;
          const safeMarginPct = Math.abs(slPrice - outerEdge) / entryZonePrice;

          if (slInsideOrBeforeWall || safeMarginPct < 0.005) {
            // Kịch bản 1: Dời SL ra sau mép ngoài tường Liq + đệm 0.25%
            const nudgedSl = isLong ? outerEdge * 0.9975 : outerEdge * 1.0025;
            const newGap = Math.abs(entryZonePrice - nudgedSl);
            const newGapPct = newGap / entryZonePrice;
            const newRR = reward / newGap;
            if (newGapPct <= 0.055 && newRR >= 1.5) {
              slPrice = nudgedSl;
              slGap = newGap;
              effectiveRR = newRR;
              slAdjustedCount++;
            } else {
              // Kịch bản 3: Không giãn được -> trừ điểm hoặc bỏ hẳn ở STRICT_SHIELD
              liqPenaltyCount++;
              if (mode === "STRICT_SHIELD") continue;
              priorityScore *= 0.95;
            }
          } else {
            // Kịch bản 2: Tường Liq nằm trước SL làm khiên bảo vệ -> thưởng điểm
            priorityScore *= 1.03;
          }
        }

        // Sweep Bonus: có tường thanh khoản bị quét trong 3 nến 1H gần nhất theo hướng quét ngược
        const sweptByMM = recentSweeps.some((z) => z.direction !== f1h.rawBias);
        if (sweptByMM) {
          priorityScore *= 1.04;
          sweepBonusCount++;
        }
      }

      const slDistPct = (slGap / entryZonePrice) * 100;
      let leverage = Math.max(1, Math.min(20, Math.floor(100 / (slDistPct + 2.0))));
      while (leverage > 1) {
        const liq = getLiquidation(entryZonePrice, leverage, f1h.rawBias);
        const safe = isLong ? liq < slPrice * 0.995 : liq > slPrice * 1.005;
        if (safe) break;
        leverage--;
      }

      const driftPct = Math.abs(curPrice - entryZonePrice) / entryZonePrice;
      const immediateTrigger = driftPct <= 0.005 && f5m.rawBias === f1h.rawBias;

      candidates.push({
        symbol: sym,
        side: f1h.rawBias,
        entryPrice: immediateTrigger ? curPrice : entryZonePrice,
        slPrice,
        tpPrice,
        leverage,
        priorityScore,
        immediateTrigger,
      });
    }

    candidates.sort((a, b) => b.priorityScore - a.priorityScore);
    for (const c of candidates) {
      if (openPositions.length >= 6) break;
      const riskUsd = equity * 0.02;
      const slDist = Math.abs(c.entryPrice - c.slPrice);
      let qty = riskUsd / slDist;
      const maxNotional = equity * 0.9 * c.leverage;
      if (qty * c.entryPrice > maxNotional) qty = maxNotional / c.entryPrice;
      if (qty <= 0) continue;
      openPositions.push({
        symbol: c.symbol,
        side: c.side,
        entryPrice: c.entryPrice,
        slPrice: c.slPrice,
        tpPrice: c.tpPrice,
        qty,
        leverage: c.leverage,
        entryTime: t,
      });
    }

    if (equity > peakEquity) peakEquity = equity;
    const dd = ((peakEquity - equity) / peakEquity) * 100;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  const wins = closedTrades.filter((t) => t.netPnl > 0);
  const losses = closedTrades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
  const netPct = ((equity - 10_000) / 10_000) * 100;

  return {
    finalEquity: equity,
    netPct,
    trades: closedTrades.length,
    wins: wins.length,
    losses: losses.length,
    winrate: closedTrades.length > 0 ? (wins.length / closedTrades.length) * 100 : 0,
    profitFactor,
    maxDrawdownPct,
    slAdjustedCount,
    liqPenaltyCount,
    sweepBonusCount,
  };
}

function main() {
  const cacheDir = path.resolve("scripts/.research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
  const assets: CachedAssetFile[] = [];

  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf8")) as CachedAssetFile;
      if (raw.d1?.length >= 120 && raw.h1?.length >= 400 && raw.m5?.length >= 500) {
        assets.push(raw);
      }
    } catch {
      // ignore
    }
    if (assets.length >= 10) break;
  }

  console.log(`Đang chạy A/B/C Backtest 14 ngày (chuẩn App: Prob>=62.5%, R:R>=1.5) trên ${assets.length} mã thật...`);
  const base = runSimulation(assets, "BASE");
  const liq = runSimulation(assets, "SHIELD");
  const strict = runSimulation(assets, "STRICT_SHIELD");

  console.log("\n=== KẾT QUẢ ĐỐI CHỨNG A/B/C (14 NGÀY DỮ LIỆU THẬT) ===");
  console.log(
    `[A] Baseline V5        : Lệnh=${base.trades} (W:${base.wins}/L:${base.losses}, Win=${base.winrate.toFixed(1)}%) | Net=${base.netPct >= 0 ? "+" : ""}${base.netPct.toFixed(2)}% ($${base.finalEquity.toFixed(2)}) | PF=${base.profitFactor.toFixed(2)} | MaxDD=${base.maxDrawdownPct.toFixed(2)}%`
  );
  console.log(
    `[B] Liq Shield (Mềm)   : Lệnh=${liq.trades} (W:${liq.wins}/L:${liq.losses}, Win=${liq.winrate.toFixed(1)}%) | Net=${liq.netPct >= 0 ? "+" : ""}${liq.netPct.toFixed(2)}% ($${liq.finalEquity.toFixed(2)}) | PF=${liq.profitFactor.toFixed(2)} | MaxDD=${liq.maxDrawdownPct.toFixed(2)}%`
  );
  console.log(
    `[C] Strict Liq Shield  : Lệnh=${strict.trades} (W:${strict.wins}/L:${strict.losses}, Win=${strict.winrate.toFixed(1)}%) | Net=${strict.netPct >= 0 ? "+" : ""}${strict.netPct.toFixed(2)}% ($${strict.finalEquity.toFixed(2)}) | PF=${strict.profitFactor.toFixed(2)} | MaxDD=${strict.maxDrawdownPct.toFixed(2)}%`
  );
  console.log(
    `[B] Thống kê Liq Shield: Dời SL né tường=${liq.slAdjustedCount} | Cảnh báo tường sát=${liq.liqPenaltyCount} | Sweep Bonus=${liq.sweepBonusCount}`
  );
  console.log(
    `[C] Thống kê Strict    : Dời SL né tường=${strict.slAdjustedCount} | Chặn bỏ tường sát=${strict.liqPenaltyCount} | Sweep Bonus=${strict.sweepBonusCount}`
  );
}

main();
