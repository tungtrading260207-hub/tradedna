import fs from "node:fs";
import path from "node:path";
import { computeQuickPOC, runQuantumKineticFractal30 } from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import { getLiquidation } from "../src/core/orderRisk";
import { computeCVDHistorical, detectTrueCvdDivergences } from "../src/core/superIndicatorMath";
import { calculateTachyonAnalytics } from "../src/core/tachyon";
import type { RingBufferCandle } from "../electron/core/ringBuffer";

interface CachedCoinFile {
  symbol: string;
  sector: string;
  d1: RingBufferCandle[];
  h1: RingBufferCandle[];
  m5: RingBufferCandle[];
}

interface CoinEval5m {
  symbol: string;
  sector: string;
  curPrice: number;
  rsVsBtc24h: number;
  bias1d: "LONG" | "SHORT" | "NEUTRAL";
  bias1h: "LONG" | "SHORT" | "NEUTRAL";
  trueProb1h: number;
  atr1h: number;
  slLong: number;
  slShort: number;
  tpLong: number;
  tpShort: number;
  entry5mLong: number;
  entry5mShort: number;
  bias5m: "LONG" | "SHORT" | "NEUTRAL";
  pocPrice: number;
  smartBias: number;
}

interface StepFrame {
  t: number;
  nextT: number;
  dayKey: string;
  btcEfficiency24h: number;
  neutralRatio: number;
  evals: Record<string, CoinEval5m>;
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

function evalEnhanced(bars: RingBufferCandle[], retThresh: number, lookback: number, smartBias: number) {
  const kl = toKlines(bars);
  const res = runQuantumKineticFractal30(kl, {
    futureBarsCount: 30,
    isCrypto: true,
    lookbackHistory: lookback,
  });
  const total = res.matches.length;
  const bull = res.matches.filter((m) => m.actualReturnPct > 0.2).length;
  const bear = res.matches.filter((m) => m.actualReturnPct < -0.2).length;
  const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
  let expectedRet = dom?.expectedReturnPct ?? 0;
  expectedRet += smartBias * 0.8;

  let bias: "LONG" | "SHORT" | "NEUTRAL" = "NEUTRAL";
  if (!res.isLowConfidence && total >= 3) {
    if (expectedRet >= retThresh) bias = "LONG";
    else if (expectedRet <= -retThresh) bias = "SHORT";
  }

  const trueProb = total > 0 ? (Math.max(bull, bear) / total) * 100 : 0;
  return {
    bias,
    trueProb,
    atrNow: res.atrNow || kl[kl.length - 1].close * 0.015,
    bars: dom?.bars ?? [],
  };
}

function computeSmartFlow1h(slice1h: RingBufferCandle[]) {
  const kl = toKlines(slice1h);
  let smartBias = 0;
  const tachyon = calculateTachyonAnalytics(kl, "1h");
  if (tachyon?.whaleStatus?.action === "WHALE_ACCUMULATION") smartBias += 0.4;
  if (tachyon?.whaleStatus?.action === "WHALE_DISTRIBUTION") smartBias -= 0.4;
  if (tachyon?.absorptionStatus?.type === "BEAR_TRAP") smartBias += 0.4;
  if (tachyon?.absorptionStatus?.type === "BULL_TRAP") smartBias -= 0.4;

  const cvdArr = computeCVDHistorical(kl);
  const divs = detectTrueCvdDivergences(kl, cvdArr);
  for (let i = divs.length - 1; i >= Math.max(0, divs.length - 6); i--) {
    if (divs[i]) {
      smartBias += divs[i]!.type === "BULLISH" ? 0.3 : -0.3;
      break;
    }
  }
  const cvdUp = cvdArr.length >= 6 ? cvdArr[cvdArr.length - 1] > cvdArr[cvdArr.length - 6] : false;
  smartBias += cvdUp ? 0.15 : -0.15;
  const poc = computeQuickPOC(kl.slice(-60), 24).poc;
  return { smartBias, poc };
}

function sim5m(
  steps: StepFrame[],
  m5Map: Map<string, RingBufferCandle[]>,
  h1Map: Map<string, RingBufferCandle[]>,
  opts: {
    label: string;
    maxPerSector: number;
    maxOpen: number;
    baseRiskPct: number;
    lossStreakCutThreshold: number; // giảm nửa risk nếu thua liên tiếp >= N lệnh
    useEntry5mPullback: boolean;
    minProfitRToForecastExit: number;
  }
) {
  let equity = 10_000;
  let peak = 10_000;
  let maxDd = 0;
  let lossStreak = 0;

  const openPositions: Array<{
    symbol: string;
    sector: string;
    side: "LONG" | "SHORT";
    entryPrice: number;
    slPrice: number;
    tpPrice: number;
    slDist: number;
    qty: number;
  }> = [];
  const closed: Array<{ netPnl: number; reason: string }> = [];
  const dailyPnl = new Map<string, number>();

  const recordClose = (dayKey: string, netPnl: number, reason: string) => {
    equity += netPnl;
    dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
    closed.push({ netPnl, reason });
    if (netPnl > 0) lossStreak = 0;
    else lossStreak++;
  };

  for (const step of steps) {
    const { t, nextT, dayKey, btcEfficiency24h, neutralRatio, evals } = step;

    // 1. Đóng theo dự phóng 1H
    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      const ev = evals[pos.symbol];
      if (!ev) continue;
      const curPrice = ev.curPrice;
      const rawPnl =
        pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
      const rMult =
        pos.slDist > 0
          ? (pos.side === "LONG" ? curPrice - pos.entryPrice : pos.entryPrice - curPrice) / pos.slDist
          : 0;

      const flipped1h = ev.bias1h !== "NEUTRAL" && ev.bias1h !== pos.side && ev.trueProb1h >= 58;
      const flat1h = ev.bias1h === "NEUTRAL";
      const smartAgainst =
        (pos.side === "LONG" && ev.smartBias <= -0.4) || (pos.side === "SHORT" && ev.smartBias >= 0.4);

      const exitProfit = rMult >= opts.minProfitRToForecastExit && (flipped1h || flat1h || smartAgainst);
      const exitLoss = rMult < 0 && (flipped1h || smartAgainst);
      if (exitProfit || exitLoss) {
        const fee = (pos.entryPrice + curPrice) * pos.qty * TAKER_PLUS_SLIP;
        recordClose(dayKey, rawPnl - fee, exitProfit ? "FORECAST_PROFIT" : "FORECAST_CUT");
        openPositions.splice(i, 1);
      }
    }

    // 2. Chọn ứng viên P4
    const dayLoss = dailyPnl.get(dayKey) ?? 0;
    const killSwitch = dayLoss <= -(equity * 0.05);
    const regimeBlocked = btcEfficiency24h < 0.15 || neutralRatio > 0.75;
    const riskPct = lossStreak >= opts.lossStreakCutThreshold ? opts.baseRiskPct * 0.5 : opts.baseRiskPct;

    const watchPullback: Array<{
      ev: CoinEval5m;
      side: "LONG" | "SHORT";
      entryZone: number;
      sl: number;
      tp: number;
      lev: number;
    }> = [];

    if (!killSwitch && !regimeBlocked && openPositions.length < opts.maxOpen) {
      const cands: Array<{
        ev: CoinEval5m;
        side: "LONG" | "SHORT";
        entryZone: number;
        immediate: boolean;
        sl: number;
        tp: number;
        score: number;
      }> = [];

      for (const ev of Object.values(evals)) {
        if (openPositions.some((p) => p.symbol === ev.symbol)) continue;
        if (ev.bias1h === "NEUTRAL" || ev.trueProb1h < 58) continue;
        const side = ev.bias1h;
        if (ev.bias1d !== side) continue;
        if (side === "LONG" && (ev.rsVsBtc24h < 1.5 || ev.smartBias < 0.05)) continue;
        if (side === "SHORT" && (ev.rsVsBtc24h > -1.5 || ev.smartBias > -0.05)) continue;

        const entryZone =
          opts.useEntry5mPullback
            ? side === "LONG"
              ? ev.entry5mLong
              : ev.entry5mShort
            : ev.curPrice;
        const sl = side === "LONG" ? ev.slLong : ev.slShort;
        const tp = side === "LONG" ? ev.tpLong : ev.tpShort;
        const slDist = Math.abs(entryZone - sl);
        const reward = side === "LONG" ? tp - entryZone : entryZone - tp;
        if (slDist <= 0 || reward <= 0) continue;
        const rr = reward / slDist;
        if (rr < 1.5) continue;

        if (ev.pocPrice > 0) {
          if (side === "LONG" && entryZone < ev.pocPrice && ev.pocPrice - entryZone < slDist * 0.35) continue;
          if (side === "SHORT" && entryZone > ev.pocPrice && entryZone - ev.pocPrice < slDist * 0.35) continue;
        }

        const drift = Math.abs(ev.curPrice - entryZone) / entryZone;
        const immediate = !opts.useEntry5mPullback || (drift <= 0.005 && ev.bias5m === side);
        const score = rr * (ev.trueProb1h / 100) * (1 + Math.abs(ev.rsVsBtc24h) / 10);
        cands.push({ ev, side, entryZone, immediate, sl, tp, score });
      }

      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (openPositions.length >= opts.maxOpen) break;
        const sectorCount = openPositions.filter((p) => p.sector === c.ev.sector).length;
        if (sectorCount >= opts.maxPerSector) continue;

        const slDist = Math.abs(c.entryZone - c.sl);
        const slDistPct = (slDist / c.entryZone) * 100;
        let lev = Math.max(1, Math.min(20, Math.floor(100 / (slDistPct + 0.6))));
        while (lev > 1) {
          const liq = getLiquidation(c.entryZone, lev, c.side);
          const safe = c.side === "LONG" ? liq < c.sl * 0.995 : liq > c.sl * 1.005;
          if (safe) break;
          lev--;
        }

        if (c.immediate) {
          let qty = (equity * (riskPct / 100)) / slDist;
          const maxNotional = equity * 0.9 * lev;
          if (qty * c.entryZone > maxNotional) qty = maxNotional / c.entryZone;
          if (qty > 0) {
            openPositions.push({
              symbol: c.ev.symbol,
              sector: c.ev.sector,
              side: c.side,
              entryPrice: c.entryZone,
              slPrice: c.sl,
              tpPrice: c.tp,
              slDist,
              qty,
            });
          }
        } else {
          watchPullback.push({
            ev: c.ev,
            side: c.side,
            entryZone: c.entryZone,
            sl: c.sl,
            tp: c.tp,
            lev,
          });
        }
      }
    }

