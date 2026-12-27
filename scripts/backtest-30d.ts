import pLimit from "p-limit";
import { CircuitBreaker } from "../electron/core/circuitBreaker";
import { CandleRingBuffer, type RingBufferCandle } from "../electron/core/ringBuffer";
import { MultiTimeframeForecastEngine } from "../electron/forecast/multiTimeframeEngine";
import { BinanceFapiClient } from "../electron/market/binanceFapi";
import { filterAndGroupBySector } from "../electron/market/junkFilter";
import { DEFAULT_ENGINE_CONFIG } from "../electron/storage/sqlite";

interface SimPosition {
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  slPrice: number;
  tp1Price: number;
  tpPrice: number;
  breakevenMoved: boolean;
  qty: number;
  leverage: number;
  entryTime: number;
  flipCount: number;
  profitExhaustCount: number;
}

interface ClosedSimTrade {
  symbol: string;
  side: "LONG" | "SHORT";
  entryPrice: number;
  exitPrice: number;
  netPnl: number;
  reason: string;
  entryTime: number;
  exitTime: number;
}

async function fetchDeepKlines(
  client: BinanceFapiClient,
  symbol: string,
  interval: "1d" | "1h" | "5m",
  totalBars: number
): Promise<RingBufferCandle[]> {
  const all: RingBufferCandle[] = [];
  let endTime: number | undefined = undefined;
  const maxChunk = 1500;

  while (all.length < totalBars) {
    const need = Math.min(maxChunk, totalBars - all.length);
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
      tradesCount: d[8] !== undefined ? Number(d[8]) : undefined,
      takerBuyVolume: d[9] !== undefined ? Number(d[9]) : undefined,
      takerBuyQuoteVolume: d[10] !== undefined ? Number(d[10]) : undefined,
    }));

    all.unshift(...chunk);
    endTime = chunk[0].openTime - 1;
    if (chunk.length < need) break;
    await new Promise((r) => setTimeout(r, 120));
  }

  // Khử trùng lặp và sắp xếp tăng dần theo openTime
  const map = new Map<number, RingBufferCandle>();
  for (const b of all) map.set(b.openTime, b);
  return Array.from(map.values()).sort((a, b) => a.openTime - b.openTime);
}

