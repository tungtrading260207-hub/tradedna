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
  timeframe: "1d" | "1h" | "5m";
  predDir: number;
  predRet: number;
  prob: number;
  isLowConf: boolean;
  consensus: number;
  isTripleWave: boolean;
  waveMaster: number;
  smartBias: number;
  er20: number;
  ok5: boolean;
  ok10: boolean;
  ok20: boolean;
  ok30: boolean;
}

function collectSamples(
  symbol: string,
  bars: Kline[],
  htfAllBars: Kline[] | undefined,
  timeframe: "1d" | "1h" | "5m",
  stepSize: number,
  lookbackWindow: number,
  out: SampleRec[]
) {
  const futureK = 30;
  if (bars.length < lookbackWindow + futureK + 20) return;
  const backSpan = timeframe === "1d" ? 220 : 450;
  const startIdx = Math.max(lookbackWindow, bars.length - backSpan);
  const endIdx = bars.length - futureK - 1;

  for (let t = startIdx; t <= endIdx; t += stepSize) {
    const sliceStart = timeframe === "1d" ? 0 : Math.max(0, t - lookbackWindow + 1);
    const historySlice = bars.slice(sliceStart, t + 1);
    const futureSlice = bars.slice(t + 1, t + 1 + futureK);
    if (futureSlice.length < futureK) break;

    const curOpenTime = historySlice[historySlice.length - 1]!.openTime;
    const htfSlice = htfAllBars ? htfAllBars.filter((b) => b.openTime <= curOpenTime) : undefined;
    const res: ChronoAnalysisResult = runQuantumKineticFractal30(historySlice, {
      futureBarsCount: futureK,
      isCrypto: true,
      timeframe,
      htfBars: htfSlice,
      cacheKey: `${symbol}:${timeframe}`,
      lookbackHistory: historySlice.length,
    });

    const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
    if (!dom || dom.bars.length < futureK) continue;

    const p0 = historySlice[historySlice.length - 1]!.close;
    const predDir = Math.sign(dom.expectedReturnPct);
    const er20 = calcKaufmanER(historySlice, 20);
    const checkDir = (kIdx: number) => Math.sign(((futureSlice[kIdx]!.close - p0) / p0) * 100) === predDir;

    out.push({
      timeframe,
      predDir,
      predRet: dom.expectedReturnPct,
      prob: dom.probability,
      isLowConf: Boolean(res.isLowConfidence),
      consensus: res.consensusRatio ?? 0,
      isTripleWave: Boolean(res.isTripleWaveAligned),
      waveMaster: Number(res.waveStatus ?? 0),
      smartBias: Number(res.smartBias ?? 0),
      er20,
      ok5: checkDir(4),
      ok10: checkDir(9),
      ok20: checkDir(19),
      ok30: checkDir(29),
    });
  }
}

function reportFilter(name: string, samples: SampleRec[], minRet: number, pred: (s: SampleRec) => boolean) {
  const active = samples.filter((s) => !s.isLowConf && Math.abs(s.predRet) >= minRet && pred(s));
  const n = active.length;
  if (n === 0) {
    console.log(`  ${name.padEnd(44)} | Active=  0/${samples.length}`);
    return;
  }
  const pct = (cnt: number) => ((cnt / n) * 100).toFixed(2) + "%";
  const d5 = active.filter((s) => s.ok5).length;
  const d10 = active.filter((s) => s.ok10).length;
  const d20 = active.filter((s) => s.ok20).length;
  const d30 = active.filter((s) => s.ok30).length;
  console.log(
    `  ${name.padEnd(44)} | Active=${String(n).padStart(3)}/${samples.length} (${((n / samples.length) * 100).toFixed(1).padStart(4)}%) | +5n=${pct(d5).padStart(6)} | +10n=${pct(d10).padStart(6)} | +20n=${pct(d20).padStart(6)} | +30n=${pct(d30).padStart(6)}`
  );
}

function main() {
  const cacheDir = path.resolve("scripts/.research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json")).slice(0, 15);
  const all: SampleRec[] = [];

  for (const f of files) {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf8")) as CachedAssetFile;
    const d1 = toKlines(raw.d1);
    const h1 = toKlines(raw.h1);
    const m5 = toKlines(raw.m5);
    collectSamples(raw.symbol, d1, undefined, "1d", 10, 120, all);
    collectSamples(raw.symbol, h1, d1, "1h", 12, 240, all);
    collectSamples(raw.symbol, m5, h1, "5m", 15, 240, all);
  }

  for (const [tf, minRet] of [["1d", 1.5], ["1h", 1.2], ["5m", 0.35]] as const) {
    const sub = all.filter((s) => s.timeframe === tf);
    console.log(`\n=== KHUNG ${tf.toUpperCase()} (${sub.length} mẫu) ===`);
    reportFilter("B0. Baseline (Hiện tại)", sub, minRet, () => true);
    reportFilter("B1. Siết Đồng thuận Ký ức >= 66%", sub, minRet, (s) => s.consensus >= 0.66);
    reportFilter("B2. Sức mạnh xu hướng ER20 >= 0.25", sub, minRet, (s) => s.er20 >= 0.25);
    reportFilter("B3. Cấu trúc Sóng 3 Tầng (TripleWave)", sub, minRet, (s) => s.isTripleWave);
    reportFilter("B4. Đồng thuận Wave Master (>=0 / <=0)", sub, minRet, (s) => (s.predDir > 0 ? s.waveMaster >= 0 : s.waveMaster <= 0));
    reportFilter("B5. Đồng thuận SmartBias (|sb| >= 0.1)", sub, minRet, (s) => (s.predDir > 0 ? s.smartBias >= 0.1 : s.smartBias <= -0.1));
    reportFilter("B6. Tổ hợp: TripleWave + ER >= 0.20", sub, minRet, (s) => s.isTripleWave && s.er20 >= 0.20);
    reportFilter("B7. Tổ hợp: WaveMaster + SmartBias", sub, minRet, (s) => (s.predDir > 0 ? s.waveMaster >= 0 && s.smartBias >= 0.1 : s.waveMaster <= 0 && s.smartBias <= -0.1));
  }
}

main();
