import fs from "node:fs";
import path from "node:path";
import { runQuantumKineticFractal30 } from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import { computeCVDHistorical, detectTrueCvdDivergences } from "../src/core/superIndicatorMath";
import { calculateTachyonAnalytics } from "../src/core/tachyon";
import { computeWaveStructurePro } from "../src/core/wave-structure";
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

interface ScenarioOpts {
  label: string;
  strictMode: boolean; // true: minMatches=4, topSim=0.72; false: minMatches=3, topSim=0.68
  regimeLockAll: boolean; // true: btcEff < 0.15 khoa toan bo; false: chi khoa TREND
  earlyCutOnNeutral: boolean; // true: cat lo som khi r <= -0.45R va 1H=NEUTRAL + 5M nguoc
  blockAgainstWave: boolean; // true: chan keo nguoc Wave Master manh (|master| >= 20)
  breakevenAt07R?: boolean; // true: doi SL ve hoa von khi lai >= 0.7R
}

function runScenario(assets: CachedAssetFile[], btcAsset: CachedAssetFile | undefined, opts: ScenarioOpts) {
  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const ptr5m = new Map<string, number>();
  for (const a of assets) {
    ptr1d.set(a.symbol, 0);
    ptr1h.set(a.symbol, 0);
    ptr5m.set(a.symbol, 0);
  }

  const refBars = (btcAsset ?? assets[0]).h1;
  const startIdx = Math.max(200, refBars.length - 24 * 14);
  const endIdx = refBars.length - 2;

  interface OpenPos {
    symbol: string;
    side: "LONG" | "SHORT";
    entry: number;
    sl: number;
    tp: number;
    qty: number;
    riskUsd: number;
    openedAt: number;
  }

  let equity = 10_000;
  let peak = equity;
  let maxDd = 0;
  const openPos: OpenPos[] = [];
  const closed: Array<{ pnl: number; reason: string }> = [];
  const cooldownUntil = new Map<string, number>();
  let blockedHours = 0;

  for (let idx = startIdx; idx <= endIdx; idx++) {
    const t = refBars[idx]!.closeTime;

    // 1. Update open positions
    for (let p = openPos.length - 1; p >= 0; p--) {
      const pos = openPos[p]!;
      const asset = assets.find((a) => a.symbol === pos.symbol);
      if (!asset) continue;
      let i1h = ptr1h.get(pos.symbol) ?? 0;
      while (i1h < asset.h1.length && asset.h1[i1h]!.closeTime <= t) i1h++;
      ptr1h.set(pos.symbol, i1h);
      const bar1h = asset.h1[i1h - 1];
      if (!bar1h) continue;

      const hitSl = pos.side === "LONG" ? bar1h.low <= pos.sl : bar1h.high >= pos.sl;
      const hitTp = pos.side === "LONG" ? bar1h.high >= pos.tp : bar1h.low <= pos.tp;
      if (hitSl) {
        const slDist = Math.abs(pos.entry - pos.sl);
        const isBe = slDist < pos.entry * 0.0005;
        const pnl = isBe ? 0 : -pos.riskUsd;
        equity += pnl;
        closed.push({ pnl, reason: isBe ? "BREAKEVEN" : "SL" });
        if (pnl < 0) cooldownUntil.set(pos.symbol, t + 6 * 3600_000);
        openPos.splice(p, 1);
        continue;
      }
      if (opts.breakevenAt07R) {
        const origRisk = Math.abs(pos.entry - pos.sl);
        const curBest = pos.side === "LONG" ? bar1h.high - pos.entry : pos.entry - bar1h.low;
        if (origRisk > 0 && curBest >= origRisk * 0.7) {
          pos.sl = pos.entry;
        }
      }
      if (hitTp) {
        const rr = Math.abs(pos.tp - pos.entry) / Math.max(1e-9, Math.abs(pos.entry - pos.sl));
        const pnl = pos.riskUsd * rr;
        equity += pnl;
        closed.push({ pnl, reason: "TP" });
        openPos.splice(p, 1);
        continue;
      }

      // Check forecast exit every 1h
      const slice1h = asset.h1.slice(Math.max(0, i1h - 240), i1h);
      let i5m = ptr5m.get(pos.symbol) ?? 0;
      while (i5m < asset.m5.length && asset.m5[i5m]!.closeTime <= t) i5m++;
      ptr5m.set(pos.symbol, i5m);
      const slice5m = asset.m5.slice(Math.max(0, i5m - 150), i5m);
      if (slice1h.length >= 150 && slice5m.length >= 120) {
        const f1h = runQuantumKineticFractal30(toKlines(slice1h), {
          futureBarsCount: 30,
          isCrypto: true,
          timeframe: "1h",
          lookbackHistory: slice1h.length,
          fastAuditMode: !opts.strictMode,
        });
        const f5m = runQuantumKineticFractal30(toKlines(slice5m), {
          futureBarsCount: 30,
          isCrypto: true,
          timeframe: "5m",
          lookbackHistory: slice5m.length,
          fastAuditMode: !opts.strictMode,
        });
        const dom1h = f1h.scenarios.find((s) => s.id === "DOMINANT") ?? f1h.scenarios[0];
        const dom5m = f5m.scenarios.find((s) => s.id === "DOMINANT") ?? f5m.scenarios[0];
        const dir1h = f1h.isLowConfidence
          ? "NEUTRAL"
          : (dom1h?.expectedReturnPct ?? 0) >= 1.2
          ? "LONG"
          : (dom1h?.expectedReturnPct ?? 0) <= -1.2
          ? "SHORT"
          : "NEUTRAL";
        const dir5m = f5m.isLowConfidence
          ? "NEUTRAL"
          : (dom5m?.expectedReturnPct ?? 0) >= 0.35
          ? "LONG"
          : (dom5m?.expectedReturnPct ?? 0) <= -0.35
          ? "SHORT"
          : "NEUTRAL";

        const curP = bar1h.close;
        const slDist = Math.abs(pos.entry - pos.sl);
        const rMult = slDist > 0 ? ((pos.side === "LONG" ? curP - pos.entry : pos.entry - curP) / slDist) : 0;

        const isOpp1h = dir1h !== "NEUTRAL" && dir1h !== pos.side && (dom1h?.probability ?? 0) >= 58;
        const isOpp5m = dir5m !== "NEUTRAL" && dir5m !== pos.side;

        if (isOpp1h && isOpp5m) {
          const pnl = pos.riskUsd * rMult;
          equity += pnl;
          closed.push({ pnl, reason: pnl > 0 ? "PROTECT" : "FLIP_CUT" });
          if (pnl < 0) cooldownUntil.set(pos.symbol, t + 6 * 3600_000);
          openPos.splice(p, 1);
          continue;
        }
        if (opts.earlyCutOnNeutral && rMult <= -0.45 && dir1h === "NEUTRAL" && isOpp5m) {
          const pnl = pos.riskUsd * rMult;
          equity += pnl;
          closed.push({ pnl, reason: "EARLY_CUT_NEUTRAL" });
          cooldownUntil.set(pos.symbol, t + 6 * 3600_000);
          openPos.splice(p, 1);
          continue;
        }
        if (rMult >= 0.35 && dir1h === "NEUTRAL") {
          const pnl = pos.riskUsd * rMult;
          equity += pnl;
          closed.push({ pnl, reason: "FLAT_PROFIT" });
          openPos.splice(p, 1);
          continue;
        }
      }
    }

    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    if (openPos.length >= 5) continue;

    // 2. BTC Efficiency check
    let btcEff: number | null = null;
    if (btcAsset) {
      let bi = ptr1h.get(btcAsset.symbol) ?? 0;
      while (bi < btcAsset.h1.length && btcAsset.h1[bi]!.closeTime <= t) bi++;
      ptr1h.set(btcAsset.symbol, bi);
      if (bi >= 25) {
        const b25 = btcAsset.h1.slice(bi - 25, bi);
        let pSum = 0;
        for (let k = 1; k < b25.length; k++) pSum += Math.abs(b25[k]!.close - b25[k - 1]!.close);
        btcEff = pSum > 0 ? Math.abs(b25[b25.length - 1]!.close - b25[0]!.close) / pSum : 0;
      }
    }
    const btcSideway = btcEff !== null && btcEff < 0.15;
    if (opts.regimeLockAll && btcSideway) {
      blockedHours++;
      continue;
    }

    // 3. Scan top 10 active wave candidates
    const cands: Array<{ asset: CachedAssetFile; score: number }> = [];
    for (const a of assets) {
      if (openPos.some((o) => o.symbol === a.symbol)) continue;
      if ((cooldownUntil.get(a.symbol) ?? 0) > t) continue;
      let i1h = ptr1h.get(a.symbol) ?? 0;
      while (i1h < a.h1.length && a.h1[i1h]!.closeTime <= t) i1h++;
      ptr1h.set(a.symbol, i1h);
      if (i1h < 200) continue;
      const last24 = a.h1.slice(i1h - 24, i1h);
      const qVol = last24.reduce((s, b) => s + b.quoteVolume, 0);
      if (qVol < 15_000_000) continue;
      const ma20 = last24.slice(0, 20).reduce((s, b) => s + b.quoteVolume, 0) / 20;
      const rVol = ma20 > 0 ? last24[last24.length - 1]!.quoteVolume / ma20 : 1;
      const chg = last24[0]!.close > 0 ? ((last24[last24.length - 1]!.close - last24[0]!.close) / last24[0]!.close) * 100 : 0;
      if (rVol >= 1.15 || Math.abs(chg) >= 2.5) {
        cands.push({ asset: a, score: rVol * 2 + Math.abs(chg) * 0.3 });
      }
    }
    cands.sort((x, y) => y.score - x.score);

    for (const { asset } of cands.slice(0, 10)) {
      if (openPos.length >= 5) break;
      const i1h = ptr1h.get(asset.symbol)!;
      let i1d = ptr1d.get(asset.symbol) ?? 0;
      while (i1d < asset.d1.length && asset.d1[i1d]!.closeTime <= t) i1d++;
      ptr1d.set(asset.symbol, i1d);
      let i5m = ptr5m.get(asset.symbol) ?? 0;
      while (i5m < asset.m5.length && asset.m5[i5m]!.closeTime <= t) i5m++;
      ptr5m.set(asset.symbol, i5m);
      if (i1d < 100 || i5m < 120) continue;

      const s1d = asset.d1.slice(Math.max(0, i1d - 160), i1d);
      const s1h = asset.h1.slice(Math.max(0, i1h - 240), i1h);
      const s5m = asset.m5.slice(Math.max(0, i5m - 150), i5m);

      const f1d = runQuantumKineticFractal30(toKlines(s1d), {
        futureBarsCount: 30,
        isCrypto: true,
        timeframe: "1d",
        lookbackHistory: s1d.length,
        fastAuditMode: !opts.strictMode,
      });
      const f1h = runQuantumKineticFractal30(toKlines(s1h), {
        futureBarsCount: 30,
        isCrypto: true,
        timeframe: "1h",
        htfBars: toKlines(s1d),
        lookbackHistory: s1h.length,
        fastAuditMode: !opts.strictMode,
      });
      const f5m = runQuantumKineticFractal30(toKlines(s5m), {
        futureBarsCount: 30,
        isCrypto: true,
        timeframe: "5m",
        htfBars: toKlines(s1h),
        lookbackHistory: s5m.length,
        fastAuditMode: !opts.strictMode,
      });

      const d1h = f1h.scenarios.find((s) => s.id === "DOMINANT") ?? f1h.scenarios[0];
      const d1d = f1d.scenarios.find((s) => s.id === "DOMINANT") ?? f1d.scenarios[0];
      const d5m = f5m.scenarios.find((s) => s.id === "DOMINANT") ?? f5m.scenarios[0];
      if (!d1h || f1h.isLowConfidence || d1h.probability < 58) continue;

      const dir = d1h.expectedReturnPct >= 1.2 ? "LONG" : d1h.expectedReturnPct <= -1.2 ? "SHORT" : "NEUTRAL";
      if (dir === "NEUTRAL") continue;

      const dir1d = f1d.isLowConfidence ? "NEUTRAL" : (d1d?.expectedReturnPct ?? 0) >= 1.5 ? "LONG" : (d1d?.expectedReturnPct ?? 0) <= -1.5 ? "SHORT" : "NEUTRAL";
      const dir5m = f5m.isLowConfidence ? "NEUTRAL" : (d5m?.expectedReturnPct ?? 0) >= 0.35 ? "LONG" : (d5m?.expectedReturnPct ?? 0) <= -0.35 ? "SHORT" : "NEUTRAL";
      if (dir5m !== dir) continue;

      // Whale trap / RS / Trend channel check
      const kl1h = toKlines(s1h);
      const tac = calculateTachyonAnalytics(kl1h, "1h");
      let whale: "LONG" | "SHORT" | null = null;
      if (tac?.absorptionStatus?.type === "BEAR_TRAP") whale = "LONG";
      else if (tac?.absorptionStatus?.type === "BULL_TRAP") whale = "SHORT";
      if (!whale) {
        const cvd = computeCVDHistorical(kl1h);
        const divs = detectTrueCvdDivergences(kl1h, cvd);
        for (let k = divs.length - 1; k >= Math.max(0, divs.length - 4); k--) {
          if (divs[k]?.type?.includes("BULLISH")) { whale = "LONG"; break; }
          if (divs[k]?.type?.includes("BEARISH")) { whale = "SHORT"; break; }
        }
      }

      const isTrend = dir1d === dir;
      const isSpecial = whale === dir;
      if (!isSpecial && (!isTrend || btcSideway)) continue;

      if (opts.blockAgainstWave) {
        const wave = computeWaveStructurePro(kl1h, true);
        const st = (wave.status || "").toUpperCase();
        if ((dir === "LONG" && st.includes("GIẢM MẠNH")) || (dir === "SHORT" && st.includes("TĂNG MẠNH"))) continue;
      }

      const curP = s5m[s5m.length - 1]!.close;
      const highs = d1h.bars.map((b) => b.high);
      const lows = d1h.bars.map((b) => b.low);
      const sl = dir === "LONG" ? Math.min(curP * 0.985, Math.min(...lows) * 0.992) : Math.max(curP * 1.015, Math.max(...highs) * 1.008);
      const tp = dir === "LONG" ? Math.max(...highs) : Math.min(...lows);
      const slDist = Math.abs(curP - sl);
      const tpDist = Math.abs(tp - curP);
      if (slDist <= 0 || tpDist / slDist < 1.5) continue;

      openPos.push({
        symbol: asset.symbol,
        side: dir,
        entry: curP,
        sl,
        tp,
        qty: 1,
        riskUsd: equity * 0.02,
        openedAt: t,
      });
    }
  }

  const wins = closed.filter((c) => c.pnl > 0);
  const losses = closed.filter((c) => c.pnl <= 0);
  const grossWin = wins.reduce((s, c) => s + c.pnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, c) => s + c.pnl, 0));
  const pf = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
  const winrate = closed.length > 0 ? (wins.length / closed.length) * 100 : 0;
  const netPct = ((equity - 10_000) / 10_000) * 100;
  console.log(
    `${opts.label} | Lệnh=${closed.length} (W:${wins.length}/L:${losses.length}, Win=${winrate.toFixed(1)}%) | Net=${netPct >= 0 ? "+" : ""}${netPct.toFixed(2)}% | PF=${pf.toFixed(2)} | MaxDD=${maxDd.toFixed(2)}% | BlockedHrs=${blockedHours}`
  );
}

