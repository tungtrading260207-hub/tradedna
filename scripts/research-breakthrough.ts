import fs from "node:fs";
import path from "node:path";
import { computeQuickPOC, runQuantumKineticFractal30 } from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import { getLiquidation } from "../src/core/orderRisk";
import { computeCVDHistorical, detectTrueCvdDivergences } from "../src/core/superIndicatorMath";
import { calculateTachyonAnalytics } from "../src/core/tachyon";
import type { RingBufferCandle } from "../electron/core/ringBuffer";
import type { CleanAssetItem } from "../electron/market/junkFilter";

interface CachedCoinFile {
  symbol: string;
  sector: string;
  asset: CleanAssetItem;
  d1: RingBufferCandle[];
  h1: RingBufferCandle[];
  m15: RingBufferCandle[];
  m5: RingBufferCandle[];
}

interface CoinEvalAtT {
  symbol: string;
  sector: string;
  curPrice: number;
  chg24h: number;
  rsVsBtc24h: number;
  bias1d: "LONG" | "SHORT" | "NEUTRAL";
  bias1h: "LONG" | "SHORT" | "NEUTRAL";
  trueProb1h: number;
  expectedRet1h: number;
  atr1h: number;
  slLong: number;
  slShort: number;
  tpLong: number;
  tpShort: number;
  pocPrice: number;
  smartBias: number; // [-1, +1] từ Whale + Absorption + CVD
  takerBuyPct1h: number;
}

