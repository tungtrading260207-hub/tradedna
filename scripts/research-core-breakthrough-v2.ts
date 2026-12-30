import fs from "node:fs";
import path from "node:path";
import { runQuantumKineticFractal30, type ChronoAnalysisResult } from "../src/core/chronoFractalEngine";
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

function calcKaufmanER(bars: Kline[], period = 20): number {
  if (bars.length < period + 1) return 0;
  const sub = bars.slice(-period - 1);
  const net = Math.abs(sub[sub.length - 1]!.close - sub[0]!.close);
  let sum = 0;
  for (let i = 1; i < sub.length; i++) sum += Math.abs(sub[i]!.close - sub[i - 1]!.close);
  return sum > 0 ? net / sum : 0;
}

function calcADX(bars: Kline[], period = 14): { adx: number; plusDI: number; minusDI: number } {
  if (bars.length < period * 2 + 2) return { adx: 0, plusDI: 0, minusDI: 0 };
  const sub = bars.slice(-(period * 3));
  let trS = 0, pDmS = 0, mDmS = 0;
  const dxList: number[] = [];
  let lastPlus = 0, lastMinus = 0;

  for (let i = 1; i < sub.length; i++) {
    const cur = sub[i]!;
    const prev = sub[i - 1]!;
    const tr = Math.max(cur.high - cur.low, Math.abs(cur.high - prev.close), Math.abs(cur.low - prev.close));
    const up = cur.high - prev.high;
    const dn = prev.low - cur.low;
    const pDm = up > dn && up > 0 ? up : 0;
    const mDm = dn > up && dn > 0 ? dn : 0;

    if (i <= period) {
      trS += tr; pDmS += pDm; mDmS += mDm;
      if (i === period) {
        lastPlus = trS > 0 ? (pDmS / trS) * 100 : 0;
        lastMinus = trS > 0 ? (mDmS / trS) * 100 : 0;
        const dSum = lastPlus + lastMinus;
        dxList.push(dSum > 0 ? (Math.abs(lastPlus - lastMinus) / dSum) * 100 : 0);
      }
    } else {
      trS = trS - trS / period + tr;
      pDmS = pDmS - pDmS / period + pDm;
      mDmS = mDmS - mDmS / period + mDm;
      lastPlus = trS > 0 ? (pDmS / trS) * 100 : 0;
      lastMinus = trS > 0 ? (mDmS / trS) * 100 : 0;
      const dSum = lastPlus + lastMinus;
      dxList.push(dSum > 0 ? (Math.abs(lastPlus - lastMinus) / dSum) * 100 : 0);
    }
  }
  const recentDx = dxList.slice(-period);
  const adx = recentDx.length > 0 ? recentDx.reduce((a, b) => a + b, 0) / recentDx.length : 0;
  return { adx, plusDI: lastPlus, minusDI: lastMinus };
}

function calcEMA(bars: Kline[], period: number): number {
  if (bars.length === 0) return 0;
  const k = 2 / (period + 1);
  let ema = bars[0]!.close;
  for (let i = 1; i < bars.length; i++) ema = bars[i]!.close * k + ema * (1 - k);
  return ema;
}

interface SampleRec {
  assetIdx: number;
  timeFrac: number; // 0..1 tu dau toi cuoi giai doan
  predDir: number;
  predRet: number;
  prob: number;
  topSim: number;
  consensus: number;
  isLowConf: boolean;
  isTripleWave: boolean;
  smartBias: number;
  er20: number;
  adx: number;
  diAligned: boolean;
  emaAligned: boolean;
  ok10: boolean;
  ok20: boolean;
  ok30: boolean;
}

function collect1H(assetIdx: number, symbol: string, h1: Kline[], d1: Kline[], out: SampleRec[]) {
  const futureK = 30;
  const lookback = 360;
  if (h1.length < lookback + futureK + 50) return;
  const startIdx = Math.max(lookback, h1.length - 1900); // ~80 ngày gần nhất
  const endIdx = h1.length - futureK - 1;
  const span = Math.max(1, endIdx - startIdx);

  for (let t = startIdx; t <= endIdx; t += 24) {
    const historySlice = h1.slice(Math.max(0, t - lookback + 1), t + 1);
    const futureSlice = h1.slice(t + 1, t + 1 + futureK);
    if (futureSlice.length < futureK) break;

    const curOpenTime = historySlice[historySlice.length - 1]!.openTime;
    const htfSlice = d1.filter((b) => b.openTime <= curOpenTime);

    const res: ChronoAnalysisResult = runQuantumKineticFractal30(historySlice, {
      futureBarsCount: futureK,
      isCrypto: true,
      timeframe: "1h",
      htfBars: htfSlice,
      cacheKey: `${symbol}:1h_v2`,
      lookbackHistory: historySlice.length,
    });
    const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
    if (!dom || dom.bars.length < futureK) continue;

    const p0 = historySlice[historySlice.length - 1]!.close;
    const predDir = Math.sign(dom.expectedReturnPct);
    const er20 = calcKaufmanER(historySlice, 20);
    const { adx, plusDI, minusDI } = calcADX(historySlice, 14);
    const ema20 = calcEMA(historySlice.slice(-80), 20);
    const ema50 = calcEMA(historySlice.slice(-150), 50);

    const diAligned = predDir > 0 ? plusDI > minusDI : minusDI > plusDI;
    const emaAligned = predDir > 0 ? ema20 > ema50 && p0 > ema20 : ema20 < ema50 && p0 < ema20;

    out.push({
      assetIdx,
      timeFrac: (t - startIdx) / span,
      predDir,
      predRet: dom.expectedReturnPct,
      prob: dom.probability,
      topSim: res.confidenceScore / 100,
      consensus: res.consensusRatio ?? 0,
      isLowConf: Boolean(res.isLowConfidence),
      isTripleWave: Boolean(res.isTripleWaveAligned),
      smartBias: Number(res.smartBias ?? 0),
      er20,
      adx,
      diAligned,
      emaAligned,
      ok10: Math.sign(futureSlice[9]!.close - p0) === predDir,
      ok20: Math.sign(futureSlice[19]!.close - p0) === predDir,
      ok30: Math.sign(futureSlice[29]!.close - p0) === predDir,
    });
  }
}

