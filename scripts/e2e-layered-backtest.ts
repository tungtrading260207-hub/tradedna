import fs from "node:fs";
import path from "node:path";
import { CandleRingBuffer, type RingBufferCandle } from "../electron/core/ringBuffer";
import { MultiTimeframeForecastEngine, type ForecastSnapshot } from "../electron/forecast/multiTimeframeEngine";
import type { CleanAssetItem, SectorSummary } from "../electron/market/junkFilter";
import { DEFAULT_ENGINE_CONFIG, type RiskAndEngineConfig } from "../electron/storage/sqlite";
import { computeWaveStructurePro } from "../src/core/wave-structure";
import type { Kline } from "../src/core/marketEngine";

interface CachedAssetFile {
  symbol: string;
  sector: string;
  d1: RingBufferCandle[];
  h1: RingBufferCandle[];
  m5: RingBufferCandle[];
}

interface HourFrame {
  t: number;
  snapshot: ForecastSnapshot;
  bars1h: Map<string, RingBufferCandle>;
  waveStatusMap: Map<string, string>;
}

function toKlines(bars: RingBufferCandle[]): Kline[] {
  return bars.map((b) => ({
    openTime: b.openTime, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume,
    closeTime: b.closeTime, quoteVolume: b.quoteVolume, tradesCount: b.tradesCount,
    takerBuyVolume: b.takerBuyVolume, takerBuyQuoteVolume: b.takerBuyQuoteVolume,
  }));
}

