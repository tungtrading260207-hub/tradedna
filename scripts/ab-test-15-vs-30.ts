import pLimit from "p-limit";
import { runChronoFractalAnalysis, runQuantumKineticFractal30 } from "../src/core/chronoFractalEngine";
import type { Kline } from "../src/core/marketEngine";
import { getLiquidation } from "../src/core/orderRisk";
import { CircuitBreaker } from "../electron/core/circuitBreaker";
import { type RingBufferCandle } from "../electron/core/ringBuffer";
import { BinanceFapiClient } from "../electron/market/binanceFapi";
import { filterAndGroupBySector } from "../electron/market/junkFilter";
import { DEFAULT_ENGINE_CONFIG } from "../electron/storage/sqlite";

async function fetchDeepKlines(
  symbol: string,
  interval: "1d" | "1h" | "5m",
  totalBars: number
): Promise<RingBufferCandle[]> {
  const all: RingBufferCandle[] = [];
  let endTime: number | undefined = undefined;
  while (all.length < totalBars) {
    const need = Math.min(1500, totalBars - all.length);
    const qs = endTime ? `&endTime=${endTime}` : "";
    const url = `https://fapi.binance.com/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${need}${qs}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) break;
    const raw = (await res.json()) as Array<Array<string | number>>;
    if (!Array.isArray(raw) || raw.length === 0) break;
    const chunk: RingBufferCandle[] = raw.map((d) => ({
      openTime: Number(d[0]),
      open: Number(d[1]),
      high: Number(d[2]),
      low: Number(d[3]),
      close: Number(d[4]),
      volume: Number(d[5]),
      closeTime: Number(d[6]),
      quoteVolume: d[7] !== undefined ? Number(d[7]) : undefined,
      takerBuyQuoteVolume: d[10] !== undefined ? Number(d[10]) : undefined,
    }));
    all.unshift(...chunk);
    endTime = chunk[0].openTime - 1;
    if (chunk.length < need) break;
    await new Promise((r) => setTimeout(r, 100));
  }
  const map = new Map<number, RingBufferCandle>();
  for (const b of all) map.set(b.openTime, b);
  return Array.from(map.values()).sort((a, b) => a.openTime - b.openTime);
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
    takerBuyQuoteVolume: b.takerBuyQuoteVolume,
  }));
}

interface SimConfig {
  label: string;
  futureBars: 15 | 30;
  useBreakevenTp1: boolean;
  useSmartEarlyExit: boolean;
}

type TfCacheMap = Map<string, { bias: "LONG" | "SHORT" | "NEUTRAL"; prob: number; ret: number; atr: number; bars: Kline[] }>;

function runSimulation(
  simCfg: SimConfig,
  symbols: string[],
  data1d: Map<string, RingBufferCandle[]>,
  data1h: Map<string, RingBufferCandle[]>,
  data5m: Map<string, RingBufferCandle[]>,
  ref1h: RingBufferCandle[],
  startIdx: number,
  endIdx: number,
  sharedCache: TfCacheMap
) {
  let equity = 10_000;
  let peak = 10_000;
  let maxDd = 0;

  interface Pos {
    symbol: string;
    side: "LONG" | "SHORT";
    entryPrice: number;
    slPrice: number;
    tp1Price: number;
    tp3Price: number;
    breakevenMoved: boolean;
    qty: number;
    flipCount: number;
  }

  const openPositions: Pos[] = [];
  const closed: Array<{ netPnl: number; reason: string; directionalCorrect: boolean }> = [];
  const dailyPnl = new Map<string, number>();

  const tfCache = sharedCache;

  const analyze = (sym: string, iv: "1d" | "1h" | "5m", slice: RingBufferCandle[], thr: number) => {
    const last = slice[slice.length - 1];
    const key = `${sym}:${iv}:${last.openTime}`;
    const hit = tfCache.get(key);
    if (hit) return hit;

    const klines = toKlines(slice);
    const res =
      simCfg.futureBars === 30
        ? runQuantumKineticFractal30(klines, { futureBarsCount: 30, isCrypto: true, lookbackHistory: klines.length })
        : runChronoFractalAnalysis(klines, { futureBarsCount: 15, isCrypto: true, lookbackHistory: klines.length });
    const dom = res.scenarios.find((s) => s.id === "DOMINANT") ?? res.scenarios[0];
    const ret = dom?.expectedReturnPct ?? 0;
    const bias: "LONG" | "SHORT" | "NEUTRAL" = ret >= thr ? "LONG" : ret <= -thr ? "SHORT" : "NEUTRAL";
    const val = {
      bias,
      prob: dom?.probability ?? 0,
      ret,
      atr: res.atrNow || last.close * 0.015,
      bars: (dom?.bars ?? []) as Kline[],
    };
    tfCache.set(key, val);
    return val;
  };

  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const ptr5m = new Map<string, number>();

  for (let step = startIdx; step < endIdx; step += 2) {
    const t = ref1h[step].closeTime;
    const nextT = ref1h[Math.min(endIdx, step + 2)].closeTime;
    const dayKey = new Date(t).toISOString().slice(0, 10);

    const setups: Array<{
      symbol: string;
      score: number;
      side: "LONG" | "SHORT";
      price: number;
      sl: number;
      tp1: number;
      tp3: number;
      lev: number;
      trigger: boolean;
      a1h: ReturnType<typeof analyze>;
      a5m: ReturnType<typeof analyze>;
    }> = [];

    for (const sym of symbols) {
      const arr1d = data1d.get(sym) ?? [];
      const arr1h = data1h.get(sym) ?? [];
      const arr5m = data5m.get(sym) ?? [];

      let i1d = ptr1d.get(sym) ?? 0;
      while (i1d < arr1d.length && arr1d[i1d].closeTime <= t) i1d++;
      ptr1d.set(sym, i1d);

      let i1h = ptr1h.get(sym) ?? 0;
      while (i1h < arr1h.length && arr1h[i1h].closeTime <= t) i1h++;
      ptr1h.set(sym, i1h);

      let i5m = ptr5m.get(sym) ?? 0;
      while (i5m < arr5m.length && arr5m[i5m].closeTime <= t) i5m++;
      ptr5m.set(sym, i5m);

      const s1d = arr1d.slice(Math.max(0, i1d - 500), i1d);
      const s1h = arr1h.slice(Math.max(0, i1h - 500), i1h);
      const s5m = arr5m.slice(Math.max(0, i5m - 500), i5m);
      if (s1d.length < 120 || s1h.length < 120 || s5m.length < 120) continue;

      const a1d = analyze(sym, "1d", s1d, 1.5);
      const a1h = analyze(sym, "1h", s1h, 1.2);
      const a5m = analyze(sym, "5m", s5m, 0.35);

      const curPrice = s5m[s5m.length - 1].close;
      const side = a1h.bias;
      const isLong = side !== "SHORT";

      let sl = curPrice * (isLong ? 0.96 : 1.04);
      let tp1 = curPrice * (isLong ? 1.02 : 0.98);
      let tp3 = curPrice * (isLong ? 1.05 : 0.95);
      let entry = curPrice;

      if (a1h.bars.length > 0 && side !== "NEUTRAL") {
        const minBody = Math.min(...a1h.bars.map((b) => Math.min(b.open, b.close)));
        const maxBody = Math.max(...a1h.bars.map((b) => Math.max(b.open, b.close)));
        const minWick = Math.min(...a1h.bars.map((b) => b.low));
        const maxWick = Math.max(...a1h.bars.map((b) => b.high));
        const buf = ((maxWick - minWick) / a1h.bars.length) * 0.5;
        const minSlGap = Math.max(curPrice * 0.012, a1h.atr * 1.2);
        const maxSlGap = curPrice * 0.08;

        if (isLong) {
          entry = minBody > 0 && minBody <= curPrice * 1.015 ? minBody : curPrice;
          tp3 = maxBody > entry ? maxBody : entry * 1.06;
          tp1 = entry + (tp3 - entry) * 0.382;
          sl = entry - Math.max(minSlGap, Math.min(maxSlGap, entry - (minWick - buf)));
        } else {
          entry = maxBody > 0 && maxBody >= curPrice * 0.985 ? maxBody : curPrice;
          tp3 = minBody > 0 && minBody < entry ? minBody : entry * 0.94;
          tp1 = entry - (entry - tp3) * 0.382;
          sl = entry + Math.max(minSlGap, Math.min(maxSlGap, maxWick + buf - entry));
        }
      }

      const risk = Math.abs(entry - sl);
      const rr = risk > 0 ? Math.abs(tp3 - entry) / risk : 1;
      const slPct = (risk / entry) * 100;
      const atrPct = Math.max(1.5, (a1h.atr / curPrice) * 100);
      let lev = Math.max(1, Math.min(20, Math.floor(100 / Math.max(1, slPct + atrPct + 1))));
      while (lev > 1) {
        const liq = getLiquidation(entry, lev, isLong ? "LONG" : "SHORT");
        if (Math.abs(liq - sl) >= sl * 0.015 && (isLong ? liq < sl : liq > sl)) break;
        lev--;
      }

      const is1dOpp = side !== "NEUTRAL" && a1d.bias !== "NEUTRAL" && a1d.bias !== side;
      const drift = (Math.abs(curPrice - entry) / entry) * 100;
      const score = Math.round(
        (a1h.prob / 100) * 35 + (a1d.bias === side ? 25 : a1d.bias === "NEUTRAL" ? 12 : 0) + (a5m.bias === side ? 15 : 0) + Math.min(15, rr * 5)
      );
      const trigger =
        side !== "NEUTRAL" &&
        !is1dOpp &&
        a1h.prob >= 60 &&
        rr >= 1.5 &&
        score >= 68 &&
        drift <= 1.2 &&
        a5m.bias === side;

      setups.push({
        symbol: sym,
        score,
        side: isLong ? "LONG" : "SHORT",
        price: curPrice,
        sl,
        tp1,
        tp3,
        lev,
        trigger,
        a1h,
        a5m,
      });
    }

    // Quản lý thoát sớm theo dự phóng
    const setupMap = new Map(setups.map((s) => [s.symbol, s]));
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx];
      const st = setupMap.get(pos.symbol);
      if (!st) continue;

      const isOpp5m = st.a5m.bias !== "NEUTRAL" && st.a5m.bias !== pos.side && st.a5m.prob >= 56;
      const is1hWeakOrOpp = st.a1h.bias !== pos.side || st.a1h.prob < 54;
      const isOpp1hStrong = st.a1h.bias !== "NEUTRAL" && st.a1h.bias !== pos.side && st.a1h.prob >= 60;

      const shouldCountFlip = simCfg.useSmartEarlyExit
        ? isOpp5m && is1hWeakOrOpp && !pos.breakevenMoved
        : isOpp1hStrong && isOpp5m;

      if (shouldCountFlip) {
        pos.flipCount++;
        const threshold = simCfg.useSmartEarlyExit ? 1 : 3;
        if (pos.flipCount >= threshold) {
          const raw =
            pos.side === "LONG" ? (st.price - pos.entryPrice) * pos.qty : (pos.entryPrice - st.price) * pos.qty;
          const fee = (pos.entryPrice + st.price) * pos.qty * 0.0005;
          const netPnl = raw - fee;
          equity += netPnl;
          dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
          closed.push({ netPnl, reason: "EARLY_FORECAST_EXIT", directionalCorrect: netPnl > 0 });
          openPositions.splice(idx, 1);
        }
      } else {
        pos.flipCount = 0;
      }
    }

    // Mở lệnh mới
    const dPnl = dailyPnl.get(dayKey) ?? 0;
    if (dPnl > -(equity * 0.06)) {
      for (const s of setups.sort((a, b) => b.score - a.score)) {
        if (openPositions.length >= 5) break;
        if (openPositions.some((p) => p.symbol === s.symbol)) continue;
        if (!s.trigger) continue;
        const dist = Math.abs(s.price - s.sl);
        if (dist <= 0) continue;
        let qty = (equity * 0.02) / dist;
        const maxNotional = equity * 0.9 * s.lev;
        if (qty * s.price > maxNotional) qty = maxNotional / s.price;
        openPositions.push({
          symbol: s.symbol,
          side: s.side,
          entryPrice: s.price,
          slPrice: s.sl,
          tp1Price: s.tp1,
          tp3Price: s.tp3,
          breakevenMoved: false,
          qty,
          flipCount: 0,
        });
      }
    }

    // Mô phỏng nến 5M trong khoảng (t, nextT]
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx];
      const bars5m = (data5m.get(pos.symbol) ?? []).filter((b) => b.openTime > t && b.closeTime <= nextT);
      for (const b of bars5m) {
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp1 = pos.side === "LONG" ? b.high >= pos.tp1Price : b.low <= pos.tp1Price;
        const hitTp3 = pos.side === "LONG" ? b.high >= pos.tp3Price : b.low <= pos.tp3Price;

        if (hitSl) {
          const raw =
            pos.side === "LONG"
              ? (pos.slPrice - pos.entryPrice) * pos.qty
              : (pos.entryPrice - pos.slPrice) * pos.qty;
          const fee = (pos.entryPrice + pos.slPrice) * pos.qty * 0.0005;
          const netPnl = raw - fee;
          equity += netPnl;
          dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
          closed.push({
            netPnl,
            reason: pos.breakevenMoved ? "BREAKEVEN_EXIT" : "STOP_LOSS",
            directionalCorrect: netPnl > 0,
          });
          openPositions.splice(idx, 1);
          break;
        }

        if (simCfg.useBreakevenTp1 && !pos.breakevenMoved && hitTp1) {
          pos.breakevenMoved = true;
          pos.slPrice = pos.side === "LONG" ? pos.entryPrice * 1.0012 : pos.entryPrice * 0.9988;
        }

        if (hitTp3) {
          const raw =
            pos.side === "LONG"
              ? (pos.tp3Price - pos.entryPrice) * pos.qty
              : (pos.entryPrice - pos.tp3Price) * pos.qty;
          const fee = pos.entryPrice * pos.qty * 0.0005 + pos.tp3Price * pos.qty * 0.0002;
          const netPnl = raw - fee;
          equity += netPnl;
          dailyPnl.set(dayKey, (dailyPnl.get(dayKey) ?? 0) + netPnl);
          closed.push({ netPnl, reason: "TAKE_PROFIT", directionalCorrect: true });
          openPositions.splice(idx, 1);
          break;
        }
      }
    }

    if (equity > peak) peak = equity;
    const dd = ((peak - equity) / peak) * 100;
    if (dd > maxDd) maxDd = dd;
  }

  const wins = closed.filter((c) => c.netPnl > 0);
  const losses = closed.filter((c) => c.netPnl <= 0);
  const gw = wins.reduce((s, c) => s + c.netPnl, 0);
  const gl = Math.abs(losses.reduce((s, c) => s + c.netPnl, 0));
  const pf = gl > 0 ? gw / gl : 99;
  const pnl = equity - 10_000;

  return {
    label: simCfg.label,
    finalEquity: equity.toFixed(2),
    pnl: `${pnl >= 0 ? "+" : ""}$${pnl.toFixed(2)} (${((pnl / 10_000) * 100).toFixed(2)}%)`,
    trades: closed.length,
    winrate: `${closed.length > 0 ? ((wins.length / closed.length) * 100).toFixed(1) : 0}%`,
    pf: pf.toFixed(2),
    maxDd: `${maxDd.toFixed(2)}%`,
    slCount: closed.filter((c) => c.reason === "STOP_LOSS").length,
    beCount: closed.filter((c) => c.reason === "BREAKEVEN_EXIT").length,
    tpCount: closed.filter((c) => c.reason === "TAKE_PROFIT").length,
    earlyCount: closed.filter((c) => c.reason === "EARLY_FORECAST_EXIT").length,
  };
}

async function main() {
  const breaker = new CircuitBreaker({ name: "AB_TEST" });
  const client = new BinanceFapiClient(breaker);
  const limit = pLimit(3);

  const [tradableSet, tickers] = await Promise.all([
    client.fetchTradablePerpSymbols(),
    client.fetch24hrTickers(),
  ]);
  const filtered = filterAndGroupBySector(tickers, {
    minQuoteVolume24hUsdt: DEFAULT_ENGINE_CONFIG.minQuoteVolume24hUsdt,
    tradableSymbolsSet: tradableSet,
  });
  const symbols = filtered.cleanAssets.slice(0, 10).map((a) => a.symbol);
  console.log("Top 10 ma:", symbols.join(", "));

  const data1d = new Map<string, RingBufferCandle[]>();
  const data1h = new Map<string, RingBufferCandle[]>();
  const data5m = new Map<string, RingBufferCandle[]>();

  await Promise.all(
    symbols.map((sym) =>
      limit(async () => {
        const [b1d, b1h, b5m] = await Promise.all([
          fetchDeepKlines(sym, "1d", 500),
          fetchDeepKlines(sym, "1h", 1500),
          fetchDeepKlines(sym, "5m", 9500),
        ]);
        data1d.set(sym, b1d);
        data1h.set(sym, b1h);
        data5m.set(sym, b5m);
      })
    )
  );

  const ref1h = data1h.get(symbols[0]) ?? [];
  const endIdx = ref1h.length - 1;
  const startIdx = Math.max(200, endIdx - 720);

  const configs: SimConfig[] = [
    { label: "A. 15 phien (Hien tai)", futureBars: 15, useBreakevenTp1: false, useSmartEarlyExit: false },
    { label: "B. 30 phien (Quantum30)", futureBars: 30, useBreakevenTp1: false, useSmartEarlyExit: false },
    { label: "C. 15 phien + Breakeven TP1 + Thoat som", futureBars: 15, useBreakevenTp1: true, useSmartEarlyExit: true },
    { label: "D. 30 phien + Breakeven TP1 + Thoat som", futureBars: 30, useBreakevenTp1: true, useSmartEarlyExit: true },
  ];

  const cache15: TfCacheMap = new Map();
  const cache30: TfCacheMap = new Map();

  const rows = [];
  for (const c of configs) {
    console.log(`-> Dang chay: ${c.label}...`);
    const r = runSimulation(
      c,
      symbols,
      data1d,
      data1h,
      data5m,
      ref1h,
      startIdx,
      endIdx,
      c.futureBars === 30 ? cache30 : cache15
    );
    console.log("   Ket qua:", JSON.stringify(r));
    rows.push(r);
  }
  console.table(rows);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
