import fs from "node:fs";
import path from "node:path";
import { runQuantumKineticFractal30 } from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import type { RingBufferCandle } from "../electron/core/ringBuffer";

interface CachedAssetFile {
  symbol: string;
  sector: string;
  d1: RingBufferCandle[];
  h1: RingBufferCandle[];
  m5: RingBufferCandle[];
}

function toKlines(bars: RingBufferCandle[]): Kline[] {
  return bars.map((b) => ({
    openTime: b.openTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
    closeTime: b.closeTime, quoteVolume: b.quoteVolume, tradesCount: b.tradesCount,
    takerBuyVolume: b.takerBuyVolume, takerBuyQuoteVolume: b.takerBuyQuoteVolume,
  }));
}

function calcEmaLast(closes: number[], period: number): number {
  if (closes.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = closes[0]!;
  for (let i = 1; i < closes.length; i++) ema = closes[i]! * k + ema * (1 - k);
  return ema;
}

interface SignalSnap {
  symbol: string;
  sector: string;
  side: "LONG" | "SHORT";
  entry: number;
  sl: number;
  tp3: number;
  isSuper: boolean;
  prob: number;
  rr: number;
  rsVsBtc24h: number;
}

interface HourStep {
  t: number;
  timeFrac: number;
  btcEff24h: number;
  btcChg24h: number;
  neutralRatio: number;
  bars1h: Map<string, RingBufferCandle>;
  signals: SignalSnap[];
  fcDirMap: Map<string, { dir: "LONG" | "SHORT" | "NEUTRAL" }>;
}

function precomputeSteps(assets: CachedAssetFile[], btcAsset: CachedAssetFile | undefined): HourStep[] {
  const refBars = (btcAsset ?? assets[0]).h1;
  const startIdx = Math.max(360, refBars.length - 1900);
  const endIdx = refBars.length - 2;
  const span = Math.max(1, endIdx - startIdx);

  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  for (const a of assets) { ptr1d.set(a.symbol, 0); ptr1h.set(a.symbol, 0); }

  const steps: HourStep[] = [];
  for (let idx = startIdx; idx <= endIdx; idx += 8) {
    const t = refBars[idx]!.closeTime;
    let btcEff24h = 0.5;
    let btcChg24h = 0;

    if (btcAsset) {
      let bi = ptr1h.get(btcAsset.symbol) ?? 0;
      while (bi < btcAsset.h1.length && btcAsset.h1[bi]!.closeTime <= t) bi++;
      ptr1h.set(btcAsset.symbol, bi);
      if (bi >= 25) {
        const b25 = btcAsset.h1.slice(bi - 25, bi);
        let pSum = 0;
        for (let k = 1; k < b25.length; k++) pSum += Math.abs(b25[k]!.close - b25[k - 1]!.close);
        btcEff24h = pSum > 0 ? Math.abs(b25[b25.length - 1]!.close - b25[0]!.close) / pSum : 0;
        const p0 = b25[0]!.close;
        const p1 = b25[b25.length - 1]!.close;
        btcChg24h = p0 > 0 ? ((p1 - p0) / p0) * 100 : 0;
      }
    }

    const bars1h = new Map<string, RingBufferCandle>();
    const signals: SignalSnap[] = [];
    const fcDirMap = new Map<string, { dir: "LONG" | "SHORT" | "NEUTRAL" }>();
    let evalCount = 0;
    let neutralCount = 0;

    for (const a of assets) {
      let i1d = ptr1d.get(a.symbol) ?? 0;
      while (i1d < a.d1.length && a.d1[i1d]!.closeTime <= t) i1d++;
      ptr1d.set(a.symbol, i1d);

      let i1h = ptr1h.get(a.symbol) ?? 0;
      while (i1h < a.h1.length && a.h1[i1h]!.closeTime <= t) i1h++;
      ptr1h.set(a.symbol, i1h);

      if (i1h < 360 || i1d < 50) continue;
      const curBar = a.h1[i1h - 1]!;
      bars1h.set(a.symbol, curBar);

      const h1Slice = toKlines(a.h1.slice(Math.max(0, i1h - 360), i1h));
      const d1Slice = toKlines(a.d1.slice(0, i1d));

      const res = runQuantumKineticFractal30(h1Slice, {
        futureBarsCount: 30,
        isCrypto: true,
        timeframe: "1h",
        htfBars: d1Slice,
        cacheKey: `${a.symbol}:step3`,
        lookbackHistory: h1Slice.length,
      });

      const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
      if (!dom || dom.bars.length < 30) continue;
      evalCount++;

      const dir: "LONG" | "SHORT" | "NEUTRAL" =
        res.isLowConfidence || Math.abs(dom.expectedReturnPct) < 1.2
          ? "NEUTRAL"
          : dom.expectedReturnPct > 0
          ? "LONG"
          : "SHORT";
      if (dir === "NEUTRAL") neutralCount++;
      fcDirMap.set(a.symbol, { dir });

      if (dir === "NEUTRAL") continue;
      const consensus = res.consensusRatio ?? 0;
      if (consensus < 0.72 || dom.probability < 75) continue;

      const dCloses = d1Slice.map((b) => b.close);
      const ema20d = calcEmaLast(dCloses, 20);
      const dLast = dCloses[dCloses.length - 1]!;
      if (!(dir === "LONG" ? dLast >= ema20d : dLast <= ema20d)) continue;

      const curP = curBar.close;
      const p24 = a.h1[Math.max(0, i1h - 25)]!.close;
      const chg24 = p24 > 0 ? ((curP - p24) / p24) * 100 : 0;
      const rsVsBtc24h = chg24 - btcChg24h;

      const isLong = dir === "LONG";
      const highs = dom.bars.map((b) => b.high);
      const lows = dom.bars.map((b) => b.low);
      const bodyHighs = dom.bars.map((b) => Math.max(b.open, b.close));
      const bodyLows = dom.bars.map((b) => Math.min(b.open, b.close));

      let sl = isLong ? Math.min(...lows) * 0.992 : Math.max(...highs) * 1.008;
      sl = isLong ? Math.min(curP * 0.985, Math.max(curP * 0.92, sl)) : Math.max(curP * 1.015, Math.min(curP * 1.08, sl));

      const tp3 = isLong ? Math.max(...bodyHighs) : Math.min(...bodyLows);
      const slDist = Math.abs(curP - sl);
      const reward = isLong ? tp3 - curP : curP - tp3;
      if (slDist <= 0 || reward <= 0) continue;
      const rr = reward / slDist;
      if (rr < 1.3) continue;

      const isSuper = Boolean(res.isTripleWaveAligned) && consensus >= 0.75 && dom.probability >= 78;
      signals.push({ symbol: a.symbol, sector: a.sector || "OTHER", side: dir, entry: curP, sl, tp3, isSuper, prob: dom.probability, rr, rsVsBtc24h });
    }

    signals.sort((x, y) => (Number(y.isSuper) - Number(x.isSuper)) || (y.rr * y.prob - x.rr * x.prob));
    steps.push({
      t,
      timeFrac: (idx - startIdx) / span,
      btcEff24h,
      btcChg24h,
      neutralRatio: evalCount > 0 ? neutralCount / evalCount : 0,
      bars1h,
      signals,
      fcDirMap,
    });
  }
  return steps;
}

function runRegimeTest(
  steps: HourStep[],
  label: string,
  regimePolicy: "NONE" | "LOCK_BTC_SIDEWAY" | "LOCK_OLD_BOTH" | "FLEX_SUPER_OR_RS" | "LOCK_SHOCK_OPPOSITE"
) {
  let equity = 10_000;
  let peak = equity;
  let maxDd = 0;
  const FEE_R_COST = 0.04;

  const openPos: Array<{ symbol: string; sector: string; side: "LONG" | "SHORT"; entry: number; sl: number; tp: number; riskUsd: number; timeFrac: number }> = [];
  const closed: Array<{ pnl: number; timeFrac: number }> = [];
  const cooldownUntil = new Map<string, number>();
  let blockedTicks = 0;

  for (const st of steps) {
    for (let p = openPos.length - 1; p >= 0; p--) {
      const pos = openPos[p]!;
      const bar = st.bars1h.get(pos.symbol);
      if (!bar) continue;
      const origDist = Math.abs(pos.entry - pos.sl);
      if (origDist <= 0) { openPos.splice(p, 1); continue; }

      const hitSl = pos.side === "LONG" ? bar.low <= pos.sl : bar.high >= pos.sl;
      if (hitSl) {
        const pnl = -pos.riskUsd * (1 + FEE_R_COST);
        equity += pnl;
        closed.push({ pnl, timeFrac: pos.timeFrac });
        cooldownUntil.set(pos.symbol, st.t + 6 * 3600_000);
        openPos.splice(p, 1);
        continue;
      }

      const hitTp = pos.side === "LONG" ? bar.high >= pos.tp : bar.low <= pos.tp;
      if (hitTp) {
        const rTp = Math.abs(pos.tp - pos.entry) / origDist;
        const pnl = pos.riskUsd * (rTp - FEE_R_COST);
        equity += pnl;
        closed.push({ pnl, timeFrac: pos.timeFrac });
        openPos.splice(p, 1);
        continue;
      }

      const fc = st.fcDirMap.get(pos.symbol);
      if (fc) {
        const rNow = (pos.side === "LONG" ? bar.close - pos.entry : pos.entry - bar.close) / origDist;
        const isOpp = fc.dir !== "NEUTRAL" && fc.dir !== pos.side;
        if (isOpp || (rNow <= -0.45 && fc.dir === "NEUTRAL") || (rNow >= 0.35 && fc.dir === "NEUTRAL")) {
          const pnl = pos.riskUsd * (rNow - FEE_R_COST);
          equity += pnl;
          closed.push({ pnl, timeFrac: pos.timeFrac });
          if (pnl < 0) cooldownUntil.set(pos.symbol, st.t + 6 * 3600_000);
          openPos.splice(p, 1);
          continue;
        }
      }
    }

    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    const btcSideway = st.btcEff24h < 0.15;
    if (regimePolicy === "LOCK_BTC_SIDEWAY" && btcSideway) { blockedTicks++; continue; }
    if (regimePolicy === "LOCK_OLD_BOTH" && (btcSideway || st.neutralRatio > 0.75)) { blockedTicks++; continue; }

    const activeSectors = new Set(openPos.map((o) => o.sector));
    for (const sig of st.signals) {
      if (openPos.length >= 5) break;
      if (regimePolicy === "FLEX_SUPER_OR_RS" && btcSideway && !sig.isSuper && Math.abs(sig.rsVsBtc24h) < 2.5) continue;
      if (regimePolicy === "LOCK_SHOCK_OPPOSITE") {
        if (st.btcChg24h >= 5.0 && sig.side === "SHORT") continue;
        if (st.btcChg24h <= -5.0 && sig.side === "LONG") continue;
      }
      if (openPos.some((o) => o.symbol === sig.symbol)) continue;
      if (activeSectors.has(sig.sector)) continue;
      if ((cooldownUntil.get(sig.symbol) ?? 0) > st.t) continue;

      const riskPct = sig.isSuper ? 0.03 : 0.02;
      openPos.push({
        symbol: sig.symbol, sector: sig.sector, side: sig.side, entry: sig.entry, sl: sig.sl, tp: sig.tp3,
        riskUsd: 10_000 * riskPct, timeFrac: st.timeFrac,
      });
      activeSectors.add(sig.sector);
    }
  }

  const wins = closed.filter((c) => c.pnl > 0);
  const losses = closed.filter((c) => c.pnl <= 0);
  const gw = wins.reduce((s, c) => s + c.pnl, 0);
  const gl = Math.abs(losses.reduce((s, c) => s + c.pnl, 0));
  const pf = gl > 0 ? gw / gl : gw > 0 ? 99 : 0;
  const winrate = closed.length > 0 ? (wins.length / closed.length) * 100 : 0;
  const netPct = ((equity - 10_000) / 10_000) * 100;
  console.log(
    `${label.padEnd(45)} | Lệnh=${String(closed.length).padStart(3)} (W:${wins.length}/L:${losses.length}, Win=${winrate.toFixed(1)}%) | Lãi=${netPct >= 0 ? "+" : ""}${netPct.toFixed(2)}% | PF=${pf.toFixed(2)} | DD=${maxDd.toFixed(2)}% | Khóa=${blockedTicks}`
  );
}

function main() {
  const cacheDir = path.resolve("scripts/.research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
  const assets: CachedAssetFile[] = [];
  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf8")) as CachedAssetFile;
      if (raw.d1?.length >= 120 && raw.h1?.length >= 600) assets.push(raw);
    } catch {}
  }
  const btc = assets.find((a) => a.symbol === "BTCUSDT");
  console.log(`=== BƯỚC 3: KIỂM THỬ KHÓA THỊ TRƯỜNG TRÊN NỀN LÕI BƯỚC 1 + Q8 (ĐÁNH ĐỀU KHÔNG LÃI KÉP) ===`);
  const steps = precomputeSteps(assets, btc);
  runRegimeTest(steps, "K0. Không khóa thị trường (Mở hoàn toàn)", "NONE");
  runRegimeTest(steps, "K1. Khóa cứng khi BTC đi ngang (Eff < 0.15)", "LOCK_BTC_SIDEWAY");
  runRegimeTest(steps, "K2. Khóa thô cũ (BTC sideway | >75% Neutral)", "LOCK_OLD_BOTH");
  runRegimeTest(steps, "K3. Khóa linh hoạt (Sideway chỉ đánh Siêu/RS)", "FLEX_SUPER_OR_RS");
  runRegimeTest(steps, "K4. Khóa đánh ngược khi BTC sốc >= 5%/24h", "LOCK_SHOCK_OPPOSITE");
}

main();