function main() {
  const cacheDir = path.resolve("scripts/.research-cache");
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json"));
  const assets: CachedAssetFile[] = [];
  for (const f of files) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf8")) as CachedAssetFile;
      if (raw.d1?.length >= 120 && raw.h1?.length >= 400 && raw.m5?.length >= 500) assets.push(raw);
    } catch {}
  }
  const btc = assets.find((a) => a.symbol === "BTCUSDT");
  console.log(`Kiểm thử A/B 4 Kịch bản thực chiến trên ${assets.length} mã (14 ngày):`);
  runScenario(assets, btc, { label: "A. Hiện tại (Strict + RegimeLockAll + NoEarlyNeutral)", strictMode: true, regimeLockAll: true, earlyCutOnNeutral: false, blockAgainstWave: false });
  runScenario(assets, btc, { label: "B. Nới Mức 2 + Mở kênh tách đàn khi BTC đi ngang   ", strictMode: false, regimeLockAll: false, earlyCutOnNeutral: false, blockAgainstWave: false });
  runScenario(assets, btc, { label: "C. B + Cắt lỗ sớm khi 1H=NEUTRAL & 5M ngược (-0.45R)", strictMode: false, regimeLockAll: false, earlyCutOnNeutral: true, blockAgainstWave: false });
  runScenario(assets, btc, { label: "D. C + Chặn kèo ngược Wave Master mạnh (|M| >= 20)   ", strictMode: false, regimeLockAll: false, earlyCutOnNeutral: true, blockAgainstWave: true });
  runScenario(assets, btc, { label: "E. Strict + Mở tách đàn + EarlyCut + Breakeven 0.7R  ", strictMode: true, regimeLockAll: false, earlyCutOnNeutral: true, blockAgainstWave: false, breakevenAt07R: true });
  runScenario(assets, btc, { label: "F. E + Chặn kèo ngược Wave Master mạnh (|M| >= 20)   ", strictMode: true, regimeLockAll: false, earlyCutOnNeutral: true, blockAgainstWave: true, breakevenAt07R: true });
}

main();
