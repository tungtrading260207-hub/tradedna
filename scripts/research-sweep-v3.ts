import fs from "node:fs";
import path from "node:path";
import { getLiquidation } from "../src/core/orderRisk";
import type { RingBufferCandle } from "../electron/core/ringBuffer";

interface CoinEval {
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
  pocPrice: number;
  smartBias: number;
  takerBuyPct1h: number;
}

interface StepFrame {
  t: number;
  nextT: number;
  dayKey: string;
  btcEfficiency24h: number;
  neutralRatio: number;
  evals: Record<string, CoinEval>;
}

const TAKER_PLUS_SLIP = 0.0008;
const MAKER_FEE = 0.0002;

function sim(
  steps: StepFrame[],
  m15Map: Map<string, RingBufferCandle[]>,
  h1Map: Map<string, RingBufferCandle[]>,
  opts: {
    label: string;
    require1dAlign: boolean;
    minRsVsBtc: number;
    minBtcEff: number;
    maxNeutralRatio: number;
    minSmartAlign: number;
    minTakerGap: number;
    minProb1h: number;
    minRR: number;
    minProfitRToForecastExit: number;
    riskPct: number;
    maxOpen: number;
  }
) {
  let equity = 10_000;
  let peak = 10_000;
  let maxDd = 0;
  const openPositions: Array<{
    symbol: string;
    side: "LONG" | "SHORT";
    entryPrice: number;
    slPrice: number;
    tpPrice: number;
    slDist: number;
    qty: number;
  }> = [];
  const closed: Array<{ netPnl: number; reason: string }> = [];
  const dailyPnl = new Map<string, number>();

  for (const step of steps) {
    const { t, nextT, dayKey, btcEfficiency24h, neutralRatio, evals } = step;

    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      const ev = evals[pos.symbol];
      if (!ev) continue;
      const curPrice = ev.curPrice;
      const rawPnl =
        pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
      const rMultiple =
        pos.slDist > 0
          ? (pos.side === "LONG" ? curPrice - pos.entryPrice : pos.entryPrice - curPrice) / pos.slDist
          : 0;

      const flipped1h = ev.bias1h !== "NEUTRAL" && ev.bias1h !== pos.side && ev.trueProb1h >= 58;
      const flat1h = ev.bias1h === "NEUTRAL";
      const smartAgainst =
        (pos.side === "LONG" && ev.smartBias <= -0.4) || (pos.side === "SHORT" && ev.smartBias >= 0.4);

      const shouldExitProfit = rMultiple >= opts.minProfitRToForecastExit && (flipped1h || flat1h || smartAgainst);
      const shouldExitLoss = rMultiple < 0 && (flipped1h || smartAgainst);

      if (shouldExitProfit || shouldExitLoss) {
        const fee = (pos.entryPrice + curPrice) * pos.qty * TAKER_PLUS_SLIP;
        const netPnl = rawPnl - fee;
        equity += netPnl;
        dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
        closed.push({ netPnl, reason: shouldExitProfit ? "FORECAST_PROFIT" : "FORECAST_CUT" });
        openPositions.splice(i, 1);
      }
    }

    const dayLoss = dailyPnl.get(dayKey) ?? 0;
    const killSwitch = dayLoss <= -(equity * 0.05);
    const regimeBlocked = btcEfficiency24h < opts.minBtcEff || neutralRatio > opts.maxNeutralRatio;

    if (!killSwitch && !regimeBlocked && openPositions.length < opts.maxOpen) {
      const cands: Array<{ ev: CoinEval; side: "LONG" | "SHORT"; sl: number; tp: number; score: number }> = [];

      for (const ev of Object.values(evals)) {
        if (openPositions.some((p) => p.symbol === ev.symbol)) continue;
        if (ev.bias1h === "NEUTRAL" || ev.trueProb1h < opts.minProb1h) continue;
        const side = ev.bias1h;

        if (opts.require1dAlign && ev.bias1d !== side) continue;
        if (opts.minRsVsBtc > 0) {
          if (side === "LONG" && ev.rsVsBtc24h < opts.minRsVsBtc) continue;
          if (side === "SHORT" && ev.rsVsBtc24h > -opts.minRsVsBtc) continue;
        }
        if (opts.minSmartAlign > -9) {
          if (side === "LONG" && ev.smartBias < opts.minSmartAlign) continue;
          if (side === "SHORT" && ev.smartBias > -opts.minSmartAlign) continue;
        }
        if (opts.minTakerGap > 0) {
          if (side === "LONG" && ev.takerBuyPct1h < 50 + opts.minTakerGap) continue;
          if (side === "SHORT" && ev.takerBuyPct1h > 50 - opts.minTakerGap) continue;
        }

        const sl = side === "LONG" ? ev.slLong : ev.slShort;
        const tp = side === "LONG" ? ev.tpLong : ev.tpShort;
        const slDist = Math.abs(ev.curPrice - sl);
        const reward = side === "LONG" ? tp - ev.curPrice : ev.curPrice - tp;
        if (slDist <= 0 || reward <= 0) continue;
        const rr = reward / slDist;
        if (rr < opts.minRR) continue;

        if (ev.pocPrice > 0) {
          if (side === "LONG" && ev.curPrice < ev.pocPrice && ev.pocPrice - ev.curPrice < slDist * 0.35) continue;
          if (side === "SHORT" && ev.curPrice > ev.pocPrice && ev.curPrice - ev.pocPrice < slDist * 0.35) continue;
        }

        const score = rr * (ev.trueProb1h / 100) * (1 + Math.abs(ev.rsVsBtc24h) / 10);
        cands.push({ ev, side, sl, tp, score });
      }

      cands.sort((a, b) => b.score - a.score);
      for (const c of cands) {
        if (openPositions.length >= opts.maxOpen) break;
        const entryPrice = c.ev.curPrice;
        const slDist = Math.abs(entryPrice - c.sl);
        const slDistPct = (slDist / entryPrice) * 100;
        let lev = Math.max(1, Math.min(20, Math.floor(100 / (slDistPct + 0.6))));
        while (lev > 1) {
          const liq = getLiquidation(entryPrice, lev, c.side);
          const safe = c.side === "LONG" ? liq < c.sl * 0.995 : liq > c.sl * 1.005;
          if (safe) break;
          lev--;
        }
        let qty = (equity * (opts.riskPct / 100)) / slDist;
        const maxNotional = equity * 0.9 * lev;
        if (qty * entryPrice > maxNotional) qty = maxNotional / entryPrice;
        if (qty <= 0) continue;

        openPositions.push({
          symbol: c.ev.symbol,
          side: c.side,
          entryPrice,
          slPrice: c.sl,
          tpPrice: c.tp,
          slDist,
          qty,
        });
      }
    }

    for (let i = openPositions.length - 1; i >= 0; i--) {
      const pos = openPositions[i];
      const bars = (m15Map.get(pos.symbol) ?? []).filter((b) => b.openTime > t && b.closeTime <= nextT);
      for (const b of bars) {
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;
        if (hitSl || hitTp) {
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const rawPnl =
            pos.side === "LONG" ? (exitPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - exitPrice) * pos.qty;
          const fee =
            pos.entryPrice * pos.qty * TAKER_PLUS_SLIP +
            exitPrice * pos.qty * (hitSl ? TAKER_PLUS_SLIP : MAKER_FEE);
          const netPnl = rawPnl - fee;
          equity += netPnl;
          dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
          closed.push({ netPnl, reason: hitSl ? "SL" : "TP" });
          openPositions.splice(i, 1);
          break;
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
  return {
    label: opts.label,
    equity,
    retPct: ((equity - 10_000) / 10_000) * 100,
    trades: closed.length,
    winrate: closed.length > 0 ? (wins.length / closed.length) * 100 : 0,
    pf,
    maxDd,
  };
}

async function main() {
  const cacheDir = path.join(process.cwd(), "scripts", ".research-cache");
  const steps: StepFrame[] = JSON.parse(
    fs.readFileSync(path.join(cacheDir, "_enhanced_steps_90d.json"), "utf-8")
  );
  const files = fs.readdirSync(cacheDir).filter((f) => f.endsWith(".json") && !f.startsWith("_"));
  const h1Map = new Map<string, RingBufferCandle[]>();
  const m15Map = new Map<string, RingBufferCandle[]>();
  for (const f of files) {
    const c = JSON.parse(fs.readFileSync(path.join(cacheDir, f), "utf-8"));
    h1Map.set(c.symbol, c.h1);
    m15Map.set(c.symbol, c.m15);
  }

  const steps30d = steps.slice(-240); // 30 ngày cuối (240 * 3h = 720h)

  const tests = [
    {
      label: "P1: RS>=0.8 + Smart>=0.05 + Taker>=51% + Eff>=0.15 + Exit 0.25R (Risk 1.5%)",
      require1dAlign: true, minRsVsBtc: 0.8, minBtcEff: 0.15, maxNeutralRatio: 0.75, minSmartAlign: 0.05, minTakerGap: 1, minProb1h: 58, minRR: 1.5, minProfitRToForecastExit: 0.25, riskPct: 1.5, maxOpen: 5,
    },
    {
      label: "P2: RS>=1.0 + Smart>=0.10 + Taker>=52% + Eff>=0.15 + Exit 0.20R (Risk 1.5%)",
      require1dAlign: true, minRsVsBtc: 1.0, minBtcEff: 0.15, maxNeutralRatio: 0.75, minSmartAlign: 0.1, minTakerGap: 2, minProb1h: 58, minRR: 1.5, minProfitRToForecastExit: 0.2, riskPct: 1.5, maxOpen: 5,
    },
    {
      label: "P3: RS>=1.0 + Smart>=0.05 + Taker>=50% + Prob>=60% + RR>=1.6 + Exit 0.25R",
      require1dAlign: true, minRsVsBtc: 1.0, minBtcEff: 0.15, maxNeutralRatio: 0.75, minSmartAlign: 0.05, minTakerGap: 0, minProb1h: 60, minRR: 1.6, minProfitRToForecastExit: 0.25, riskPct: 2.0, maxOpen: 5,
    },
    {
      label: "P4: RS>=1.5 + Smart>=0.05 + Eff>=0.15 + Exit 0.25R (Risk 2%, Max 4 lenh)",
      require1dAlign: true, minRsVsBtc: 1.5, minBtcEff: 0.15, maxNeutralRatio: 0.75, minSmartAlign: 0.05, minTakerGap: 0, minProb1h: 58, minRR: 1.5, minProfitRToForecastExit: 0.25, riskPct: 2.0, maxOpen: 4,
    },
    {
      label: "P4_A: RS>=2.0 + Smart>=0.05 + Eff>=0.15 + Exit 0.25R (Risk 2%, Max 4 lenh)",
      require1dAlign: true, minRsVsBtc: 2.0, minBtcEff: 0.15, maxNeutralRatio: 0.75, minSmartAlign: 0.05, minTakerGap: 0, minProb1h: 58, minRR: 1.5, minProfitRToForecastExit: 0.25, riskPct: 2.0, maxOpen: 4,
    },
    {
      label: "P4_B: RS>=2.0 + Smart>=0.10 + Eff>=0.16 + Exit 0.30R (Risk 2%, Max 4 lenh)",
      require1dAlign: true, minRsVsBtc: 2.0, minBtcEff: 0.16, maxNeutralRatio: 0.75, minSmartAlign: 0.10, minTakerGap: 0, minProb1h: 58, minRR: 1.5, minProfitRToForecastExit: 0.30, riskPct: 2.0, maxOpen: 4,
    },
    {
      label: "P4_C: RS>=1.5 + Smart>=0.10 + Eff>=0.16 + Exit 0.35R (Risk 2%, Max 3 lenh)",
      require1dAlign: true, minRsVsBtc: 1.5, minBtcEff: 0.16, maxNeutralRatio: 0.75, minSmartAlign: 0.10, minTakerGap: 0, minProb1h: 58, minRR: 1.5, minProfitRToForecastExit: 0.35, riskPct: 2.0, maxOpen: 3,
    },
    {
      label: "P4_D: RS>=1.5 + Smart>=0.05 + Eff>=0.15 + Exit 0.30R (Risk 2%, Max 5 lenh)",
      require1dAlign: true, minRsVsBtc: 1.5, minBtcEff: 0.15, maxNeutralRatio: 0.75, minSmartAlign: 0.05, minTakerGap: 0, minProb1h: 58, minRR: 1.5, minProfitRToForecastExit: 0.30, riskPct: 2.0, maxOpen: 5,
    },
    {
      label: "P5: RS>=0.8 + Smart>=0.05 + Eff>=0.15 + Khong bat buoc 1D + Exit 0.25R",
      require1dAlign: false, minRsVsBtc: 0.8, minBtcEff: 0.15, maxNeutralRatio: 0.75, minSmartAlign: 0.05, minTakerGap: 0, minProb1h: 58, minRR: 1.5, minProfitRToForecastExit: 0.25, riskPct: 1.5, maxOpen: 5,
    },
  ];

  console.log("\n=== KET QUA QUET DOT PHA TREN 40 MA (90 NGAY VA RIENG 30 NGAY CUOI) ===");
  for (const t of tests) {
    const r90 = sim(steps, m15Map, h1Map, t);
    const r30 = sim(steps30d, m15Map, h1Map, t);
    console.log(`\n[${t.label}]`);
    console.log(
      `  90 NGAY: $${r90.equity.toFixed(2)} (${r90.retPct >= 0 ? "+" : ""}${r90.retPct.toFixed(2)}%) | ${r90.trades} lenh | Win ${r90.winrate.toFixed(1)}% | PF ${r90.pf.toFixed(2)} | MaxDD ${r90.maxDd.toFixed(2)}%`
    );
    console.log(
      `  30 NGAY: $${r30.equity.toFixed(2)} (${r30.retPct >= 0 ? "+" : ""}${r30.retPct.toFixed(2)}%) | ${r30.trades} lenh | Win ${r30.winrate.toFixed(1)}% | PF ${r30.pf.toFixed(2)} | MaxDD ${r30.maxDd.toFixed(2)}%`
    );
  }
}

main();
