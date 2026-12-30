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
  tp1: number;
  tp2: number;
  tp3: number;
  isSuper: boolean;
  prob: number;
  rr: number;
}

interface HourStep {
  t: number;
  timeFrac: number;
  bars1h: Map<string, RingBufferCandle>;
  signals: SignalSnap[];
  fcDirMap: Map<string, { dir: "LONG" | "SHORT" | "NEUTRAL"; prob: number }>;
}

function precomputeStep1Signals(assets: CachedAssetFile[], btcAsset: CachedAssetFile | undefined): HourStep[] {
  const refBars = (btcAsset ?? assets[0]).h1;
  const startIdx = Math.max(360, refBars.length - 1900); // ~80 ngày
  const endIdx = refBars.length - 2;
  const span = Math.max(1, endIdx - startIdx);

  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  for (const a of assets) { ptr1d.set(a.symbol, 0); ptr1h.set(a.symbol, 0); }

  const steps: HourStep[] = [];
  // Bước nhảy 8h khi tính lại DTW (chạy ~70s cho 30 mã x 80 ngày), kiểm tra SL/TP từng nến 1h
  for (let idx = startIdx; idx <= endIdx; idx += 8) {
    const t = refBars[idx]!.closeTime;
    const bars1h = new Map<string, RingBufferCandle>();
    const signals: SignalSnap[] = [];
    const fcDirMap = new Map<string, { dir: "LONG" | "SHORT" | "NEUTRAL"; prob: number }>();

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
        cacheKey: `${a.symbol}:step2`,
        lookbackHistory: h1Slice.length,
      });

      const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
      if (!dom || dom.bars.length < 30) continue;

      const dir: "LONG" | "SHORT" | "NEUTRAL" =
        res.isLowConfidence || Math.abs(dom.expectedReturnPct) < 1.2
          ? "NEUTRAL"
          : dom.expectedReturnPct > 0
          ? "LONG"
          : "SHORT";

      fcDirMap.set(a.symbol, { dir, prob: dom.probability });

      if (dir === "NEUTRAL") continue;
      const consensus = res.consensusRatio ?? 0;
      if (consensus < 0.72 || dom.probability < 75) continue;

      // Kiểm tra thuận chiều khung Ngày (Close vs EMA20 của 1D - 0% lookahead)
      const dCloses = d1Slice.map((b) => b.close);
      const ema20d = calcEmaLast(dCloses, 20);
      const dLast = dCloses[dCloses.length - 1]!;
      const htfOk = dir === "LONG" ? dLast >= ema20d : dLast <= ema20d;
      if (!htfOk) continue;

      const curP = curBar.close;
      const isLong = dir === "LONG";
      const highs = dom.bars.map((b) => b.high);
      const lows = dom.bars.map((b) => b.low);
      const bodyHighs = dom.bars.map((b) => Math.max(b.open, b.close));
      const bodyLows = dom.bars.map((b) => Math.min(b.open, b.close));

      let sl = isLong ? Math.min(...lows) * 0.992 : Math.max(...highs) * 1.008;
      sl = isLong
        ? Math.min(curP * 0.985, Math.max(curP * 0.92, sl))
        : Math.max(curP * 1.015, Math.min(curP * 1.08, sl));

      const tp3 = isLong ? Math.max(...bodyHighs) : Math.min(...bodyLows);
      const slDist = Math.abs(curP - sl);
      const reward = isLong ? tp3 - curP : curP - tp3;
      if (slDist <= 0 || reward <= 0) continue;
      const rr = reward / slDist;
      if (rr < 1.3) continue;

      const tp1 = isLong ? curP + reward * 0.38 : curP - reward * 0.38;
      const tp2 = isLong ? curP + reward * 0.68 : curP - reward * 0.68;
      const isSuper = Boolean(res.isTripleWaveAligned) && consensus >= 0.75 && dom.probability >= 78;

      signals.push({ symbol: a.symbol, sector: a.sector || "OTHER", side: dir, entry: curP, sl, tp1, tp2, tp3, isSuper, prob: dom.probability, rr });
    }

    signals.sort((x, y) => (Number(y.isSuper) - Number(x.isSuper)) || (y.rr * y.prob - x.rr * x.prob));
    steps.push({ t, timeFrac: (idx - startIdx) / span, bars1h, signals, fcDirMap });
  }
  return steps;
}

interface MgmtOpts {
  label: string;
  tpTarget: "TP1" | "TP2" | "TP3";
  earlyCutR: number | null; // e.g. -0.45
  flatExitR: number | null; // e.g. 0.35
  breakevenAtR: number | null; // e.g. 0.7
  partialTp1?: boolean;
  superRiskBoost?: boolean;
  riskMode: "FIXED_200" | "CAPPED_20K";
}

