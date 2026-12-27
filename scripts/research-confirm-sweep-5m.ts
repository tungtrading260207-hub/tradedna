import fs from "node:fs";
import path from "node:path";
import { getLiquidation } from "../src/core/orderRisk";
import type { RingBufferCandle } from "../electron/core/ringBuffer";

interface CoinEval5m {
  symbol: string;
  sector: string;
  curPrice: number;
  rsVsBtc24h: number;
  bias1d: "LONG" | "SHORT" | "NEUTRAL";
  bias1h: "LONG" | "SHORT" | "NEUTRAL";
  trueProb1h: number;
  atr1h: number;
  slLong: number;
  slShort: number;
  tpLong: number;
  tpShort: number;
  entry5mLong: number;
  entry5mShort: number;
  bias5m: "LONG" | "SHORT" | "NEUTRAL";
  pocPrice: number;
  smartBias: number;
}

interface StepFrame {
  t: number;
  nextT: number;
  dayKey: string;
  btcEfficiency24h: number;
  neutralRatio: number;
  evals: Record<string, CoinEval5m>;
}

const TAKER_PLUS_SLIP = 0.0008;
const MAKER_FEE = 0.0002;

function simSweep(
  steps: StepFrame[],
  m5Map: Map<string, RingBufferCandle[]>,
  h1Map: Map<string, RingBufferCandle[]>,
  opts: {
    label: string;
    minRs: number;
    minProb: number;
    minSmart: number;
    minEff: number;
    maxPerSector: number;
    maxOpen: number;
    minProfitR: number;
    cutLossConfirmHours: number; // số giờ đảo chiều liên tiếp mới cắt sớm (<0 nghĩa là giữ SL gốc)
    cooldownHoursAfterExit: number;
    slScale: number; // nhân thêm vào khoảng cách SL (ví dụ 1.2)
  }
) {
  let equity = 10_000;
  let peak = 10_000;
  let maxDd = 0;
  let lossStreak = 0;
  const cooldownUntil = new Map<string, number>();

  const openPositions: Array<{
    symbol: string;
    sector: string;
    side: "LONG" | "SHORT";
    entryPrice: number;
    slPrice: number;
    tpPrice: number;
    slDist: number;
    qty: number;
    flipCount: number;
  }> = [];
  const closed: Array<{ netPnl: number; reason: string }> = [];
  const dailyPnl = new Map<string, number>();

  const recordClose = (sym: string, t: number, dayKey: string, netPnl: number, reason: string) => {
    equity += netPnl;
    dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
    closed.push({ netPnl, reason });
    if (netPnl > 0) lossStreak = 0;
    else {
      lossStreak++;
      if (opts.cooldownHoursAfterExit > 0) {
        cooldownUntil.set(sym, t + opts.cooldownHoursAfterExit * 3600_000);
      }
    }
  };

  for (const step of steps) {
    const { t, nextT, dayKey, btcEfficiency24h, neutralRatio, evals } = step;

    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      const ev = evals[pos.symbol];
      if (!ev) continue;
      const curPrice = ev.curPrice;
      const rawPnl =
        pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
      const rMult =
        pos.slDist > 0
          ? (pos.side === "LONG" ? curPrice - pos.entryPrice : pos.entryPrice - curPrice) / pos.slDist
          : 0;

      const flipped1h = ev.bias1h !== "NEUTRAL" && ev.bias1h !== pos.side && ev.trueProb1h >= 60;
      const flat1h = ev.bias1h === "NEUTRAL";
      const smartAgainst =
        (pos.side === "LONG" && ev.smartBias <= -0.4) || (pos.side === "SHORT" && ev.smartBias >= 0.4);

      if (rMult >= opts.minProfitR && (flipped1h || flat1h || smartAgainst)) {
        const fee = (pos.entryPrice + curPrice) * pos.qty * TAKER_PLUS_SLIP;
        recordClose(pos.symbol, t, dayKey, rawPnl - fee, "FORECAST_PROFIT");
        openPositions.splice(i, 1);
        continue;
      }

      if (opts.cutLossConfirmHours > 0 && rMult < 0 && (flipped1h || smartAgainst)) {
        pos.flipCount++;
        if (pos.flipCount >= opts.cutLossConfirmHours) {
          const fee = (pos.entryPrice + curPrice) * pos.qty * TAKER_PLUS_SLIP;
          recordClose(pos.symbol, t, dayKey, rawPnl - fee, "FORECAST_CUT");
          openPositions.splice(i, 1);
        }
      } else {
        pos.flipCount = 0;
      }
    }

    const dayLoss = dailyPnl.get(dayKey) ?? 0;
    const killSwitch = dayLoss <= -(equity * 0.05);
    const regimeBlocked = btcEfficiency24h < opts.minEff || neutralRatio > 0.75;
    const riskPct = lossStreak >= 3 ? 1.0 : 2.0;

    const watchPullback: Array<{
      ev: CoinEval5m;
      side: "LONG" | "SHORT";
      entryZone: number;
      sl: number;
      tp: number;
      lev: number;
    }> = [];

    if (!killSwitch && !regimeBlocked && openPositions.length < opts.maxOpen) {
      const cands: Array<{
        ev: CoinEval5m;
        side: "LONG" | "SHORT";
        entryZone: number;
        immediate: boolean;
        sl: number;
        tp: number;
        score: number;
      }> = [];

      for (const ev of Object.values(evals)) {
        if (openPositions.some((p) => p.symbol === ev.symbol)) continue;
        if ((cooldownUntil.get(ev.symbol) ?? 0) > t) continue;
        if (ev.bias1h === "NEUTRAL" || ev.trueProb1h < opts.minProb) continue;
        const side = ev.bias1h;
        if (ev.bias1d !== side) continue;
        if (side === "LONG" && (ev.rsVsBtc24h < opts.minRs || ev.smartBias < opts.minSmart)) continue;
        if (side === "SHORT" && (ev.rsVsBtc24h > -opts.minRs || ev.smartBias > -opts.minSmart)) continue;

        const entryZone = side === "LONG" ? ev.entry5mLong : ev.entry5mShort;
        const rawSl = side === "LONG" ? ev.slLong : ev.slShort;
        const baseGap = Math.abs(entryZone - rawSl) * opts.slScale;
        const sl = side === "LONG" ? entryZone - baseGap : entryZone + baseGap;
        const tp = side === "LONG" ? ev.tpLong : ev.tpShort;
        const reward = side === "LONG" ? tp - entryZone : entryZone - tp;
        if (baseGap <= 0 || reward <= 0) continue;
        const rr = reward / baseGap;
        if (rr < 1.35) continue;

        if (ev.pocPrice > 0) {
          if (side === "LONG" && entryZone < ev.pocPrice && ev.pocPrice - entryZone < baseGap * 0.35) continue;
          if (side === "SHORT" && entryZone > ev.pocPrice && entryZone - ev.pocPrice < baseGap * 0.35) continue;
        }

        const drift = Math.abs(ev.curPrice - entryZone) / entryZone;
        const immediate = drift <= 0.005 && ev.bias5m === side;
        const score = rr * (ev.trueProb1h / 100) * (1 + Math.abs(ev.rsVsBtc24h) / 10);
        cands.push({ ev, side, entryZone, immediate, sl, tp, score });
      }

      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (openPositions.length >= opts.maxOpen) break;
        if (openPositions.filter((p) => p.sector === c.ev.sector).length >= opts.maxPerSector) continue;

        const slDist = Math.abs(c.entryZone - c.sl);
        const slDistPct = (slDist / c.entryZone) * 100;
        let lev = Math.max(1, Math.min(20, Math.floor(100 / (slDistPct + 0.6))));
        while (lev > 1) {
          const liq = getLiquidation(c.entryZone, lev, c.side);
          const safe = c.side === "LONG" ? liq < c.sl * 0.995 : liq > c.sl * 1.005;
          if (safe) break;
          lev--;
        }

        if (c.immediate) {
          let qty = (equity * (riskPct / 100)) / slDist;
          const maxNotional = equity * 0.9 * lev;
          if (qty * c.entryZone > maxNotional) qty = maxNotional / c.entryZone;
          if (qty > 0) {
            openPositions.push({
              symbol: c.ev.symbol,
              sector: c.ev.sector,
              side: c.side,
              entryPrice: c.entryZone,
              slPrice: c.sl,
              tpPrice: c.tp,
              slDist,
              qty,
              flipCount: 0,
            });
          }
        } else {
          watchPullback.push({ ev: c.ev, side: c.side, entryZone: c.entryZone, sl: c.sl, tp: c.tp, lev });
        }
      }
    }

    const bars5mMap = new Map<string, RingBufferCandle[]>();
    for (const sym of new Set([...openPositions.map((p) => p.symbol), ...watchPullback.map((w) => w.ev.symbol)])) {
      bars5mMap.set(
        sym,
        (m5Map.get(sym) ?? []).filter((b) => b.openTime > t && b.closeTime <= nextT)
      );
    }

    for (let mIdx = 0; mIdx < 12; mIdx++) {
      for (let i = openPositions.length - 1; i >= 0; i--) {
        const pos = openPositions[i];
        const b = bars5mMap.get(pos.symbol)?.[mIdx];
        if (!b) continue;
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;
        if (hitSl || hitTp) {
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const rawPnl =
            pos.side === "LONG" ? (exitPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - exitPrice) * pos.qty;
          const fee =
            pos.entryPrice * pos.qty * TAKER_PLUS_SLIP +
            exitPrice * pos.qty * (hitSl ? TAKER_PLUS_SLIP : MAKER_FEE);
          recordClose(pos.symbol, b.closeTime, dayKey, rawPnl - fee, hitSl ? "SL" : "TP");
          openPositions.splice(i, 1);
        }
      }

      if (!killSwitch && !regimeBlocked && openPositions.length < opts.maxOpen) {
        for (const w of watchPullback) {
          if (openPositions.length >= opts.maxOpen) break;
          if (openPositions.some((p) => p.symbol === w.ev.symbol)) continue;
          if (openPositions.filter((p) => p.sector === w.ev.sector).length >= opts.maxPerSector) continue;
          const b = bars5mMap.get(w.ev.symbol)?.[mIdx];
          if (!b) continue;
          const hitZone =
            w.side === "LONG"
              ? b.low <= w.entryZone * 1.003 && b.close > w.sl
              : b.high >= w.entryZone * 0.997 && b.close < w.sl;
          if (hitZone) {
            const slDist = Math.abs(w.entryZone - w.sl);
            let qty = (equity * (riskPct / 100)) / slDist;
            const maxNotional = equity * 0.9 * w.lev;
            if (qty * w.entryZone > maxNotional) qty = maxNotional / w.entryZone;
            if (qty > 0) {
              openPositions.push({
                symbol: w.ev.symbol,
                sector: w.ev.sector,
                side: w.side,
                entryPrice: w.entryZone,
                slPrice: w.sl,
                tpPrice: w.tp,
                slDist,
                qty,
                flipCount: 0,
              });
            }
          }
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
    equity += rawPnl - (pos.entryPrice + last) * pos.qty * TAKER_PLUS_SLIP;
    closed.push({ netPnl: rawPnl, reason: "END" });
  }

  const wins = closed.filter((c) => c.netPnl > 0);
  const losses = closed.filter((c) => c.netPnl <= 0);
  const gw = wins.reduce((s, c) => s + c.netPnl, 0);
  const gl = Math.abs(losses.reduce((s, c) => s + c.netPnl, 0));
  const pf = gl > 0 ? gw / gl : gw > 0 ? 99 : 0;
  const reasons: Record<string, number> = {};
  for (const c of closed) reasons[c.reason] = (reasons[c.reason] ?? 0) + 1;
  return {
    label: opts.label,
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
  const steps: StepFrame[] = JSON.parse(
    fs.readFileSync(path.join(cacheDir, "_confirm_30d_1h_5m_steps.json"), "utf-8")
  );
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json") && !f.startsWith("_"));
  const h1Map = new Map<string, RingBufferCandle[]>();
  const m5Map = new Map<string, RingBufferCandle[]>();
  for (const f of files) {
    const c = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf-8"));
    h1Map.set(c.symbol, c.h1);
    m5Map.set(c.symbol, c.m5);
  }

  const tests = [
    { label: "S3_BASE: Prob>=65% + Max1/nganh + Cooldown 6h + Exit 0.35R", minRs: 1.5, minProb: 65, minSmart: 0.05, minEff: 0.15, maxPerSector: 1, maxOpen: 4, minProfitR: 0.35, cutLossConfirmHours: 2, cooldownHoursAfterExit: 6, slScale: 1.0 },
    { label: "S3_A: Prob>=65% + Max1/nganh + Cooldown 6h + Exit 0.40R", minRs: 1.5, minProb: 65, minSmart: 0.05, minEff: 0.15, maxPerSector: 1, maxOpen: 4, minProfitR: 0.40, cutLossConfirmHours: 2, cooldownHoursAfterExit: 6, slScale: 1.0 },
    { label: "S3_B: Prob>=65% + Max1/nganh + Cooldown 6h + Exit 0.45R", minRs: 1.5, minProb: 65, minSmart: 0.05, minEff: 0.15, maxPerSector: 1, maxOpen: 4, minProfitR: 0.45, cutLossConfirmHours: 2, cooldownHoursAfterExit: 6, slScale: 1.0 },
    { label: "S3_C: Prob>=68% + Max1/nganh + Cooldown 6h + Exit 0.35R", minRs: 1.5, minProb: 68, minSmart: 0.05, minEff: 0.15, maxPerSector: 1, maxOpen: 4, minProfitR: 0.35, cutLossConfirmHours: 2, cooldownHoursAfterExit: 6, slScale: 1.0 },
    { label: "S3_D: Prob>=65% + Max2/nganh + Cooldown 6h + Exit 0.35R", minRs: 1.5, minProb: 65, minSmart: 0.05, minEff: 0.15, maxPerSector: 2, maxOpen: 4, minProfitR: 0.35, cutLossConfirmHours: 2, cooldownHoursAfterExit: 6, slScale: 1.0 },
  ];

  console.log("\n=== KIEM CHUNG CHUYEN SAU S3 TREN 1H + 5M (40 MA x 30 NGAY) ===");
  for (const t of tests) {
    const r = simSweep(steps, m5Map, h1Map, t);
    console.log(
      `[${r.label}]\n  30 NGAY (1H+5M): $${r.equity.toFixed(2)} (${r.retPct >= 0 ? "+" : ""}${r.retPct.toFixed(2)}%) | Lenh: ${r.trades} | Win: ${r.winrate.toFixed(1)}% | PF: ${r.pf.toFixed(2)} | MaxDD: ${r.maxDd.toFixed(2)}% |`,
      r.reasons
    );
  }

  // Kiểm tra chéo S3_BASE trên 90 ngày (m15)
  const steps90: StepFrame[] = JSON.parse(
    fs.readFileSync(path.join(cacheDir, "_enhanced_steps_90d.json"), "utf-8")
  );
  const m15Map = new Map<string, RingBufferCandle[]>();
  for (const f of files) {
    const c = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf-8"));
    m15Map.set(c.symbol, c.m15);
  }
  console.log("\n=== KIEM TRA CHEO TREN 90 NGAY (40 MA x 3 THANG) ===");
  for (const t of tests.slice(0, 3)) {
    // Với bước 3h trên 90d: cutLossConfirmHours=1 tương đương ~3h, cooldown 6h, dùng m15Map
    const r90 = simSweep(
      steps90.map((s) => ({
        ...s,
        evals: Object.fromEntries(
          Object.entries(s.evals).map(([k, v]: [string, any]) => [
            k,
            {
              ...v,
              entry5mLong: v.curPrice,
              entry5mShort: v.curPrice,
              bias5m: v.bias1h,
            },
          ])
        ),
      })),
      m15Map,
      h1Map,
      { ...t, cutLossConfirmHours: 1 }
    );
    console.log(
      `[${t.label}]\n  90 NGAY (3H+15M): $${r90.equity.toFixed(2)} (${r90.retPct >= 0 ? "+" : ""}${r90.retPct.toFixed(2)}%) | Lenh: ${r90.trades} | Win: ${r90.winrate.toFixed(1)}% | PF: ${r90.pf.toFixed(2)} | MaxDD: ${r90.maxDd.toFixed(2)}%`
    );
  }
}

main();
