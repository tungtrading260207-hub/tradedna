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

interface SampleRec {
  assetIdx: number;
  timeFrac: number;
  predDir: number;
  predRet: number;
  prob: number;
  topSim: number;
  consensus: number;
  isLowConf: boolean;
  isTripleWave: boolean;
  smartBias: number;
  er20: number;
  htfAligned: boolean;
  conviction: string;
  ok10: boolean;
  ok20: boolean;
  ok30: boolean;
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
      cacheKey: `${symbol}:1h_v3`,
      lookbackHistory: historySlice.length,
    });
    const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
    if (!dom || dom.bars.length < futureK) continue;

    const p0 = historySlice[historySlice.length - 1]!.close;
    const predDir = Math.sign(dom.expectedReturnPct);
    const er20 = calcKaufmanER(historySlice, 20);

    // Check 1D trend alignment (last close vs EMA20 of 1D)
    let htfAligned = true;
    if (htfSlice.length >= 20) {
      const k = 2 / 21;
      let ema = htfSlice[0]!.close;
      for (let i = 1; i < htfSlice.length; i++) ema = htfSlice[i]!.close * k + ema * (1 - k);
      const dLast = htfSlice[htfSlice.length - 1]!.close;
      htfAligned = predDir > 0 ? dLast >= ema : dLast <= ema;
    }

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
      htfAligned,
      conviction: res.convictionTier || "STANDARD",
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

  console.log(`=== NGHIÊN CỨU CHUYÊN SÂU V3 (${files.length} MÃ x ~80 NGÀY = ${samples.length} MẪU) ===`);
  evalSplit("0. Baseline (Hiện tại)", samples, () => true);
  evalSplit("1. Prob >= 70%", samples, (s) => s.prob >= 70);
  evalSplit("2. Prob >= 75%", samples, (s) => s.prob >= 75);
  evalSplit("3. TopSim >= 0.76", samples, (s) => s.topSim >= 0.76);
  evalSplit("4. Consensus >= 70%", samples, (s) => s.consensus >= 0.70);
  evalSplit("5. |PredRet| >= 2.5%", samples, (s) => Math.abs(s.predRet) >= 2.5);
  evalSplit("6. Chỉ đánh SHORT (predDir < 0)", samples, (s) => s.predDir < 0);
  evalSplit("7. Chỉ đánh LONG (predDir > 0)", samples, (s) => s.predDir > 0);
  evalSplit("8. HTF 1D đồng pha (Close vs EMA20)", samples, (s) => s.htfAligned);
  evalSplit("9. ER20 vùng chuyển pha (0.10 - 0.28)", samples, (s) => s.er20 >= 0.10 && s.er20 <= 0.28);
  evalSplit("10. ROYAL_SNIPER / HIGH_CONVICTION", samples, (s) => s.conviction !== "STANDARD");
  evalSplit("11. HTF 1D đồng pha + Prob >= 70%", samples, (s) => s.htfAligned && s.prob >= 70);
  evalSplit("12. TopSim >= 0.76 + Consensus >= 70%", samples, (s) => s.topSim >= 0.76 && s.consensus >= 0.70);
}

main();