    // 3. Quét 12 nến 5M thực chiến trong (t, nextT]
    const bars5mMap = new Map<string, RingBufferCandle[]>();
    for (const sym of new Set([...openPositions.map((p) => p.symbol), ...watchPullback.map((w) => w.ev.symbol)])) {
      bars5mMap.set(
        sym,
        (m5Map.get(sym) ?? []).filter((b) => b.openTime > t && b.closeTime <= nextT)
      );
    }

    for (let mIdx = 0; mIdx < 12; mIdx++) {
      for (let i = openPositions.length - 1; i >= 0; i--) {
        const pos = openPositions[i];
        const b = bars5mMap.get(pos.symbol)?.[mIdx];
        if (!b) continue;
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;
        if (hitSl || hitTp) {
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const rawPnl =
            pos.side === "LONG" ? (exitPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - exitPrice) * pos.qty;
          const fee =
            pos.entryPrice * pos.qty * TAKER_PLUS_SLIP +
            exitPrice * pos.qty * (hitSl ? TAKER_PLUS_SLIP : MAKER_FEE);
          recordClose(dayKey, rawPnl - fee, hitSl ? "SL" : "TP");
          openPositions.splice(i, 1);
        }
      }

      if (!killSwitch && !regimeBlocked && openPositions.length < opts.maxOpen) {
        for (const w of watchPullback) {
          if (openPositions.length >= opts.maxOpen) break;
          if (openPositions.some((p) => p.symbol === w.ev.symbol)) continue;
          if (openPositions.filter((p) => p.sector === w.ev.sector).length >= opts.maxPerSector) continue;
          const b = bars5mMap.get(w.ev.symbol)?.[mIdx];
          if (!b) continue;
          const hitZone =
            w.side === "LONG"
              ? b.low <= w.entryZone * 1.003 && b.close > w.sl
              : b.high >= w.entryZone * 0.997 && b.close < w.sl;
          if (hitZone) {
            const slDist = Math.abs(w.entryZone - w.sl);
            let qty = (equity * (riskPct / 100)) / slDist;
            const maxNotional = equity * 0.9 * w.lev;
            if (qty * w.entryZone > maxNotional) qty = maxNotional / w.entryZone;
            if (qty > 0) {
              openPositions.push({
                symbol: w.ev.symbol,
                sector: w.ev.sector,
                side: w.side,
                entryPrice: w.entryZone,
                slPrice: w.sl,
                tpPrice: w.tp,
                slDist,
                qty,
              });
            }
          }
        }
      }
    }