function evalSplit(name: string, samples: SampleRec[], pred: (s: SampleRec) => boolean) {
  const active = samples.filter((s) => !s.isLowConf && Math.abs(s.predRet) >= 1.2 && pred(s));
  const n = active.length;
  const pct = (arr: SampleRec[], fn: (x: SampleRec) => boolean) =>
    arr.length > 0 ? ((arr.filter(fn).length / arr.length) * 100).toFixed(1) + "%" : "—";

  const firstHalf = active.filter((s) => s.timeFrac < 0.5);
  const secondHalf = active.filter((s) => s.timeFrac >= 0.5);
  const grpA = active.filter((s) => s.assetIdx % 2 === 0);
  const grpB = active.filter((s) => s.assetIdx % 2 === 1);

  console.log(
    `${name.padEnd(40)} | N=${String(n).padStart(4)} (${((n / samples.length) * 100).toFixed(1).padStart(4)}%) | +10n=${pct(active, (x) => x.ok10).padStart(5)} (+20n=${pct(active, (x) => x.ok20).padStart(5)}) | T1/T2=${pct(firstHalf, (x) => x.ok10)}/${pct(secondHalf, (x) => x.ok10)} | MãA/MãB=${pct(grpA, (x) => x.ok10)}/${pct(grpB, (x) => x.ok10)}`
  );
}

function main() {
  const cacheDir = path.resolve("scripts/.research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
  const samples: SampleRec[] = [];

  files.forEach((f, idx) => {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf8")) as CachedAssetFile;
      if (raw.d1?.length >= 120 && raw.h1?.length >= 600) {
        collect1H(idx, raw.symbol, toKlines(raw.h1), toKlines(raw.d1), samples);
      }
    } catch {}
  });

  console.log(`=== NGHIÊN CỨU ĐỘT PHÁ LÕI DỰ PHÓNG 1H (${files.length} MÃ x ~80 NGÀY = ${samples.length} MẪU) ===`);
  console.log(`Cột T1/T2 = 40 ngày đầu vs 40 ngày sau | MãA/MãB = 22 mã chẵn vs 21 mã lẻ (Chống hiệu quả ảo)\n`);

  evalSplit("0. Baseline Hiện tại", samples, () => true);
  evalSplit("1. TripleWave (Sóng 3 tầng)", samples, (s) => s.isTripleWave);
  evalSplit("2. Kaufman ER20 >= 0.20", samples, (s) => s.er20 >= 0.20);
  evalSplit("3. ADX14 >= 25 + DI đồng hướng", samples, (s) => s.adx >= 25 && s.diAligned);
  evalSplit("4. EMA20/50 đồng hướng giá", samples, (s) => s.emaAligned);
  evalSplit("5. TripleWave + ER20 >= 0.20", samples, (s) => s.isTripleWave && s.er20 >= 0.20);
  evalSplit("6. TripleWave + ADX >= 22 + DI", samples, (s) => s.isTripleWave && s.adx >= 22 && s.diAligned);
  evalSplit("7. TripleWave + EMA20/50", samples, (s) => s.isTripleWave && s.emaAligned);
  evalSplit("8. TripleWave + SmartBias >= 0.15", samples, (s) => s.isTripleWave && (s.predDir > 0 ? s.smartBias >= 0.15 : s.smartBias <= -0.15));
  evalSplit("9. Đỉnh cao: Triple + ADX>=25 + EMA", samples, (s) => s.isTripleWave && s.adx >= 25 && s.diAligned && s.emaAligned);
  evalSplit("10. Phủ rộng: (Triple | EMA) + ADX>=20", samples, (s) => (s.isTripleWave || s.emaAligned) && s.adx >= 20 && s.diAligned);
  evalSplit("11. Siết Consensus >= 68% + ADX>=22", samples, (s) => s.consensus >= 0.68 && s.adx >= 22 && s.diAligned);
}

main();