function precomputeRealSnapshots(assets: CachedAssetFile[], btcAsset: CachedAssetFile | undefined, days = 7): HourFrame[] {
  const engine = new MultiTimeframeForecastEngine();
  const ringBuffers = new Map<string, CandleRingBuffer>();
  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const ptr5m = new Map<string, number>();

  for (const a of assets) {
    ringBuffers.set(`${a.symbol}:1d`, new CandleRingBuffer(260));
    ringBuffers.set(`${a.symbol}:1h`, new CandleRingBuffer(450));
    ringBuffers.set(`${a.symbol}:5m`, new CandleRingBuffer(360));
    ptr1d.set(a.symbol, 0);
    ptr1h.set(a.symbol, 0);
    ptr5m.set(a.symbol, 0);
  }

  const refBars = (btcAsset ?? assets[0]).h1;
  const startIdx = Math.max(200, refBars.length - 24 * days);
  const endIdx = refBars.length - 2;

  const warmT = refBars[startIdx - 1]!.closeTime;
  for (const a of assets) {
    let i1d = 0; while (i1d < a.d1.length && a.d1[i1d]!.closeTime <= warmT) ringBuffers.get(`${a.symbol}:1d`)!.push(a.d1[i1d++]!); ptr1d.set(a.symbol, i1d);
    let i1h = 0; while (i1h < a.h1.length && a.h1[i1h]!.closeTime <= warmT) ringBuffers.get(`${a.symbol}:1h`)!.push(a.h1[i1h++]!); ptr1h.set(a.symbol, i1h);
    let i5m = 0; while (i5m < a.m5.length && a.m5[i5m]!.closeTime <= warmT) ringBuffers.get(`${a.symbol}:5m`)!.push(a.m5[i5m++]!); ptr5m.set(a.symbol, i5m);
  }

  const config: RiskAndEngineConfig = {
    ...DEFAULT_ENGINE_CONFIG,
    autoTradeEnabled: true,
    maxOpenPositions: 5,
    minForecastProbability: 58,
    minRiskRewardRatio: 1.5,
    maxEntryDriftPct: 1.2,
  };

  const frames: HourFrame[] = [];
  const allSyms = new Set(assets.map((a) => a.symbol));

  for (let idx = startIdx; idx <= endIdx; idx++) {
    const t = refBars[idx]!.closeTime;
    let btcChg24 = 0;
    if (btcAsset) {
      let bi = ptr1h.get("BTCUSDT") ?? 0;
      while (bi < btcAsset.h1.length && btcAsset.h1[bi]!.closeTime <= t) ringBuffers.get("BTCUSDT:1h")!.push(btcAsset.h1[bi++]!);
      ptr1h.set("BTCUSDT", bi);
      if (bi >= 25) {
        const pNow = btcAsset.h1[bi - 1]!.close;
        const p24 = btcAsset.h1[bi - 25]!.close;
        btcChg24 = p24 > 0 ? ((pNow - p24) / p24) * 100 : 0;
      }
    }

    const cleanAssets: CleanAssetItem[] = [];
    const secAcc = new Map<string, { cnt: number; vol: number; wChg: number; leader: string; maxChg: number }>();
    const bars1h = new Map<string, RingBufferCandle>();
    const waveStatusMap = new Map<string, string>();

    for (const a of assets) {
      let i1d = ptr1d.get(a.symbol) ?? 0; while (i1d < a.d1.length && a.d1[i1d]!.closeTime <= t) ringBuffers.get(`${a.symbol}:1d`)!.push(a.d1[i1d++]!); ptr1d.set(a.symbol, i1d);
      let i1h = ptr1h.get(a.symbol) ?? 0; while (i1h < a.h1.length && a.h1[i1h]!.closeTime <= t) ringBuffers.get(`${a.symbol}:1h`)!.push(a.h1[i1h++]!); ptr1h.set(a.symbol, i1h);
      let i5m = ptr5m.get(a.symbol) ?? 0; while (i5m < a.m5.length && a.m5[i5m]!.closeTime <= t) ringBuffers.get(`${a.symbol}:5m`)!.push(a.m5[i5m++]!); ptr5m.set(a.symbol, i5m);

      if (i1h < 120 || i1d < 120) continue;
      const lastBar = a.h1[i1h - 1]!;
      bars1h.set(a.symbol, lastBar);
      const last24 = a.h1.slice(Math.max(0, i1h - 24), i1h);
      const qVol = last24.reduce((s, b) => s + (b.quoteVolume || 0), 0);
      const curP = lastBar.close;
      const p24 = a.h1[Math.max(0, i1h - 25)]!.close;
      const chg24 = p24 > 0 ? ((curP - p24) / p24) * 100 : 0;
      const rs = chg24 - btcChg24;
      const trades24 = last24.reduce((s, b) => s + (b.tradesCount || 0), 0);
      const takerPct = lastBar.volume > 0 && lastBar.takerBuyVolume ? (lastBar.takerBuyVolume / lastBar.volume) * 100 : null;

      cleanAssets.push({
        symbol: a.symbol, sector: a.sector || "OTHER", lastPrice: curP, priceChangePercent: chg24, rsVsBtc24h: rs,
        quoteVolume24h: qVol, tradesCount24h: trades24, volatility24hPct: Math.abs(chg24),
        liquidityRankScore: Math.log10(Math.max(1, qVol)) * 10 + Math.abs(rs), fundingRatePct: 0, openInterestUsd: null, takerBuyPct1h: takerPct,
      });

      const sec = a.sector || "OTHER";
      const curS = secAcc.get(sec) ?? { cnt: 0, vol: 0, wChg: 0, leader: a.symbol, maxChg: -1 };
      curS.cnt++; curS.vol += qVol; curS.wChg += chg24 * qVol;
      if (Math.abs(chg24) > curS.maxChg) { curS.maxChg = Math.abs(chg24); curS.leader = a.symbol; }
      secAcc.set(sec, curS);

      const rb1hBars = ringBuffers.get(`${a.symbol}:1h`)!.toArray();
      if (rb1hBars.length >= 120) {
        const w = computeWaveStructurePro(toKlines(rb1hBars), true);
        waveStatusMap.set(a.symbol, (w.status || "").toUpperCase());
      }
    }

    cleanAssets.sort((x, y) => y.liquidityRankScore - x.liquidityRankScore);
    const sectors: SectorSummary[] = Array.from(secAcc.entries()).map(([sector, s]) => ({
      sector, assetCount: s.cnt, totalQuoteVolume24h: s.vol, weightedChange24hPct: s.vol > 0 ? s.wChg / s.vol : 0, leaderSymbol: s.leader,
    }));

    const snapshot = engine.evaluateAll({ cleanAssets, ringBuffers, config, prioritySymbols: allSyms, sectors });
    frames.push({ t, snapshot, bars1h, waveStatusMap });
  }
  return frames;
}