async function main() {
  const breaker = new CircuitBreaker({ name: "BACKTEST_FAPI" });
  const client = new BinanceFapiClient(breaker);
  const limit = pLimit(3);

  console.log("1. Dang lay danh sach Top 10 ma thanh khoan cao nhat Binance Futures...");
  const [tradableSet, tickers, vndRate] = await Promise.all([
    client.fetchTradablePerpSymbols(),
    client.fetch24hrTickers(),
    client.fetchUsdtVndRate(),
  ]);

  const filtered = filterAndGroupBySector(tickers, {
    minQuoteVolume24hUsdt: DEFAULT_ENGINE_CONFIG.minQuoteVolume24hUsdt,
    tradableSymbolsSet: tradableSet,
  });

  // Lấy Top 10 mã thanh khoản cao nhất để kéo đủ 30 ngày nến 5M (9,500 nến/mã)
  const testAssets = filtered.cleanAssets.slice(0, 10);
  console.log("-> Top 10 ma kiem thu:", testAssets.map((a) => a.symbol).join(", "));

  const data1d = new Map<string, RingBufferCandle[]>();
  const data1h = new Map<string, RingBufferCandle[]>();
  const data5m = new Map<string, RingBufferCandle[]>();

  console.log("2. Dang tai du lieu lich su that (1D: 500 nen, 1H: 1500 nen, 5M: 9500 nen)...");
  await Promise.all(
    testAssets.map((asset) =>
      limit(async () => {
        const [b1d, b1h, b5m] = await Promise.all([
          fetchDeepKlines(client, asset.symbol, "1d", 500),
          fetchDeepKlines(client, asset.symbol, "1h", 1500),
          fetchDeepKlines(client, asset.symbol, "5m", 9500),
        ]);
        data1d.set(asset.symbol, b1d);
        data1h.set(asset.symbol, b1h);
        data5m.set(asset.symbol, b5m);
      })
    )
  );

  // Xác định cửa sổ 30 ngày gần nhất dựa trên nến 1H của BTCUSDT (hoặc mã đầu tiên)
  const ref1h = data1h.get(testAssets[0].symbol) ?? [];
  if (ref1h.length < 900) {
    throw new Error("Du lieu 1H khong du de chay Walk-Forward 30 ngay.");
  }

  const endIdx = ref1h.length - 1;
  const startIdx = Math.max(200, endIdx - 720); // 720 gio = 30 ngay
  const startTimeMs = ref1h[startIdx].closeTime;
  const endTimeMs = ref1h[endIdx].closeTime;

  console.log(
    `3. Bat dau Walk-Forward Backtest (Zero Look-Ahead): ${new Date(startTimeMs).toISOString()} -> ${new Date(endTimeMs).toISOString()}`
  );

  const forecastEngine = new MultiTimeframeForecastEngine();
  const cfg = {
    ...DEFAULT_ENGINE_CONFIG,
    riskPct: 2,
    maxOpenPositions: 5,
    dailyMaxDrawdownPct: 6,
    autoTradeEnabled: true,
  };

  let equity = 10_000;
  let peakEquity = 10_000;
  let maxDrawdownPct = 0;
  const openPositions: SimPosition[] = [];
  const closedTrades: ClosedSimTrade[] = [];
  const dailyPnlMap = new Map<string, number>();
  let killSwitchTriggers = 0;

  // Con trỏ chỉ số cho từng mã để cắt đúng dữ liệu <= t (O(1) tiến tới, không bao giờ nhìn trộm tương lai)
  const ptr1d = new Map<string, number>();
  const ptr1h = new Map<string, number>();
  const ptr5m = new Map<string, number>();

  for (let step = startIdx; step < endIdx; step += 1) {
    const t = ref1h[step].closeTime;
    const nextT = ref1h[Math.min(endIdx, step + 1)].closeTime;
    const dayKey = new Date(t).toISOString().slice(0, 10);
    if ((step - startIdx) % 72 === 0) {
      const pct = Math.round(((step - startIdx) / (endIdx - startIdx)) * 100);
      console.log(`   ... Tien do ${pct}% | Equity: $${equity.toFixed(2)} | Lenh da chot: ${closedTrades.length}`);
    }

    // A. Xây dựng lát cắt RingBuffer CHỈ CHỨA NẾN ĐÃ ĐÓNG CỬA <= t
    const stepRingBuffers = new Map<string, RingBufferCandle[]>();
    const stepAssets = [];

    for (const baseAsset of testAssets) {
      const sym = baseAsset.symbol;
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

      const slice1d = arr1d.slice(Math.max(0, i1d - 500), i1d);
      const slice1h = arr1h.slice(Math.max(0, i1h - 500), i1h);
      const slice5m = arr5m.slice(Math.max(0, i5m - 500), i5m);

      if (slice1d.length < 120 || slice1h.length < 120 || slice5m.length < 120) continue;

      stepRingBuffers.set(`${sym}:1d`, slice1d);
      stepRingBuffers.set(`${sym}:1h`, slice1h);
      stepRingBuffers.set(`${sym}:5m`, slice5m);

      const curPrice = slice5m[slice5m.length - 1].close;
      const price24hAgo = slice1h[Math.max(0, slice1h.length - 25)].close;
      const chg24h = price24hAgo > 0 ? ((curPrice - price24hAgo) / price24hAgo) * 100 : 0;

      // Tính Taker Buy 1H từ 12 nến 5M gần nhất
      const last12 = slice5m.slice(-12);
      let qSum = 0;
      let qbSum = 0;
      for (const b of last12) {
        if (b.quoteVolume && b.takerBuyQuoteVolume !== undefined) {
          qSum += b.quoteVolume;
          qbSum += b.takerBuyQuoteVolume;
        }
      }

      stepAssets.push({
        ...baseAsset,
        lastPrice: curPrice,
        priceChangePercent: chg24h,
        takerBuyPct1h: qSum > 0 ? (qbSum / qSum) * 100 : null,
      });
    }

    // Đóng gói vào CandleRingBuffer chuẩn
    const rbMap = new Map<string, CandleRingBuffer>();
    for (const [k, bars] of stepRingBuffers.entries()) {
      const rb = new CandleRingBuffer(1500);
      rb.pushBatch(bars);
      rbMap.set(k, rb);
    }

    // B. Chạy MultiTimeframeForecastEngine đúng tại thời điểm t (ưu tiên không cache cho các mã đang giữ vị thế)
    const prioritySymbols = new Set(openPositions.map((p) => p.symbol));
    const forecast = forecastEngine.evaluateAll({
      cleanAssets: stepAssets,
      ringBuffers: rbMap,
      config: cfg,
      prioritySymbols,
    });

    const fcMap = new Map(forecast.items.map((i) => [i.symbol, i]));

    // C. Quản trị vị thế đang mở theo đúng 1B của executionEngine.ts tại thời điểm t
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx];
      const fc = fcMap.get(pos.symbol);
      if (!fc) continue;

      const curPrice = fc.lastPrice;
      const unrealizedGross =
        pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
      const isInProfit = unrealizedGross > 0 || pos.breakevenMoved;

      const remainingRoomPct =
        fc.projectedTarget1H > 0 && curPrice > 0
          ? ((pos.side === "LONG" ? fc.projectedTarget1H - curPrice : curPrice - fc.projectedTarget1H) / curPrice) *
            100
          : 99;
      const is5mNotSupporting = fc.tf5m !== null && fc.tf5m.bias !== pos.side;
      const is1hFlatOrExhausted = fc.direction === "NEUTRAL" || (remainingRoomPct < 0.5 && is5mNotSupporting);

      const isOpposite1hMod = fc.direction !== "NEUTRAL" && fc.direction !== pos.side && fc.tf1h.probability >= 55;
      const isOpposite1hStrong = fc.direction !== "NEUTRAL" && fc.direction !== pos.side && fc.tf1h.probability >= 60;
      const isOpposite5m = fc.tf5m !== null && fc.tf5m.bias !== "NEUTRAL" && fc.tf5m.bias !== pos.side;

      // Kịch bản 1 & 2: Đang có lãi / đã hòa vốn -> đi ngang hết sóng hoặc đảo chiều -> chốt toàn bộ
      if (isInProfit && (is1hFlatOrExhausted || (isOpposite1hMod && isOpposite5m))) {
        pos.profitExhaustCount++;
        if (pos.profitExhaustCount >= 2) {
          const rawPnl =
            pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
          const fee = (pos.entryPrice + curPrice) * pos.qty * 0.0005;
          const netPnl = rawPnl - fee;
          equity += netPnl;
          dailyPnlMap.set(dayKey, (dailyPnlMap.get(dayKey) ?? 0) + netPnl);
          closedTrades.push({
            symbol: pos.symbol,
            side: pos.side,
            entryPrice: pos.entryPrice,
            exitPrice: curPrice,
            netPnl,
            reason: isOpposite1hMod ? "FORECAST_PROFIT_PROTECT_EXIT" : "FORECAST_FLAT_PROFIT_EXIT",
            entryTime: pos.entryTime,
            exitTime: t,
          });
          openPositions.splice(idx, 1);
          continue;
        }
      } else {
        pos.profitExhaustCount = 0;
      }

      // Kịch bản 3: Đang lỗ -> cả 1H + 5M đảo chiều mạnh 2 chu kỳ -> cắt lỗ sớm
      if (!isInProfit && isOpposite1hStrong && isOpposite5m) {
        pos.flipCount++;
        if (pos.flipCount >= 2) {
          const rawPnl =
            pos.side === "LONG" ? (curPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - curPrice) * pos.qty;
          const fee = (pos.entryPrice + curPrice) * pos.qty * 0.0005;
          const netPnl = rawPnl - fee;
          equity += netPnl;
          dailyPnlMap.set(dayKey, (dailyPnlMap.get(dayKey) ?? 0) + netPnl);
          closedTrades.push({
            symbol: pos.symbol,
            side: pos.side,
            entryPrice: pos.entryPrice,
            exitPrice: curPrice,
            netPnl,
            reason: "FORECAST_FLIP_EXIT",
            entryTime: pos.entryTime,
            exitTime: t,
          });
          openPositions.splice(idx, 1);
        }
      } else {
        pos.flipCount = 0;
      }
    }

    // D. Mở lệnh mới theo quy tắc Full-Auto (S-TIER / A-TIER + GOLDEN_TRIGGER)
    const dayPnl = dailyPnlMap.get(dayKey) ?? 0;
    const isKillSwitch = dayPnl <= -(equity * (cfg.dailyMaxDrawdownPct / 100));
    if (isKillSwitch) killSwitchTriggers++;

    if (!isKillSwitch) {
      for (const item of forecast.items) {
        if (openPositions.length >= cfg.maxOpenPositions) break;
        if (openPositions.some((p) => p.symbol === item.symbol)) continue;
        if (item.triggerState !== "GOLDEN_TRIGGER") continue;
        if (item.tier !== "S-TIER" && item.tier !== "A-TIER") continue;
        if (item.direction === "NEUTRAL") continue;

        const riskUsd = equity * (cfg.riskPct / 100);
        const slDist = Math.abs(item.lastPrice - item.stopLoss);
        if (slDist <= 0) continue;
        let qty = riskUsd / slDist;
        const maxNotional = equity * 0.9 * item.optimalLeverage;
        if (qty * item.lastPrice > maxNotional) qty = maxNotional / item.lastPrice;
        if (qty <= 0) continue;

        openPositions.push({
          symbol: item.symbol,
          side: item.direction,
          entryPrice: item.lastPrice,
          slPrice: item.stopLoss,
          tp1Price: item.takeProfit1,
          tpPrice: item.takeProfit3,
          breakevenMoved: false,
          qty,
          leverage: item.optimalLeverage,
          entryTime: t,
          flipCount: 0,
          profitExhaustCount: 0,
        });
      }
    }

    // E. Mô phỏng diễn biến giá trong khoảng (t, nextT] bằng nến 5M thực tế (Worst-case SL ưu tiên trước TP1/TP)
    for (let idx = openPositions.length - 1; idx >= 0; idx--) {
      const pos = openPositions[idx];
      const bars5m = (data5m.get(pos.symbol) ?? []).filter((b) => b.openTime > t && b.closeTime <= nextT);
      for (const b of bars5m) {
        const hitSl = pos.side === "LONG" ? b.low <= pos.slPrice : b.high >= pos.slPrice;
        const hitTp = pos.side === "LONG" ? b.high >= pos.tpPrice : b.low <= pos.tpPrice;

        if (hitSl || hitTp) {
          // Worst-case: nếu cả SL và TP cùng trong 1 nến 5M, tính SL trước!
          const exitPrice = hitSl ? pos.slPrice : pos.tpPrice;
          const reason = hitSl ? (pos.breakevenMoved ? "BREAKEVEN_STOP" : "STOP_LOSS") : "TAKE_PROFIT";
          const rawPnl =
            pos.side === "LONG"
              ? (exitPrice - pos.entryPrice) * pos.qty
              : (pos.entryPrice - exitPrice) * pos.qty;
          const exitFeeRate = hitSl ? 0.0005 : 0.0002;
          const totalFee = pos.entryPrice * pos.qty * 0.0005 + exitPrice * pos.qty * exitFeeRate;
          const netPnl = rawPnl - totalFee;
          equity += netPnl;
          dailyPnlMap.set(dayKey, (dailyPnlMap.get(dayKey) ?? 0) + netPnl);
          closedTrades.push({
            symbol: pos.symbol,
            side: pos.side,
            entryPrice: pos.entryPrice,
            exitPrice,
            netPnl,
            reason,
            entryTime: pos.entryTime,
            exitTime: b.closeTime,
          });
          openPositions.splice(idx, 1);
          break;
        }

        // Nếu không bị dính SL trong nến 5M này, kiểm tra chạm TP1 để dời SL về hòa vốn cho các nến sau
        if (!pos.breakevenMoved && pos.tp1Price > 0) {
          const hitTp1 = pos.side === "LONG" ? b.high >= pos.tp1Price : b.low <= pos.tp1Price;
          if (hitTp1) {
            pos.slPrice = pos.side === "LONG" ? pos.entryPrice * 1.0012 : pos.entryPrice * 0.9988;
            pos.breakevenMoved = true;
          }
        }
      }
    }

    if (equity > peakEquity) peakEquity = equity;
    const dd = ((peakEquity - equity) / peakEquity) * 100;
    if (dd > maxDrawdownPct) maxDrawdownPct = dd;
  }

  // Đóng nốt các vị thế còn mở tại thời điểm kết thúc kỳ test theo giá đóng cửa cuối
  for (const pos of openPositions) {
    const bars1h = data1h.get(pos.symbol) ?? [];
    const lastPrice = bars1h[bars1h.length - 1]?.close ?? pos.entryPrice;
    const rawPnl =
      pos.side === "LONG" ? (lastPrice - pos.entryPrice) * pos.qty : (pos.entryPrice - lastPrice) * pos.qty;
    const fee = (pos.entryPrice + lastPrice) * pos.qty * 0.0005;
    const netPnl = rawPnl - fee;
    equity += netPnl;
    closedTrades.push({
      symbol: pos.symbol,
      side: pos.side,
      entryPrice: pos.entryPrice,
      exitPrice: lastPrice,
      netPnl,
      reason: "END_OF_PERIOD_MARK",
      entryTime: pos.entryTime,
      exitTime: endTimeMs,
    });
  }

  const wins = closedTrades.filter((t) => t.netPnl > 0);
  const losses = closedTrades.filter((t) => t.netPnl <= 0);
  const grossWin = wins.reduce((s, t) => s + t.netPnl, 0);
  const grossLoss = Math.abs(losses.reduce((s, t) => s + t.netPnl, 0));
  const profitFactor = grossLoss > 0 ? grossWin / grossLoss : grossWin > 0 ? 99 : 0;
  const totalPnl = equity - 10_000;
  const totalReturnPct = (totalPnl / 10_000) * 100;
  const rate = vndRate ?? 25_500;

  console.log("\n================ KET QUA BACKTEST 30 NGAY (KHONG NHIN TROM TUONG LAI) ================");
  console.log(`Von khoi dau       : $10,000.00 USDT`);
  console.log(`Von cuoi ky        : $${equity.toFixed(2)} USDT`);
  console.log(
    `Tong Lai/Lo rong   : ${totalPnl >= 0 ? "+" : ""}$${totalPnl.toFixed(2)} (${totalReturnPct >= 0 ? "+" : ""}${totalReturnPct.toFixed(2)}%) ~ ${Math.round(totalPnl * rate).toLocaleString("vi-VN")} VND`
  );
  console.log(`Tong so lenh       : ${closedTrades.length} (Thang: ${wins.length} | Thua: ${losses.length})`);
  console.log(`Winrate            : ${closedTrades.length > 0 ? ((wins.length / closedTrades.length) * 100).toFixed(1) : 0}%`);
  console.log(`Profit Factor      : ${profitFactor.toFixed(2)}`);
  console.log(`Max Drawdown       : ${maxDrawdownPct.toFixed(2)}%`);
  console.log(`Kill-Switch kich   : ${killSwitchTriggers} gio`);
  console.log("Phan bo ly do dong :", {
    TAKE_PROFIT: closedTrades.filter((t) => t.reason === "TAKE_PROFIT").length,
    FLAT_PROFIT: closedTrades.filter((t) => t.reason === "FORECAST_FLAT_PROFIT_EXIT").length,
    PROFIT_PROTECT: closedTrades.filter((t) => t.reason === "FORECAST_PROFIT_PROTECT_EXIT").length,
    BREAKEVEN_STOP: closedTrades.filter((t) => t.reason === "BREAKEVEN_STOP").length,
    FLIP_EXIT: closedTrades.filter((t) => t.reason === "FORECAST_FLIP_EXIT").length,
    STOP_LOSS: closedTrades.filter((t) => t.reason === "STOP_LOSS").length,
    END_MARK: closedTrades.filter((t) => t.reason === "END_OF_PERIOD_MARK").length,
  });
  console.log("=======================================================================================");
}

main().catch((err) => {
  console.error("BACKTEST ERROR:", err);
  process.exit(1);
});