function runMgmtBacktest(steps: HourStep[], opts: MgmtOpts) {
  let equity = 10_000;
  let peak = equity;
  let maxDd = 0;
  const FEE_R_COST = 0.04; // ~0.08% fee on 2% SL distance

  interface OpenPos {
    symbol: string;
    sector: string;
    side: "LONG" | "SHORT";
    entry: number;
    origSl: number;
    curSl: number;
    tp1: number;
    tp: number;
    remPct: number;
    riskUsd: number;
    realizedPnl: number;
    beMoved: boolean;
    tp1Hit: boolean;
    timeFrac: number;
  }

  const openPos: OpenPos[] = [];
  const closed: Array<{ pnl: number; timeFrac: number }> = [];
  const cooldownUntil = new Map<string, number>();

  for (const st of steps) {
    for (let p = openPos.length - 1; p >= 0; p--) {
      const pos = openPos[p]!;
      const bar = st.bars1h.get(pos.symbol);
      if (!bar) continue;
      const origDist = Math.abs(pos.entry - pos.origSl);
      if (origDist <= 0) { openPos.splice(p, 1); continue; }

      if (opts.partialTp1 && !pos.tp1Hit) {
        const hit1 = pos.side === "LONG" ? bar.high >= pos.tp1 : bar.low <= pos.tp1;
        if (hit1) {
          const r1 = Math.abs(pos.tp1 - pos.entry) / origDist;
          const partPnl = pos.riskUsd * 0.5 * (r1 - FEE_R_COST);
          equity += partPnl;
          pos.realizedPnl += partPnl;
          pos.remPct = 0.5;
          pos.tp1Hit = true;
          pos.beMoved = true;
          pos.curSl = pos.entry;
        }
      }

      const hitSl = pos.side === "LONG" ? bar.low <= pos.curSl : bar.high >= pos.curSl;
      if (hitSl) {
        const remPnl = pos.beMoved ? -pos.riskUsd * pos.remPct * FEE_R_COST : -pos.riskUsd * pos.remPct * (1 + FEE_R_COST);
        equity += remPnl;
        const total = pos.realizedPnl + remPnl;
        closed.push({ pnl: total, timeFrac: pos.timeFrac });
        if (total < 0) cooldownUntil.set(pos.symbol, st.t + 6 * 3600_000);
        openPos.splice(p, 1);
        continue;
      }

      const hitTp = pos.side === "LONG" ? bar.high >= pos.tp : bar.low <= pos.tp;
      if (hitTp) {
        const rTp = Math.abs(pos.tp - pos.entry) / origDist;
        const remPnl = pos.riskUsd * pos.remPct * (rTp - FEE_R_COST);
        equity += remPnl;
        closed.push({ pnl: pos.realizedPnl + remPnl, timeFrac: pos.timeFrac });
        openPos.splice(p, 1);
        continue;
      }

      if (opts.breakevenAtR !== null && !pos.beMoved) {
        const best = pos.side === "LONG" ? bar.high - pos.entry : pos.entry - bar.low;
        if (best >= origDist * opts.breakevenAtR) {
          pos.beMoved = true;
          pos.curSl = pos.entry;
        }
      }

      const fc = st.fcDirMap.get(pos.symbol);
      if (fc) {
        const rNow = (pos.side === "LONG" ? bar.close - pos.entry : pos.entry - bar.close) / origDist;
        const isOpp = fc.dir !== "NEUTRAL" && fc.dir !== pos.side;
        if (isOpp) {
          const remPnl = pos.riskUsd * pos.remPct * (rNow - FEE_R_COST);
          equity += remPnl;
          const total = pos.realizedPnl + remPnl;
          closed.push({ pnl: total, timeFrac: pos.timeFrac });
          if (total < 0) cooldownUntil.set(pos.symbol, st.t + 6 * 3600_000);
          openPos.splice(p, 1);
          continue;
        }
        if (opts.earlyCutR !== null && rNow <= opts.earlyCutR && fc.dir === "NEUTRAL") {
          const remPnl = pos.riskUsd * pos.remPct * (rNow - FEE_R_COST);
          equity += remPnl;
          const total = pos.realizedPnl + remPnl;
          closed.push({ pnl: total, timeFrac: pos.timeFrac });
          cooldownUntil.set(pos.symbol, st.t + 6 * 3600_000);
          openPos.splice(p, 1);
          continue;
        }
        if (opts.flatExitR !== null && rNow >= opts.flatExitR && fc.dir === "NEUTRAL") {
          const remPnl = pos.riskUsd * pos.remPct * (rNow - FEE_R_COST);
          equity += remPnl;
          closed.push({ pnl: pos.realizedPnl + remPnl, timeFrac: pos.timeFrac });
          openPos.splice(p, 1);
          continue;
        }
      }
    }

    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    const activeSectors = new Set(openPos.map((o) => o.sector));
    for (const sig of st.signals) {
      if (openPos.length >= 5) break;
      if (openPos.some((o) => o.symbol === sig.symbol)) continue;
      if (activeSectors.has(sig.sector)) continue;
      if ((cooldownUntil.get(sig.symbol) ?? 0) > st.t) continue;

      const tp = opts.tpTarget === "TP1" ? sig.tp1 : opts.tpTarget === "TP2" ? sig.tp2 : sig.tp3;
      const riskPct = opts.superRiskBoost && sig.isSuper ? 0.03 : 0.02;
      const baseCapital = opts.riskMode === "FIXED_200" ? 10_000 : Math.min(equity, 20_000);
      openPos.push({
        symbol: sig.symbol, sector: sig.sector, side: sig.side, entry: sig.entry, origSl: sig.sl, curSl: sig.sl,
        tp1: sig.tp1, tp, remPct: 1, riskUsd: baseCapital * riskPct, realizedPnl: 0, beMoved: false, tp1Hit: false, timeFrac: st.timeFrac,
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
  const t1Net = closed.filter((c) => c.timeFrac < 0.5).reduce((s, c) => s + c.pnl, 0);
  const t2Net = closed.filter((c) => c.timeFrac >= 0.5).reduce((s, c) => s + c.pnl, 0);
  console.log(
    `${opts.label.padEnd(42)} | Lệnh=${String(closed.length).padStart(3)} (W:${wins.length}/L:${losses.length}, Win=${winrate.toFixed(1)}%) | Lãi=${netPct >= 0 ? "+" : ""}${netPct.toFixed(2)}% | PF=${pf.toFixed(2)} | DD=${maxDd.toFixed(2)}% | T1/T2=$${t1Net.toFixed(0)}/$${t2Net.toFixed(0)}`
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
  console.log(`=== BƯỚC 2: KIỂM THỬ QUẢN LÝ LỆNH TRÊN NỀN LÕI BƯỚC 1 (${assets.length} MÃ x ~80 NGÀY, 0% LOOKAHEAD) ===`);
  const t0 = Date.now();
  const steps = precomputeStep1Signals(assets, btc);
  console.log(`-> Đã đánh giá ${steps.length} nhịp trong ${((Date.now() - t0) / 1000).toFixed(1)}s.`);
  console.log(`\n--- CHẾ ĐỘ 1: ĐÁNH ĐỀU KHÔNG LÃI KÉP ($200/LỆNH - ĐO SỨC BỀN THẬT) ---`);
  runMgmtBacktest(steps, { label: "Q1. SL gốc + TP3 (Không cắt/chốt sớm)", tpTarget: "TP3", earlyCutR: null, flatExitR: null, breakevenAtR: null, riskMode: "FIXED_200" });
  runMgmtBacktest(steps, { label: "Q2. EarlyCut -0.45R + Flat 0.35R + TP3", tpTarget: "TP3", earlyCutR: -0.45, flatExitR: 0.35, breakevenAtR: null, riskMode: "FIXED_200" });
  runMgmtBacktest(steps, { label: "Q3. EarlyCut -0.45R + Flat 0.35R + TP2", tpTarget: "TP2", earlyCutR: -0.45, flatExitR: 0.35, breakevenAtR: null, riskMode: "FIXED_200" });
  runMgmtBacktest(steps, { label: "Q5. EarlyCut -0.45R + BE 0.7R + TP2", tpTarget: "TP2", earlyCutR: -0.45, flatExitR: null, breakevenAtR: 0.7, riskMode: "FIXED_200" });
  runMgmtBacktest(steps, { label: "Q6. EarlyCut -0.45R + Chốt 50% TP1 + BE", tpTarget: "TP3", earlyCutR: -0.45, flatExitR: null, breakevenAtR: null, partialTp1: true, riskMode: "FIXED_200" });
  runMgmtBacktest(steps, { label: "Q8. Q2 + Tăng vốn 3% cho Siêu Kèo", tpTarget: "TP3", earlyCutR: -0.45, flatExitR: 0.35, breakevenAtR: null, superRiskBoost: true, riskMode: "FIXED_200" });

  console.log(`\n--- CHẾ ĐỘ 2: CÓ KHÓA TRẦN VỐN HIỆU DỤNG ($20,000 CAP) ---`);
  runMgmtBacktest(steps, { label: "Q1. SL gốc + TP3 (Trần $20k)", tpTarget: "TP3", earlyCutR: null, flatExitR: null, breakevenAtR: null, riskMode: "CAPPED_20K" });
  runMgmtBacktest(steps, { label: "Q2. EarlyCut -0.45R + Flat 0.35R + TP3", tpTarget: "TP3", earlyCutR: -0.45, flatExitR: 0.35, breakevenAtR: null, riskMode: "CAPPED_20K" });
  runMgmtBacktest(steps, { label: "Q6. EarlyCut -0.45R + Chốt 50% TP1 + BE", tpTarget: "TP3", earlyCutR: -0.45, flatExitR: null, breakevenAtR: null, partialTp1: true, riskMode: "CAPPED_20K" });
  runMgmtBacktest(steps, { label: "Q8. Q2 + Tăng vốn 3% cho Siêu Kèo", tpTarget: "TP3", earlyCutR: -0.45, flatExitR: 0.35, breakevenAtR: null, superRiskBoost: true, riskMode: "CAPPED_20K" });
}

main();