interface StepFrame {
  t: number;
  nextT: number;
  dayKey: string;
  btcEfficiency24h: number;
  neutralRatio: number;
  evals: Map<string, CoinEvalAtT>;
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

function evalCoinForecast(bars: RingBufferCandle[], retThresh: number, lookback: number) {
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
  const expectedRet = dom?.expectedReturnPct ?? 0;

  let bias: "LONG" | "SHORT" | "NEUTRAL" = "NEUTRAL";
  if (!res.isLowConfidence && total >= 3) {
    if (expectedRet >= retThresh) bias = "LONG";
    else if (expectedRet <= -retThresh) bias = "SHORT";
  }

  const trueProb = total > 0 ? (Math.max(bull, bear) / total) * 100 : 0;
  return {
    bias,
    trueProb,
    expectedRet,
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

  const last6 = slice1h.slice(-6);
  let q = 0;
  let qb = 0;
  for (const b of last6) {
    if (b.quoteVolume && b.takerBuyQuoteVolume !== undefined) {
      q += b.quoteVolume;
      qb += b.takerBuyQuoteVolume;
    }
  }
  const takerBuyPct1h = q > 0 ? (qb / q) * 100 : 50;

  return { smartBias, poc, takerBuyPct1h };
}

interface SimPos {
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tpPrice: number;
  slDist: number;
  qty: number;
  leverage: number;
  entryTime: number;
}

function runStrategy(
  name: string,
  steps: StepFrame[],
  m15Map: Map<string, RingBufferCandle[]>,
  h1Map: Map<string, RingBufferCandle[]>,
  endTimeMs: number,
  opts: {
    require1dAlign: boolean;
    requireRsVsBtc: boolean;
    requireRegimeShield: boolean;
    requireSmartFlowAlign: boolean;
    minProb1h: number;
    minRR: number;
    minProfitRToForecastExit: number;
  }
) {
  let equity = 10_000;
  let peak = 10_000;
  let maxDd = 0;
  const openPositions: SimPos[] = [];
  const closed: Array<{ netPnl: number; reason: string; side: "LONG" | "SHORT"; symbol: string }> = [];
  const dailyPnl = new Map<string, number>();

  for (const step of steps) {
    const { t, nextT, dayKey, btcEfficiency24h, neutralRatio, evals } = step;

    // 1. Đóng lệnh theo dự phóng
    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      const ev = evals.get(pos.symbol);
      if (!ev) continue;

      const curPrice = ev.curPrice;
      const rawPnl =
        pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
      const rMultiple = pos.slDist > 0 ? (pos.side === "LONG" ? curPrice - pos.entryPrice : pos.entryPrice - curPrice) / pos.slDist : 0;

      const flipped1h = ev.bias1h !== "NEUTRAL" && ev.bias1h !== pos.side && ev.trueProb1h >= 60;
      const flat1h = ev.bias1h === "NEUTRAL";
      const smartAgainst =
        (pos.side === "LONG" && ev.smartBias <= -0.45) || (pos.side === "SHORT" && ev.smartBias >= 0.45);

      const shouldExitProfit = rMultiple >= opts.minProfitRToForecastExit && (flipped1h || flat1h || smartAgainst);
      const shouldExitLoss = rMultiple < 0 && (flipped1h || smartAgainst);

      if (shouldExitProfit || shouldExitLoss) {
        const fee = (pos.entryPrice + curPrice) * pos.qty * TAKER_PLUS_SLIP;
        const netPnl = rawPnl - fee;
        equity += netPnl;
        dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
        closed.push({
          netPnl,
          reason: shouldExitProfit ? "FORECAST_PROFIT_EXIT" : "FORECAST_EARLY_CUT",
          side: pos.side,
          symbol: pos.symbol,
        });
        openPositions.splice(i, 1);
      }
    }

    // 2. Kiểm tra điều kiện mở lệnh mới
    const dayLoss = dailyPnl.get(dayKey) ?? 0;
    const killSwitch = dayLoss <= -(equity * 0.06);
    const regimeBlocked = opts.requireRegimeShield && (btcEfficiency24h < 0.22 || neutralRatio > 0.65);

    if (!killSwitch && !regimeBlocked && openPositions.length < 5) {
      const cands: Array<{ ev: CoinEvalAtT; side: "LONG" | "SHORT"; sl: number; tp: number; rr: number; score: number }> = [];

      for (const ev of evals.values()) {
        if (openPositions.some((p) => p.symbol === ev.symbol)) continue;
        if (ev.bias1h === "NEUTRAL" || ev.trueProb1h < opts.minProb1h) continue;
        const side = ev.bias1h;

        if (opts.require1dAlign && ev.bias1d !== side) continue;
        if (opts.requireRsVsBtc) {
          if (side === "LONG" && ev.rsVsBtc24h < 0.8) continue;
          if (side === "SHORT" && ev.rsVsBtc24h > -0.8) continue;
        }
        if (opts.requireSmartFlowAlign) {
          if (side === "LONG" && (ev.smartBias < 0.1 || ev.takerBuyPct1h < 50)) continue;
          if (side === "SHORT" && (ev.smartBias > -0.1 || ev.takerBuyPct1h > 50)) continue;
        }

        const sl = side === "LONG" ? ev.slLong : ev.slShort;
        const tp = side === "LONG" ? ev.tpLong : ev.tpShort;
        const slDist = Math.abs(ev.curPrice - sl);
        const reward = side === "LONG" ? tp - ev.curPrice : ev.curPrice - tp;
        if (slDist <= 0 || reward <= 0) continue;
        const rr = reward / slDist;
        if (rr < opts.minRR) continue;

        // Lá chắn POC
        if (ev.pocPrice > 0) {
          if (side === "LONG" && ev.curPrice < ev.pocPrice && ev.pocPrice - ev.curPrice < slDist * 0.35) continue;
          if (side === "SHORT" && ev.curPrice > ev.pocPrice && ev.curPrice - ev.pocPrice < slDist * 0.35) continue;
        }

        const score = rr * (ev.trueProb1h / 100) * (1 + Math.abs(ev.rsVsBtc24h) / 10);
        cands.push({ ev, side, sl, tp, rr, score });
      }

      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (openPositions.length >= 5) break;
        const entryPrice = c.ev.curPrice;
        const slDist = Math.abs(entryPrice - c.sl);
        const slDistPct = (slDist / entryPrice) * 100;
        let lev = Math.max(1, Math.min(20, Math.floor(100 / (slDistPct + 0.6))));
        while (lev > 1) {
          const liq = getLiquidation(entryPrice, lev, c.side);
          const safe = c.side === "LONG" ? liq < c.sl * 0.995 : liq > c.sl * 1.005;
          if (safe) break;
          lev--;
        }
        let qty = (equity * 0.02) / slDist;
        const maxNotional = equity * 0.9 * lev;
        if (qty * entryPrice > maxNotional) qty = maxNotional / entryPrice;
        if (qty <= 0) continue;

        openPositions.push({
          symbol: c.ev.symbol,
          side: c.side,
          entryPrice,
          slPrice: c.sl,
          tpPrice: c.tp,
          slDist,
          qty,
          leverage: lev,
          entryTime: t,
        });
      }
    }

    // 3. Quét nến 15M trong (t, nextT] (Worst-case SL trước TP)
    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      const bars = (m15Map.get(pos.symbol) ?? []).filter((b) => b.openTime > t && b.closeTime <= nextT);
      for (const b of bars) {
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;
        if (hitSl || hitTp) {
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const rawPnl =
            pos.side === "LONG" ? (exitPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - exitPrice) * pos.qty;
          const fee = pos.entryPrice * pos.qty * TAKER_PLUS_SLIP + exitPrice * pos.qty * (hitSl ? TAKER_PLUS_SLIP : MAKER_FEE);
          const netPnl = rawPnl - fee;
          equity += netPnl;
          dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
          closed.push({
            netPnl,
            reason: hitSl ? "STOP_LOSS" : "TAKE_PROFIT",
            side: pos.side,
            symbol: pos.symbol,
          });
          openPositions.splice(i, 1);
          break;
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
    const netPnl = rawPnl - (pos.entryPrice + last) * pos.qty * TAKER_PLUS_SLIP;
    equity += netPnl;
    closed.push({ netPnl, reason: "END_MARK", side: pos.side, symbol: pos.symbol });
  }

  const wins = closed.filter((c) => c.netPnl > 0);
  const losses = closed.filter((c) => c.netPnl <= 0);
  const gw = wins.reduce((s, c) => s + c.netPnl, 0);
  const gl = Math.abs(losses.reduce((s, c) => s + c.netPnl, 0));
  const pf = gl > 0 ? gw / gl : gw > 0 ? 99 : 0;
  const reasons: Record<string, number> = {};
  for (const c of closed) reasons[c.reason] = (reasons[c.reason] ?? 0) + 1;

  return {
    name,
    equity,
    retPct: ((equity - 10_000) / 10_000) * 100,
    trades: closed.length,
    winrate: closed.length > 0 ? (wins.length / closed.length) * 100 : 0,
    pf,
    maxDd,
    reasons,
  };
}

async function main() {
  const cacheDir = path.join(process.cwd(), "scripts", ".research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json") && f !== "_meta.json");
  console.log(`1. Nap du lieu cache cua ${files.length} ma (90 ngay)...`);

  const coins: CachedCoinFile[] = files.map((f) =>
    JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf-8"))
  );

  const d1Map = new Map<string, RingBufferCandle[]>();
  const h1Map = new Map<string, RingBufferCandle[]>();
  const m15Map = new Map<string, RingBufferCandle[]>();
  for (const c of coins) {
    d1Map.set(c.symbol, c.d1);
    h1Map.set(c.symbol, c.h1);
    m15Map.set(c.symbol, c.m15);
  }

  const btcH1 = h1Map.get("BTCUSDT") ?? coins[0].h1;
  const endIdx = btcH1.length - 1;
  // Chạy đủ 90 ngày gần nhất (2160 giờ), bước 3 giờ = 720 mốc Walk-Forward trên toàn bộ 40 mã
  const startIdx = Math.max(400, endIdx - 2160);
  console.log(
    `2. Tien tinh toan Walk-Forward 40 ma x 90 ngay (${new Date(btcH1[startIdx].closeTime).toISOString()} -> ${new Date(btcH1[endIdx].closeTime).toISOString()})...`
  );

  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const cache1d = new Map<string, { barTime: number; bias: "LONG" | "SHORT" | "NEUTRAL" }>();
  const steps: StepFrame[] = [];

  for (let step = startIdx; step < endIdx; step += 3) {
    const t = btcH1[step].closeTime;
    const nextT = btcH1[Math.min(endIdx, step + 3)].closeTime;
    const dayKey = new Date(t).toISOString().slice(0, 10);

    if ((step - startIdx) % 360 === 0) {
      const pct = Math.round(((step - startIdx) / (endIdx - startIdx)) * 100);
      console.log(`   ... Tien do tinh toan 40 ma x 90 ngay: ${pct}%`);
    }

    // BTC 24h change & Efficiency (tính độ thẳng của sóng thị trường)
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
      for (let k = 1; k < btcSlice.length; k++) {
        pathSum += Math.abs(btcSlice[k].close - btcSlice[k - 1].close);
      }
      btcEff = pathSum > 0 ? Math.abs(p1 - p0) / pathSum : 0;
    }

    const evals = new Map<string, CoinEvalAtT>();
    let neutralCount = 0;

    for (const c of coins) {
      const sym = c.symbol;
      const arr1d = c.d1;
      const arr1h = c.h1;

      let i1d = ptr1d.get(sym) ?? 0;
      while (i1d < arr1d.length && arr1d[i1d].closeTime <= t) i1d++;
      ptr1d.set(sym, i1d);

      let i1h = ptr1h.get(sym) ?? 0;
      while (i1h < arr1h.length && arr1h[i1h].closeTime <= t) i1h++;
      ptr1h.set(sym, i1h);

      const slice1d = arr1d.slice(Math.max(0, i1d - 300), i1d);
      const slice1h = arr1h.slice(Math.max(0, i1h - 600), i1h);
      if (slice1d.length < 120 || slice1h.length < 250) continue;

      const curPrice = slice1h[slice1h.length - 1].close;
      const p24 = slice1h[Math.max(0, slice1h.length - 25)].close;
      const chg24h = p24 > 0 ? ((curPrice - p24) / p24) * 100 : 0;

      const last1dTime = slice1d[slice1d.length - 1].openTime;
      let ana1d = cache1d.get(sym);
      if (!ana1d || ana1d.barTime !== last1dTime) {
        const f1d = evalCoinForecast(slice1d, 1.5, 300);
        ana1d = { barTime: last1dTime, bias: f1d.bias };
        cache1d.set(sym, ana1d);
      }

      const f1h = evalCoinForecast(slice1h, 1.2, 600);
      if (f1h.bias === "NEUTRAL") neutralCount++;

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

      const sf = computeSmartFlow1h(slice1h);

      evals.set(sym, {
        symbol: sym,
        sector: c.sector,
        curPrice,
        chg24h,
        rsVsBtc24h: chg24h - btcChg24,
        bias1d: ana1d.bias,
        bias1h: f1h.bias,
        trueProb1h: f1h.trueProb,
        expectedRet1h: f1h.expectedRet,
        atr1h: f1h.atrNow,
        slLong,
        slShort,
        tpLong,
        tpShort,
        pocPrice: sf.poc,
        smartBias: sf.smartBias,
        takerBuyPct1h: sf.takerBuyPct1h,
      });
    }

    steps.push({
      t,
      nextT,
      dayKey,
      btcEfficiency24h: btcEff,
      neutralRatio: evals.size > 0 ? neutralCount / evals.size : 1,
      evals,
    });
  }