interface TestConfig {
  label: string;
  block1dOppositeSpecial: boolean; // Chan Whale/Sweep/SectorPOC neu nguoc 1D
  blockWaveOpposite: "NONE" | "TREND_ONLY" | "ALL";
  minRVolForSpecial: number; // e.g. 0 or 1.15
  cooldownHours: number;
  tpTarget: "TP3" | "TP2" | "TP1";
  flatExitR: number;
  earlyCutR: number;
}

function replay(frames: HourFrame[], cfg: TestConfig) {
  let equity = 10_000;
  let peak = equity;
  let maxDd = 0;
  const openOrders: Array<{ symbol: string; sector: string; side: "LONG" | "SHORT"; entry: number; sl: number; tp: number; riskUsd: number }> = [];
  const closed: Array<{ pnl: number; reason: string }> = [];
  const cooldownUntil = new Map<string, number>();

  for (const frame of frames) {
    const { t, snapshot, bars1h, waveStatusMap } = frame;
    const fcMap = new Map(snapshot.items.map((it) => [it.symbol, it]));

    for (let p = openOrders.length - 1; p >= 0; p--) {
      const ord = openOrders[p]!;
      const bar1h = bars1h.get(ord.symbol);
      if (!bar1h) continue;

      const hitSl = ord.side === "LONG" ? bar1h.low <= ord.sl : bar1h.high >= ord.sl;
      const hitTp = ord.side === "LONG" ? bar1h.high >= ord.tp : bar1h.low <= ord.tp;
      if (hitSl) {
        equity -= ord.riskUsd;
        closed.push({ pnl: -ord.riskUsd, reason: "SL" });
        cooldownUntil.set(ord.symbol, t + cfg.cooldownHours * 3600_000);
        openOrders.splice(p, 1);
        continue;
      }
      if (hitTp) {
        const rr = Math.abs(ord.tp - ord.entry) / Math.max(1e-9, Math.abs(ord.entry - ord.sl));
        const pnl = ord.riskUsd * rr;
        equity += pnl;
        closed.push({ pnl, reason: "TP" });
        openOrders.splice(p, 1);
        continue;
      }

      const fc = fcMap.get(ord.symbol);
      if (fc) {
        const curP = bar1h.close;
        const slDist = Math.abs(ord.entry - ord.sl);
        const rMult = slDist > 0 ? (ord.side === "LONG" ? curP - ord.entry : ord.entry - curP) / slDist : 0;
        const remRoom = fc.projectedTarget1H > 0 ? ((ord.side === "LONG" ? fc.projectedTarget1H - curP : curP - fc.projectedTarget1H) / curP) * 100 : 99;
        const is5mNotSup = fc.tf5m !== null && fc.tf5m.bias !== ord.side;
        const is1hFlat = fc.direction === "NEUTRAL" || (remRoom < 0.5 && is5mNotSup);
        const isOpp1h = fc.direction !== "NEUTRAL" && fc.direction !== ord.side && fc.tf1h.probability >= 58;
        const isOpp5m = fc.tf5m !== null && fc.tf5m.bias !== "NEUTRAL" && fc.tf5m.bias !== ord.side;
        const sb = typeof fc.smartBias === "number" ? fc.smartBias : 0;
        const isSmartAgainst = (ord.side === "LONG" && sb <= -0.4) || (ord.side === "SHORT" && sb >= 0.4);

        if ((isOpp1h && isOpp5m) || (isSmartAgainst && is5mNotSup)) {
          const pnl = ord.riskUsd * rMult;
          equity += pnl;
          closed.push({ pnl, reason: pnl > 0 ? "PROTECT" : "FLIP_CUT" });
          if (pnl < 0) cooldownUntil.set(ord.symbol, t + cfg.cooldownHours * 3600_000);
          openOrders.splice(p, 1);
          continue;
        }
        if (rMult <= cfg.earlyCutR && fc.direction === "NEUTRAL" && isOpp5m) {
          const pnl = ord.riskUsd * rMult;
          equity += pnl;
          closed.push({ pnl, reason: "EARLY_CUT" });
          cooldownUntil.set(ord.symbol, t + cfg.cooldownHours * 3600_000);
          openOrders.splice(p, 1);
          continue;
        }
        if (rMult >= cfg.flatExitR && is1hFlat) {
          const pnl = ord.riskUsd * rMult;
          equity += pnl;
          closed.push({ pnl, reason: "FLAT_PROFIT" });
          openOrders.splice(p, 1);
          continue;
        }
      }
    }

    if (equity > peak) peak = equity;
    const dd = peak > 0 ? ((peak - equity) / peak) * 100 : 0;
    if (dd > maxDd) maxDd = dd;

    const activeSectors = new Set(openOrders.map((o) => o.sector));
    let activeLongs = openOrders.filter((o) => o.side === "LONG").length;
    let activeShorts = openOrders.filter((o) => o.side === "SHORT").length;

    for (const item of snapshot.items) {
      if (openOrders.length >= 5) break;
      if (item.triggerState !== "GOLDEN_TRIGGER") continue;
      if (item.tier !== "S-TIER" && item.tier !== "A-TIER") continue;
      if (item.direction === "NEUTRAL") continue;

      const reason = item.triggerReason || "";
      const isTrend = reason.includes("[Kênh Trend]");
      if (snapshot.marketRegimeBlocked && isTrend) continue;

      if (cfg.block1dOppositeSpecial && !isTrend) {
        if (item.tf1d.bias !== "NEUTRAL" && item.tf1d.bias !== item.direction) continue;
      }
      if (cfg.minRVolForSpecial > 0 && !isTrend && (item.rVol1h ?? 1) < cfg.minRVolForSpecial) continue;

      if (cfg.blockWaveOpposite !== "NONE") {
        if (cfg.blockWaveOpposite === "ALL" || isTrend) {
          const st = waveStatusMap.get(item.symbol) ?? "";
          if ((item.direction === "LONG" && st.includes("GIẢM MẠNH")) || (item.direction === "SHORT" && st.includes("TĂNG MẠNH"))) continue;
        }
      }

      if (openOrders.some((o) => o.symbol === item.symbol)) continue;
      if (item.direction === "LONG" && activeLongs >= 4) continue;
      if (item.direction === "SHORT" && activeShorts >= 4) continue;
      if (item.sector && activeSectors.has(item.sector)) continue;
      if ((cooldownUntil.get(item.symbol) ?? 0) > t) continue;

      const curP = item.lastPrice;
      const drift = item.suggestedEntry > 0 ? (Math.abs(curP - item.suggestedEntry) / item.suggestedEntry) * 100 : 0;
      if (drift > 1.2) continue;

      const tp = cfg.tpTarget === "TP1" ? item.takeProfit1 : cfg.tpTarget === "TP2" ? item.takeProfit2 : item.takeProfit3;
      openOrders.push({ symbol: item.symbol, sector: item.sector, side: item.direction, entry: curP, sl: item.stopLoss, tp, riskUsd: equity * 0.02 });
      activeSectors.add(item.sector);
      if (item.direction === "LONG") activeLongs++;
      else activeShorts++;
    }
  }

  const wins = closed.filter((c) => c.pnl > 0);
  const losses = closed.filter((c) => c.pnl <= 0);
  const gw = wins.reduce((s, c) => s + c.pnl, 0);
  const gl = Math.abs(losses.reduce((s, c) => s + c.pnl, 0));
  const pf = gl > 0 ? gw / gl : gw > 0 ? 99 : 0;
  const winrate = closed.length > 0 ? (wins.length / closed.length) * 100 : 0;
  const netPct = ((equity - 10_000) / 10_000) * 100;
  const tpCount = closed.filter((c) => c.reason === "TP").length;
  console.log(
    `${cfg.label} | Lệnh=${String(closed.length).padStart(2)} (W:${wins.length}/L:${losses.length}, TP:${tpCount}, Win=${winrate.toFixed(1)}%) | Net=${netPct >= 0 ? "+" : ""}${netPct.toFixed(2)}% | PF=${pf.toFixed(2)} | MaxDD=${maxDd.toFixed(2)}%`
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
  const frames = precomputeRealSnapshots(assets, btc, 7);
  console.log(`=== GIAI ĐOẠN 3 & 4: TÌM ĐIỂM ĐỘT PHÁ TRÊN ${frames.length} GIỜ THẬT (${assets.length} MÃ) ===`);
  replay(frames, { label: "0. Baseline P2C (Hiện tại)            ", block1dOppositeSpecial: false, blockWaveOpposite: "NONE", minRVolForSpecial: 0, cooldownHours: 6, tpTarget: "TP3", flatExitR: 0.35, earlyCutR: -0.45 });
  replay(frames, { label: "1. Chặn Kênh Đặc biệt ngược 1D        ", block1dOppositeSpecial: true, blockWaveOpposite: "NONE", minRVolForSpecial: 0, cooldownHours: 6, tpTarget: "TP3", flatExitR: 0.35, earlyCutR: -0.45 });
  replay(frames, { label: "2. Chặn ngược Wave Master (TREND)     ", block1dOppositeSpecial: false, blockWaveOpposite: "TREND_ONLY", minRVolForSpecial: 0, cooldownHours: 6, tpTarget: "TP3", flatExitR: 0.35, earlyCutR: -0.45 });
  replay(frames, { label: "3. Chặn ngược Wave Master (ALL)       ", block1dOppositeSpecial: false, blockWaveOpposite: "ALL", minRVolForSpecial: 0, cooldownHours: 6, tpTarget: "TP3", flatExitR: 0.35, earlyCutR: -0.45 });
  replay(frames, { label: "4. Kênh Đặc biệt đòi R-Vol >= 1.15x   ", block1dOppositeSpecial: false, blockWaveOpposite: "NONE", minRVolForSpecial: 1.15, cooldownHours: 6, tpTarget: "TP3", flatExitR: 0.35, earlyCutR: -0.45 });
  replay(frames, { label: "5. Cooldown 12h sau lệnh lỗ           ", block1dOppositeSpecial: false, blockWaveOpposite: "NONE", minRVolForSpecial: 0, cooldownHours: 12, tpTarget: "TP3", flatExitR: 0.35, earlyCutR: -0.45 });
  replay(frames, { label: "6. Chốt TP = TP2 (thay vì TP3 xa)     ", block1dOppositeSpecial: false, blockWaveOpposite: "NONE", minRVolForSpecial: 0, cooldownHours: 6, tpTarget: "TP2", flatExitR: 0.35, earlyCutR: -0.45 });
  replay(frames, { label: "7. Chốt TP = TP1 + Nâng FlatExit 0.55R", block1dOppositeSpecial: false, blockWaveOpposite: "NONE", minRVolForSpecial: 0, cooldownHours: 6, tpTarget: "TP1", flatExitR: 0.55, earlyCutR: -0.45 });
  replay(frames, { label: "8. TỔ HỢP (1 + 3 + 4 + 5 + 6)         ", block1dOppositeSpecial: true, blockWaveOpposite: "ALL", minRVolForSpecial: 1.15, cooldownHours: 12, tpTarget: "TP2", flatExitR: 0.45, earlyCutR: -0.45 });
  replay(frames, { label: "9. TỔ HỢP (1 + 3 + 5 + TP1)           ", block1dOppositeSpecial: true, blockWaveOpposite: "ALL", minRVolForSpecial: 0, cooldownHours: 12, tpTarget: "TP1", flatExitR: 0.45, earlyCutR: -0.45 });
}

main();
