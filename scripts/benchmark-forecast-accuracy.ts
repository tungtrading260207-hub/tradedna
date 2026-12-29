import fs from "node:fs";
import path from "node:path";
import {
  runQuantumKineticFractal30,
  type ChronoAnalysisResult,
} from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import { type RingBufferCandle } from "../electron/core/ringBuffer";

interface CachedAssetFile {
  symbol: string;
  sector: string;
  d1: RingBufferCandle[];
  h1: RingBufferCandle[];
  m5: RingBufferCandle[];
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

function pearsonCorr(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 3) return 0;
  let sumA = 0;
  let sumB = 0;
  for (let i = 0; i < n; i++) {
    sumA += a[i];
    sumB += b[i];
  }
  const meanA = sumA / n;
  const meanB = sumB / n;
  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let i = 0; i < n; i++) {
    const da = a[i] - meanA;
    const db = b[i] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const den = Math.sqrt(denA * denB);
  return den > 1e-12 ? num / den : 0;
}

interface HorizonStats {
  totalSamples: number;
  activeSamples: number; // !isLowConfidence && |expectedReturnPct| >= 0.4
  dirOk5: number;
  dirOk10: number;
  dirOk20: number;
  dirOk30: number;
  corrSum: number;
  bestScenarioCorrSum: number;
  mae30Sum: number;
  rmsePathSum: number;
  coneHitCount: number;
  coneTotalBars: number;
  execMsSum: number;
  execCount: number;
  domBestCount: number;
  sweepBestCount: number;
  brkBestCount: number;
  predAbsSum: number;
  actAbsSum: number;
}

function initStats(): HorizonStats {
  return {
    totalSamples: 0,
    activeSamples: 0,
    dirOk5: 0,
    dirOk10: 0,
    dirOk20: 0,
    dirOk30: 0,
    corrSum: 0,
    bestScenarioCorrSum: 0,
    mae30Sum: 0,
    rmsePathSum: 0,
    coneHitCount: 0,
    coneTotalBars: 0,
    execMsSum: 0,
    execCount: 0,
    domBestCount: 0,
    sweepBestCount: 0,
    brkBestCount: 0,
    predAbsSum: 0,
    actAbsSum: 0,
  };
}

function evaluateSplit(
  symbol: string,
  bars: Kline[],
  htfAllBars: Kline[] | undefined,
  timeframe: "1d" | "1h" | "5m",
  stepSize: number,
  lookbackWindow: number,
  minActiveRetPct: number,
  stats: HorizonStats
) {
  const futureK = 30;
  if (bars.length < lookbackWindow + futureK + 20) return;

  // Walk-Forward: tại mỗi mốc t, chỉ cắt [t - lookbackWindow + 1 .. t] truyền vào lõi (0% nhìn trộm tương lai)
  const backSpan = timeframe === "1d" ? 220 : 450;
  const startIdx = Math.max(lookbackWindow, bars.length - backSpan);
  const endIdx = bars.length - futureK - 1;

  for (let t = startIdx; t <= endIdx; t += stepSize) {
    // Với 1D (dữ liệu ~400-500 ngày), lấy toàn bộ lịch sử từ đầu đến t (0% lookahead) để không bị thiếu mẫu
    const sliceStart = timeframe === "1d" ? 0 : Math.max(0, t - lookbackWindow + 1);
    const historySlice = bars.slice(sliceStart, t + 1);
    const futureSlice = bars.slice(t + 1, t + 1 + futureK);
    if (futureSlice.length < futureK) break;

    const curOpenTime = historySlice[historySlice.length - 1].openTime;
    // Cắt HTF bars strictly <= curOpenTime (0% nhìn trộm tương lai)
    const htfSlice = htfAllBars ? htfAllBars.filter((b) => b.openTime <= curOpenTime) : undefined;

    const t0 = performance.now();
    const res: ChronoAnalysisResult = runQuantumKineticFractal30(historySlice, {
      futureBarsCount: futureK,
      isCrypto: true,
      timeframe,
      htfBars: htfSlice,
      cacheKey: `${symbol}:${timeframe}`,
      lookbackHistory: historySlice.length,
    });
    const elapsed = performance.now() - t0;

    stats.totalSamples++;
    stats.execMsSum += elapsed;
    stats.execCount++;

    const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
    if (!dom || dom.bars.length < futureK) continue;

    if (res.isLowConfidence || Math.abs(dom.expectedReturnPct) < minActiveRetPct) continue;

    stats.activeSamples++;
    const p0 = historySlice[historySlice.length - 1].close;
    const predDir = Math.sign(dom.expectedReturnPct);

    const checkDir = (kIdx: number) => {
      const actualRet = ((futureSlice[kIdx].close - p0) / p0) * 100;
      return Math.sign(actualRet) === predDir;
    };

    if (checkDir(4)) stats.dirOk5++;
    if (checkDir(9)) stats.dirOk10++;
    if (checkDir(19)) stats.dirOk20++;
    if (checkDir(29)) stats.dirOk30++;

    const predRets = dom.bars.map((b) => ((b.close - p0) / p0) * 100);
    const actualRets = futureSlice.map((b) => ((b.close - p0) / p0) * 100);

    const corrDom = pearsonCorr(predRets, actualRets);
    stats.corrSum += corrDom;

    let bestCorr = corrDom;
    let bestId = "DOMINANT";
    for (const sc of res.scenarios) {
      if (sc.bars.length === futureK) {
        const scRets = sc.bars.map((b) => ((b.close - p0) / p0) * 100);
        const c = pearsonCorr(scRets, actualRets);
        if (c > bestCorr) {
          bestCorr = c;
          bestId = sc.id;
        }
      }
    }
    if (bestId === "DOMINANT") stats.domBestCount++;
    else if (bestId === "SWEEP") stats.sweepBestCount++;
    else stats.brkBestCount++;

    stats.bestScenarioCorrSum += bestCorr;
    stats.predAbsSum += Math.abs(dom.expectedReturnPct);
    stats.actAbsSum += Math.abs(actualRets[29]);

    const endActualRet = actualRets[29];
    const endPredRet = predRets[29];
    stats.mae30Sum += Math.abs(endPredRet - endActualRet);

    let sqErr = 0;
    for (let j = 0; j < futureK; j++) {
      const diff = predRets[j] - actualRets[j];
      sqErr += diff * diff;
      const bandHi = dom.bars[j].highBand;
      const bandLo = dom.bars[j].lowBand;
      if (bandHi !== undefined && bandLo !== undefined) {
        stats.coneTotalBars++;
        if (futureSlice[j].close >= bandLo && futureSlice[j].close <= bandHi) {
          stats.coneHitCount++;
        }
      }
    }
    stats.rmsePathSum += Math.sqrt(sqErr / futureK);
  }
}

