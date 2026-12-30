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

interface SampleRec {
  assetIdx: number;
  timeFrac: number;
  predDir: number;
  predRet: number;
  prob: number;
  consensus: number;
  isLowConf: boolean;
  isTripleWave: boolean;
  smartBias: number;
  htfEma20Aligned: boolean;
  htfEma50Aligned: boolean;
  htfSlopeAligned: boolean;
  ok10: boolean;
  ok20: boolean;
  ok30: boolean;
}

function calcEmaSeries(closes: number[], period: number): number[] {
  const res = new Array(closes.length).fill(0);
  if (closes.length === 0) return res;
  const k = 2 / (period + 1);
  res[0] = closes[0]!;
  for (let i = 1; i < closes.length; i++) res[i] = closes[i]! * k + res[i - 1]! * (1 - k);
  return res;
}

function collect1H(assetIdx: number, symbol: string, h1: Kline[], d1: Kline[], out: SampleRec[]) {
  const futureK = 30;
  const lookback = 360;
  if (h1.length < lookback + futureK + 50) return;
  const startIdx = Math.max(lookback, h1.length - 1900);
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
      cacheKey: `${symbol}:1h_v4`,
      lookbackHistory: historySlice.length,
    });
    const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
    if (!dom || dom.bars.length < futureK) continue;

    const p0 = historySlice[historySlice.length - 1]!.close;
    const predDir = Math.sign(dom.expectedReturnPct);

    let htfEma20Aligned = true;
    let htfEma50Aligned = true;
    let htfSlopeAligned = true;
    if (htfSlice.length >= 50) {
      const closes = htfSlice.map((b) => b.close);
      const e20 = calcEmaSeries(closes, 20);
      const e50 = calcEmaSeries(closes, 50);
      const dLast = closes[closes.length - 1]!;
      const curE20 = e20[e20.length - 1]!;
      const prevE20 = e20[e20.length - 4]!;
      const curE50 = e50[e50.length - 1]!;
      htfEma20Aligned = predDir > 0 ? dLast >= curE20 : dLast <= curE20;
      htfEma50Aligned = predDir > 0 ? curE20 >= curE50 : curE20 <= curE50;
      htfSlopeAligned = predDir > 0 ? curE20 > prevE20 : curE20 < prevE20;
    }

    out.push({
      assetIdx,
      timeFrac: (t - startIdx) / span,
      predDir,
      predRet: dom.expectedReturnPct,
      prob: dom.probability,
      consensus: res.consensusRatio ?? 0,
      isLowConf: Boolean(res.isLowConfidence),
      isTripleWave: Boolean(res.isTripleWaveAligned),
      smartBias: Number(res.smartBias ?? 0),
      htfEma20Aligned,
      htfEma50Aligned,
      htfSlopeAligned,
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
    `${name.padEnd(42)} | N=${String(n).padStart(4)} (${((n / samples.length) * 100).toFixed(1).padStart(4)}%) | +10n=${pct(active, (x) => x.ok10).padStart(5)} (+20n=${pct(active, (x) => x.ok20).padStart(5)}) | T1/T2=${pct(firstHalf, (x) => x.ok10)}/${pct(secondHalf, (x) => x.ok10)} | MãA/MãB=${pct(grpA, (x) => x.ok10)}/${pct(grpB, (x) => x.ok10)}`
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

  console.log(`=== NGHIÊN CỨU ĐẨY TRẦN CUỐI (V5) TRÊN 43 MÃ x ~80 NGÀY (${samples.length} MẪU) ===`);
  evalSplit("0. Baseline Hiện tại", samples, () => true);
  evalSplit("10. HTF1D(E20) + Cons>=72% + Prob>=75%", samples, (s) => s.htfEma20Aligned && s.consensus >= 0.72 && s.prob >= 75);
  evalSplit("11. (10) + TripleWave (Sóng 3 tầng)", samples, (s) => s.htfEma20Aligned && s.consensus >= 0.72 && s.prob >= 75 && s.isTripleWave);
  evalSplit("12. HTF1D(E20) + Cons>=75% + Prob>=78%", samples, (s) => s.htfEma20Aligned && s.consensus >= 0.75 && s.prob >= 78);
  evalSplit("13. (12) + TripleWave", samples, (s) => s.htfEma20Aligned && s.consensus >= 0.75 && s.prob >= 78 && s.isTripleWave);
  evalSplit("14. HTF1D(E20) + Cons>=72% + SmartBias", samples, (s) => s.htfEma20Aligned && s.consensus >= 0.72 && (s.predDir > 0 ? s.smartBias >= 0.1 : s.smartBias <= -0.1));
  evalSplit("15. (14) + TripleWave", samples, (s) => s.htfEma20Aligned && s.consensus >= 0.72 && s.isTripleWave && (s.predDir > 0 ? s.smartBias >= 0.1 : s.smartBias <= -0.1));
}

main();