    if (equity > peak) peak = equity;
    const dd = ((peak - equity) / peak) * 100;
    if (dd > maxDd) maxDd = dd;
  }

  for (const pos of openPositions) {
    const arr = h1Map.get(pos.symbol) ?? [];
    const last = arr[arr.length - 1]?.close ?? pos.entryPrice;
    const rawPnl = pos.side === "LONG" ? (last - pos.entryPrice) * pos.qty : (pos.entryPrice - last) * pos.qty;
    equity += rawPnl - (pos.entryPrice + last) * pos.qty * TAKER_PLUS_SLIP;
    closed.push({ netPnl: rawPnl, reason: "END" });
  }

  const wins = closed.filter((c) => c.netPnl > 0);
  const losses = closed.filter((c) => c.netPnl <= 0);
  const gw = wins.reduce((s, c) => s + c.netPnl, 0);
  const gl = Math.abs(losses.reduce((s, c) => s + c.netPnl, 0));
  const pf = gl > 0 ? gw / gl : gw > 0 ? 99 : 0;
  return {
    label: opts.label,
    equity,
    retPct: ((equity - 10_000) / 10_000) * 100,
    trades: closed.length,
    winrate: closed.length > 0 ? (wins.length / closed.length) * 100 : 0,
    pf,
    maxDd,
  };
}