function printReport(label: string, s: HorizonStats) {
  const n = Math.max(1, s.activeSamples);
  const activePct = ((s.activeSamples / Math.max(1, s.totalSamples)) * 100).toFixed(1);
  console.log(`\n=== ${label} ===`);
  console.log(`Samples: ${s.totalSamples} | Active (!LowConf & đủ biên độ): ${s.activeSamples} (${activePct}%)`);
  console.log(
    `DirAcc: +5bar=${((s.dirOk5 / n) * 100).toFixed(2)}% | +10bar=${((s.dirOk10 / n) * 100).toFixed(2)}% | +20bar=${((s.dirOk20 / n) * 100).toFixed(2)}% | +30bar=${((s.dirOk30 / n) * 100).toFixed(2)}%`
  );
  console.log(
    `Shape Corr (Pearson r): DOMINANT=${(s.corrSum / n).toFixed(4)} | BestOf3=${(s.bestScenarioCorrSum / n).toFixed(4)} (Win: DOM=${s.domBestCount}, SWEEP=${s.sweepBestCount}, BRK=${s.brkBestCount})`
  );
  console.log(
    `Error: MAE@30=${(s.mae30Sum / n).toFixed(3)}% | Avg|Pred|=${(s.predAbsSum / n).toFixed(2)}% vs Avg|Act|=${(s.actAbsSum / n).toFixed(2)}% | PathRMSE=${(s.rmsePathSum / n).toFixed(3)}% | ConeCoverage=${((s.coneHitCount / Math.max(1, s.coneTotalBars)) * 100).toFixed(2)}%`
  );
  console.log(`Perf: AvgExecTime=${(s.execMsSum / Math.max(1, s.execCount)).toFixed(2)} ms/call`);
}

async function main() {
  const cacheDir = path.resolve(process.cwd(), "scripts/.research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json")).sort();
  // Chọn 15 mã đại diện đa ngành + micro-price để benchmark nhanh (~30-45s) hoặc toàn bộ nếu truyền --all
  const runAll = process.argv.includes("--all");
  const targetFiles = runAll ? files : files.slice(0, 15);

  const stats1d = initStats();
  const stats1h = initStats();
  const stats5m = initStats();

  for (const file of targetFiles) {
    const raw = JSON.parse(fs.readFileSync(path.join(cacheDir, file), "utf-8")) as CachedAssetFile;
    const d1K = raw.d1 ? toKlines(raw.d1) : undefined;
    const h1K = raw.h1 ? toKlines(raw.h1) : undefined;
    const m5K = raw.m5 ? toKlines(raw.m5) : undefined;
    if (d1K && d1K.length > 280) {
      evaluateSplit(file, d1K, undefined, "1d", 10, 220, 1.5, stats1d);
    }
    if (h1K && h1K.length > 2100) {
      evaluateSplit(file, h1K, d1K, "1h", 35, 2000, 1.0, stats1h);
    }
    if (m5K && m5K.length > 1000) {
      evaluateSplit(file, m5K, h1K, "5m", 40, 800, 0.4, stats5m);
    }
  }

  printReport(`KHUNG 1D (${targetFiles.length} mã)`, stats1d);
  printReport(`KHUNG 1H (${targetFiles.length} mã)`, stats1h);
  printReport(`KHUNG 5M (${targetFiles.length} mã)`, stats5m);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