  console.log("3. Chay doi chieu 5 chien luoc tren 40 ma x 90 ngay...");
  const configs = [
    {
      name: "S0_CURRENT_40M (Khong loc them)",
      opts: {
        require1dAlign: false,
        requireRsVsBtc: false,
        requireRegimeShield: false,
        requireSmartFlowAlign: false,
        minProb1h: 55,
        minRR: 1.2,
        minProfitRToForecastExit: 0.05,
      },
    },
    {
      name: "S1_SECTOR_RS_LEADER (Danh ma manh hon BTC)",
      opts: {
        require1dAlign: true,
        requireRsVsBtc: true,
        requireRegimeShield: false,
        requireSmartFlowAlign: false,
        minProb1h: 60,
        minRR: 1.5,
        minProfitRToForecastExit: 0.5,
      },
    },
    {
      name: "S2_REGIME_SHIELD (Dung ngoai mua di ngang)",
      opts: {
        require1dAlign: true,
        requireRsVsBtc: false,
        requireRegimeShield: true,
        requireSmartFlowAlign: false,
        minProb1h: 60,
        minRR: 1.5,
        minProfitRToForecastExit: 0.6,
      },
    },
    {
      name: "S3_CONFLUENCE_SMART_FLOW (Du phong + Ca map/CVD + >=0.8R)",
      opts: {
        require1dAlign: true,
        requireRsVsBtc: false,
        requireRegimeShield: false,
        requireSmartFlowAlign: true,
        minProb1h: 62.5,
        minRR: 1.6,
        minProfitRToForecastExit: 0.8,
      },
    },
    {
      name: "S4_BREAKTHROUGH_HYBRID (Tong hop S1+S2+S3)",
      opts: {
        require1dAlign: true,
        requireRsVsBtc: true,
        requireRegimeShield: true,
        requireSmartFlowAlign: true,
        minProb1h: 62.5,
        minRR: 1.6,
        minProfitRToForecastExit: 0.8,
      },
    },
  ];

  const endTimeMs = btcH1[endIdx].closeTime;
  console.log("\n==================== KET QUA NGHIEN CUU DOT PHA: 40 MA x 90 NGAY ====================");
  for (const cfg of configs) {
    const r = runStrategy(cfg.name, steps, m15Map, h1Map, endTimeMs, cfg.opts);
    console.log(`\n[${r.name}]`);
    console.log(
      `  Von cuoi: $${r.equity.toFixed(2)} (${r.retPct >= 0 ? "+" : ""}${r.retPct.toFixed(2)}%) | Lenh: ${r.trades} | Winrate: ${r.winrate.toFixed(1)}% | PF: ${r.pf.toFixed(2)} | MaxDD: ${r.maxDd.toFixed(2)}%`
    );
    console.log(`  Ly do dong:`, r.reasons);
  }
  console.log("=======================================================================================");
}

main().catch((err) => {
  console.error("RESEARCH ERROR:", err);
  process.exit(1);
});