async function main() {
  const cacheDir = path.join(process.cwd(), "scripts", ".research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json") && !f.startsWith("_"));
  const coins: CachedCoinFile[] = files.map((f) =>
    JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf-8"))
  );

  const h1Map = new Map<string, RingBufferCandle[]>();
  const m5Map = new Map<string, RingBufferCandle[]>();
  for (const c of coins) {
    h1Map.set(c.symbol, c.h1);
    m5Map.set(c.symbol, c.m5);
  }

  const btcH1 = h1Map.get("BTCUSDT") ?? coins[0].h1;
  const endIdx = btcH1.length - 1;
  const startIdx = Math.max(600, endIdx - 720); // Đủ 30 ngày gần nhất ở độ phân giải 1 GIỜ
  const stepsPath = path.join(cacheDir, "_confirm_30d_1h_5m_steps.json");

  let steps: StepFrame[] = [];
  if (fs.existsSync(stepsPath)) {
    console.log("1. Nap lai Confirm Steps 1H+5M 30 ngay tu cache...");
    steps = JSON.parse(fs.readFileSync(stepsPath, "utf-8"));
  } else {
    console.log("1. Tinh toan Confirm 40 ma x 30 ngay (buoc 1 GIO + Entry 5M)...");
    const ptr1d = new Map<string, number>();
    const ptr1h = new Map<string, number>();
    const ptr5m = new Map<string, number>();
    const cache1d = new Map<string, { barTime: number; bias: "LONG" | "SHORT" | "NEUTRAL" }>();

    for (let step = startIdx; step < endIdx; step += 1) {
      const t = btcH1[step].closeTime;
      const nextT = btcH1[Math.min(endIdx, step + 1)].closeTime;
      const dayKey = new Date(t).toISOString().slice(0, 10);
      if ((step - startIdx) % 144 === 0) {
        console.log(`   ... ${Math.round(((step - startIdx) / (endIdx - startIdx)) * 100)}%`);
      }

      let iBtc = ptr1h.get("BTCUSDT_REG") ?? 0;
      while (iBtc < btcH1.length && btcH1[iBtc].closeTime <= t) iBtc++;
      ptr1h.set("BTCUSDT_REG", iBtc);
      const btcSlice = btcH1.slice(Math.max(0, iBtc - 25), iBtc);
      let btcChg24 = 0;
      let btcEff = 0.5;
      if (btcSlice.length >= 25) {
        const p0 = btcSlice[0].close;
        const p1 = btcSlice[btcSlice.length - 1].close;
        btcChg24 = ((p1 - p0) / p0) * 100;
        let pathSum = 0;
        for (let k = 1; k < btcSlice.length; k++) pathSum += Math.abs(btcSlice[k].close - btcSlice[k - 1].close);
        btcEff = pathSum > 0 ? Math.abs(p1 - p0) / pathSum : 0;
      }

      const evals: Record<string, CoinEval5m> = {};
      let neutralCount = 0;

      for (const c of coins) {
        const sym = c.symbol;
        let i1d = ptr1d.get(sym) ?? 0;
        while (i1d < c.d1.length && c.d1[i1d].closeTime <= t) i1d++;
        ptr1d.set(sym, i1d);

        let i1h = ptr1h.get(sym) ?? 0;
        while (i1h < c.h1.length && c.h1[i1h].closeTime <= t) i1h++;
        ptr1h.set(sym, i1h);

        let i5m = ptr5m.get(sym) ?? 0;
        while (i5m < c.m5.length && c.m5[i5m].closeTime <= t) i5m++;
        ptr5m.set(sym, i5m);

        const slice1d = c.d1.slice(Math.max(0, i1d - 300), i1d);
        const slice1h = c.h1.slice(Math.max(0, i1h - 600), i1h);
        const slice5m = c.m5.slice(Math.max(0, i5m - 400), i5m);
        if (slice1d.length < 120 || slice1h.length < 250 || slice5m.length < 120) continue;

        const curPrice = slice5m[slice5m.length - 1].close;
        const p24 = slice1h[Math.max(0, slice1h.length - 25)].close;
        const chg24h = p24 > 0 ? ((curPrice - p24) / p24) * 100 : 0;
        const rsVsBtc24h = chg24h - btcChg24;
        const sf = computeSmartFlow1h(slice1h);

        const last1dTime = slice1d[slice1d.length - 1].openTime;
        let ana1d = cache1d.get(sym);
        if (!ana1d || ana1d.barTime !== last1dTime) {
          const f1d = evalEnhanced(slice1d, 1.5, 300, 0);
          ana1d = { barTime: last1dTime, bias: f1d.bias };
          cache1d.set(sym, ana1d);
        }

        const f1h = evalEnhanced(slice1h, 1.2, 600, sf.smartBias);
        if (f1h.bias === "NEUTRAL") neutralCount++;

        // Chỉ tính 5M cho mã đạt tiêu chuẩn P4 (tối ưu tốc độ)
        let entry5mLong = curPrice;
        let entry5mShort = curPrice;
        let bias5m: "LONG" | "SHORT" | "NEUTRAL" = "NEUTRAL";
        if (f1h.bias !== "NEUTRAL" && f1h.bias === ana1d.bias && Math.abs(rsVsBtc24h) >= 1.2) {
          const f5m = evalEnhanced(slice5m, 0.35, 400, 0);
          bias5m = f5m.bias;
          if (f5m.bars.length > 0) {
            const min5 = Math.min(...f5m.bars.map((b) => Math.min(b.open, b.close)));
            const max5 = Math.max(...f5m.bars.map((b) => Math.max(b.open, b.close)));
            if (min5 < curPrice && curPrice - min5 <= curPrice * 0.022) entry5mLong = min5;
            if (max5 > curPrice && max5 - curPrice <= curPrice * 0.022) entry5mShort = max5;
          }
        }

        const wicks = f1h.bars.map((b) => ({ low: b.low, high: b.high }));
        const bodies = f1h.bars.map((b) => ({ low: Math.min(b.open, b.close), high: Math.max(b.open, b.close) }));
        const minSlGap = Math.max(curPrice * 0.015, f1h.atrNow * 1.8);
        const maxSlGap = curPrice * 0.08;

        const rawSlLong = wicks.length > 0 ? Math.min(...wicks.map((w) => w.low)) - f1h.atrNow * 0.3 : curPrice * 0.96;
        const slLong = curPrice - Math.max(minSlGap, Math.min(maxSlGap, curPrice - rawSlLong));
        const tpLong = bodies.length > 0 ? Math.max(...bodies.map((b) => b.high)) : curPrice * 1.05;

        const rawSlShort = wicks.length > 0 ? Math.max(...wicks.map((w) => w.high)) + f1h.atrNow * 0.3 : curPrice * 1.04;
        const slShort = curPrice + Math.max(minSlGap, Math.min(maxSlGap, rawSlShort - curPrice));
        const tpShort = bodies.length > 0 ? Math.min(...bodies.map((b) => b.low)) : curPrice * 0.95;

        evals[sym] = {
          symbol: sym,
          sector: c.sector,
          curPrice,
          rsVsBtc24h,
          bias1d: ana1d.bias,
          bias1h: f1h.bias,
          trueProb1h: f1h.trueProb,
          atr1h: f1h.atrNow,
          slLong,
          slShort,
          tpLong,
          tpShort,
          entry5mLong,
          entry5mShort,
          bias5m,
          pocPrice: sf.poc,
          smartBias: sf.smartBias,
        };
      }

      const cnt = Object.keys(evals).length;
      steps.push({
        t,
        nextT,
        dayKey,
        btcEfficiency24h: btcEff,
        neutralRatio: cnt > 0 ? neutralCount / cnt : 1,
        evals,
      });
    }
    fs.writeFileSync(stepsPath, JSON.stringify(steps));
  }

  console.log("\n=== KIEM CHUNG DO PHAN GIAI CAO 1H + 5M (40 MA x 30 NGAY CUOI) ===");
  const variants = [
    { label: "C1: P4 Chuan (Market 1H, khong chan nganh)", maxPerSector: 99, maxOpen: 4, baseRiskPct: 2, lossStreakCutThreshold: 99, useEntry5mPullback: false, minProfitRToForecastExit: 0.25 },
    { label: "C2: P4 + Entry 5M Pullback (Khong chan nganh)", maxPerSector: 99, maxOpen: 4, baseRiskPct: 2, lossStreakCutThreshold: 99, useEntry5mPullback: true, minProfitRToForecastExit: 0.25 },
    { label: "C3: P4 + Entry 5M + Chong don nganh (Max 2/nganh)", maxPerSector: 2, maxOpen: 4, baseRiskPct: 2, lossStreakCutThreshold: 99, useEntry5mPullback: true, minProfitRToForecastExit: 0.25 },
    { label: "C4: P4 + Entry 5M + Max 1/nganh + Giam Risk khi thua 3 lenh", maxPerSector: 1, maxOpen: 4, baseRiskPct: 2, lossStreakCutThreshold: 3, useEntry5mPullback: true, minProfitRToForecastExit: 0.25 },
  ];

  for (const v of variants) {
    const r = sim5m(steps, m5Map, h1Map, v);
    console.log(
      `[${r.label}]\n  Von: $${r.equity.toFixed(2)} (${r.retPct >= 0 ? "+" : ""}${r.retPct.toFixed(2)}%) | Lenh: ${r.trades} | Win: ${r.winrate.toFixed(1)}% | PF: ${r.pf.toFixed(2)} | MaxDD: ${r.maxDd.toFixed(2)}%`
    );
  }
  console.log("====================================================================");
}

main().catch((err) => {
  console.error("CONFIRM ERROR:", err);
  process.exit(1);
});
