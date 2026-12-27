import {
  Kline,
  anchoredVwapPos,
  anchoredVwapValue,
  clamp,
  fvgBounds,
  fvgInfo,
  findSweepLevel,
  hasSweep,
  moneyFlowIndex,
  computeMFIArray,
  structureOf,
  wilderRsi,
  computeADX,
  computeBollinger,
  hmaSlope,
  computeWaveStructure,
  computeTachyonDNA,
  computeCVD,
  findDivergences,
  findOrderBlocks,
  computeOIFlow,
  computeSqueeze,
  computeLiquidationMap,
} from "./scan-core.ts";

export type VWAPPosition = "ABOVE" | "BELOW" | "AT";
export type ActionType = "MARKET" | "LIMIT" | "STOP_LIMIT" | "WAIT";

export interface AIMatrix {
  v_trend: {
    mtf_scale: number;
    core_scale: number;
    fast_scale: number;
    master_index: number;
    wave_status?: string;
    wave_ai_analysis?: string;
    wave_recommendation?: string;
    description: string;
  };
  v_mom: { value: number; description: string; };
  v_sm: { value: number; description: string; };
  v_flow: { value: number; description: string; };
  confluence: { score: number; description: string; };
  forecast: string;
  action: string;
  urgentAction: string;
  executionPlan?: {
    actionType: ActionType;
    suggestedEntry: number;
    stopLoss: number;
    takeProfit: number;
    entryReason: string;
  };
}

export interface ExecutionPlan {
  actionType: ActionType;
  suggestedEntry: number;
  stopLoss: number;
  takeProfit: number;
  entryReason: string;
  maxEntries?: number;
  entryStrategy?: string;
  breakevenTrigger?: number;
}

export interface DynamicWeights {
  weight_fvg: number;
  weight_bos: number;
  weight_choch: number;
  weight_sweep: number;
  weight_div_mfi: number;
  weight_div_cvd: number;
}

export interface CryptoScoreResultRawData {
  is_fast_cross?: boolean;
  er_fast_raw: number;
  er_fast_scale: number;
  is_fast_up: boolean;
  er_basis_raw: number;
  er_basis_scale: number;
  is_basis_up: boolean;
  er_mtf_raw: number;
  er_mtf_scale: number;
  is_mtf_up: boolean;
  w_fast: number;
  w_basis: number;
  w_mtf: number;
  net_fast: number;
  net_basis: number;
  net_mtf: number;
  master_index: number;
  basis_fast?: number;
  basis_line?: number;
  basis_mtf?: number;
  flat_zones?: any[];
  sqz_on: boolean;
  tachyon_target_price: number;
  tachyon_cum_percent: number;
  tachyon_cum_force: number;
  tachyon_smart_vol: number;
  mfi_raw: number;
  is_mfi_pump: boolean;
  is_mfi_dump: boolean;
  oi_gom_long: boolean;
  oi_gom_short: boolean;
  oi_short_cover: boolean;
  oi_long_liq: boolean;
  v_trend_score: number;
  v_trend_text: string;
  v_mom_score: number;
  v_mom_text: string;
  v_sm_score: number;
  v_sm_text: string;
  v_flow_score: number;
  v_flow_text: string;
  ai_confluence_score: number;
  ai_action_plan: string;
  struct_h1?: string;
    struct_h4?: string;
    basis_fast?: number;
    has_hidden_bull?: boolean;
    has_hidden_bear?: boolean;
    closest_long_liq?: number;
    closest_short_liq?: number;
    has_bull_div?: boolean;
    has_bear_div?: boolean;
    vol_compression_ratio?: number;
    volume_ma26?: number;
    hma_slope_value?: number;
    cvd_slope?: number;
    taker_buy_ratio?: number;
    avg_trade_size?: number;
    whale_density_ratio?: number;
    whale_tier?: string;
    true_vwap?: number;
    trapped_liquidity_bias?: string;
  }

export interface CryptoScoreArgs {
  kl: Kline[];
  kl1h?: Kline[];
  kl1d?: Kline[];
  precomputedMacro?: {
    macroTrend: "UPTREND" | "DOWNTREND" | "SIDEWAY";
    macroScore: number;
  };
  change: number;
  spreadPct: number;
  cvdSlope?: number;
  oiHist?: any[];
  lsRatio?: any[];
  fundingRate?: number;
  onchainDelayMinutes?: number;
  dynamicWeights?: DynamicWeights | null;
  matrixWeights?: any;
}

export interface CryptoScoreResult {
  score: number;
  structure: string;
  vwapPosition: VWAPPosition;
  fvgBullish: boolean;
  fvgBearish: boolean;
  sweep: boolean;
  noisy: boolean;
  volumePressure: boolean;
  rsi: number;
  mfi: number;
  flags: string[];
  executionPlan: ExecutionPlan;
  exhaustionMode: boolean;
  priceTrapDetected: boolean;
  nextUnlockDays: number;
  cvdStatus: string;
  cvdSlope?: number;
  onchainTraceFilter: string;
  volCompressionRatio: number;
  hmaSlope?: number;
  takerBuyRatio?: number;
  avgTradeSize?: number;
  whaleDensityRatio?: number;
  whaleTier?: string;
  trueVwap?: number;
  trappedLiquidityBias?: string;
  signalPhase: string;
  optimalLeverage: number;
  rrRatio: number;
  aiMatrix: AIMatrix | null;
  rawData: CryptoScoreResultRawData | null;
  macroTrend?: "UPTREND" | "DOWNTREND" | "SIDEWAY";
  macroScore?: number;
}

export function scoreCrypto(args: CryptoScoreArgs): CryptoScoreResult {
  const { kl, kl1h, kl1d, spreadPct, oiHist, cvdSlope, onchainDelayMinutes = 0, dynamicWeights, matrixWeights } = args;
  
  const closes = kl.map((k) => k.close);
  const currentPrice = closes[closes.length - 1];

  if (!currentPrice || currentPrice <= 0) {
    return {
      score: 0, structure: "RANGE", vwapPosition: "AT", fvgBullish: false, fvgBearish: false, sweep: false, noisy: true, volumePressure: false, rsi: 50, mfi: 50, flags: ["DATA_OFFLINE"],
      executionPlan: { actionType: "WAIT", suggestedEntry: 0, stopLoss: 0, takeProfit: 0, entryReason: "Data Invalid", entryStrategy: "WAIT" },
      exhaustionMode: false, priceTrapDetected: false, nextUnlockDays: 999, cvdStatus: "ACCUMULATE", onchainTraceFilter: "NEUTRAL", volCompressionRatio: 0, signalPhase: "SIDEWAY_AVOID", optimalLeverage: 1, rrRatio: 0, aiMatrix: null, rawData: null,
    };
  }

  const rsiValue = wilderRsi(closes);
  const mfiValue = moneyFlowIndex(kl);
  const structure = structureOf(kl);
  const struct_h4 = structure;
  const struct_h1 = kl1h && kl1h.length > 0 ? structureOf(kl1h) : "RANGE";
  const fvg = fvgInfo(kl);
  const bounds = fvgBounds(kl);
  const sweep = hasSweep(kl);
  const vwapPos = anchoredVwapPos(kl);
  const noisy = spreadPct > 2.0;
  const sqz = computeSqueeze(kl);

  // --- V63 AI SYNERGY ENGINE (4 VECTORS) ---
  const wave = computeWaveStructure(kl);
  
  // EARLY REVERSAL LOGIC
  let isMtfUp = wave.isMtfUp;
  const is_mtf_weak_or_extreme = wave.er_mtf_scale < 20 || wave.er_mtf_scale > 80;
  const sideway_unlocked = Math.abs(wave.master_index) >= 20;
  if (is_mtf_weak_or_extreme && sideway_unlocked) {
    isMtfUp = wave.isFastUp; 
  }

  const v_trend = wave.master_index; 

  let regime = "SIDEWAY";
  if (v_trend >= 20) regime = "UPTREND";
  else if (v_trend <= -20) regime = "DOWNTREND";

  const defaultWeights = {
    weight_fvg: 1.0, weight_bos: 1.0, weight_choch: 1.0, weight_sweep: 1.0, weight_div_mfi: 1.0, weight_div_cvd: 1.0
  };
  const w = (matrixWeights && matrixWeights[regime]) || dynamicWeights || defaultWeights;

  const tachyon = computeTachyonDNA(kl);

  // Volume Compression Ratio Calculation
  const volumes = kl.map(k => k.volume);
  const currentVol = volumes[volumes.length - 1] || 0;
  const recentVols = volumes.slice(-26);
  const avgVol26 = recentVols.length > 0 ? recentVols.reduce((a, b) => a + b, 0) / recentVols.length : 1;
  const volCompressionRatio = currentVol / (avgVol26 || 1);

  const mfi_score = mfiValue > 80 ? -80 : (mfiValue < 20 ? 80 : (mfiValue - 50) * 1.5);
  const v_mom = (tachyon.cumPercent + mfi_score) / 2;

  let v_sm = 0;
  const ob = findOrderBlocks(kl);
  if (structure === "CHOCH_UP") v_sm += 90 * w.weight_choch;
  else if (structure === "CHOCH_DOWN") v_sm -= 90 * w.weight_choch;
  // BOS removed
  
  if (fvg.bullish) v_sm += 30 * w.weight_fvg;
  if (fvg.bearish) v_sm -= 30 * w.weight_fvg;
  
  if (sweep) v_sm += 40 * w.weight_sweep;
  
  const lastHigh = kl[kl.length - 1].high;
  const lastLow = kl[kl.length - 1].low;
  if (ob.support.some(s => lastLow <= s.top && lastLow >= s.bot)) v_sm += 40;
  if (ob.resistance.some(r => lastHigh >= r.bot && lastHigh <= r.top)) v_sm -= 40;

  let v_flow = 0;
  const cvdArr = computeCVD(kl);
  const mfiArr = computeMFIArray(kl);
  const divs = findDivergences(kl, mfiArr, cvdArr);
  const oiData = oiHist && oiHist.length > 0 ? oiHist : [];
  const oiFlow = computeOIFlow(oiData, kl);
  const cvd_up = cvdArr.length > 2 && cvdArr[cvdArr.length-2] > cvdArr[cvdArr.length-3];
  
  // Base CVD Flow
  v_flow += cvd_up ? 30 : -30;

  if (oiFlow.isGomLong && cvd_up) v_flow += 50;
  else if (oiFlow.isGomShort && !cvd_up) v_flow -= 50;
  else if (oiFlow.isShortCover) v_flow -= 30;
  else if (oiFlow.isLongLiq) v_flow += 30;

  if (divs.bullDiv || divs.hiddenBull) v_flow += 50 * w.weight_div_mfi;
  if (divs.bearDiv || divs.hiddenBear) v_flow -= 50 * w.weight_div_mfi;

  let computedCvdStatus: "ACCUMULATE" | "SHAKEOUT_HOLD" | "FAKE_PUMP_AVOID" = "ACCUMULATE";
  if (divs.bullDiv || divs.hiddenBull) {
    computedCvdStatus = "ACCUMULATE";
  } else if (divs.bearDiv || divs.hiddenBear) {
    computedCvdStatus = "FAKE_PUMP_AVOID";
  } else if (sweep && cvd_up) {
    computedCvdStatus = "SHAKEOUT_HOLD";
  } else if (!cvd_up) {
    computedCvdStatus = "FAKE_PUMP_AVOID";
  }

  const leading_score = (v_mom + v_sm + v_flow) / 3;
  const ai_confluence_score = (leading_score * 3 + v_trend) / 4;
  const isBullishConfluence = ai_confluence_score >= 0;

  // --- QUANT CORE V2: HMA SLOPE ATR & CVD DELTA CALCULATIONS ---
  const hmaSlopeValue = hmaSlope(closes, 13, kl);

  let totalVol14 = 0;
  let takerBuyVol14 = 0;
  const recentBars14 = kl.slice(-14);
  for (const b of recentBars14) {
    totalVol14 += b.volume || 0;
    if (b.takerBuyVolume !== undefined && b.takerBuyVolume !== null) {
      takerBuyVol14 += b.takerBuyVolume;
    }
  }
  const takerBuyRatio = totalVol14 > 0 && takerBuyVol14 > 0 ? parseFloat((takerBuyVol14 / totalVol14).toFixed(4)) : null;

  let computedCvdSlope = cvdSlope || 0;
  if (!computedCvdSlope && cvdArr.length >= 4) {
    const recentCvd = cvdArr.slice(-14);
    const dCvd = recentCvd[recentCvd.length - 1] - recentCvd[0];
    const maxCvd = Math.max(...recentCvd.map(c => Math.abs(c))) || 1;
    computedCvdSlope = parseFloat((dCvd / maxCvd).toFixed(4));
  }

  // Whale Order Density (ATS = QuoteVol / TradeCount)
  const lastBar = kl[kl.length - 1];
  let avgTradeSize: number | null = null;
  let whaleDensityRatio: number | null = null;
  let whaleTier: string = "RETAIL";
  if (lastBar && lastBar.quoteVolume && lastBar.tradesCount && lastBar.tradesCount > 0) {
    avgTradeSize = parseFloat((lastBar.quoteVolume / lastBar.tradesCount).toFixed(2));
    const atsList: number[] = [];
    for (const b of kl.slice(-20)) {
      if (b.quoteVolume && b.tradesCount && b.tradesCount > 0) {
        atsList.push(b.quoteVolume / b.tradesCount);
      }
    }
    if (atsList.length >= 3) {
      const meanAts = atsList.reduce((a, b) => a + b, 0) / atsList.length;
      if (meanAts > 0) {
        whaleDensityRatio = parseFloat((avgTradeSize / meanAts).toFixed(2));
        if (whaleDensityRatio >= 2.5) whaleTier = "WHALE_TIER_1";
        else if (whaleDensityRatio >= 1.5) whaleTier = "WHALE_TIER_2";
      }
    }
  }

  // True Candle VWAP & Trapped Liquidity Zone
  let trueVwap: number | null = null;
  let trappedLiquidityBias: string = "NEUTRAL";
  if (lastBar && lastBar.quoteVolume && lastBar.volume > 0) {
    trueVwap = parseFloat((lastBar.quoteVolume / lastBar.volume).toFixed(6));
    if (currentPrice < trueVwap && (lastBar.high - trueVwap) > (trueVwap - lastBar.low)) {
      trappedLiquidityBias = "BULLS_TRAPPED";
    } else if (currentPrice > trueVwap && (trueVwap - lastBar.low) > (lastBar.high - trueVwap)) {
      trappedLiquidityBias = "BEARS_TRAPPED";
    }
  }

  const liqMap = computeLiquidationMap(kl);
  const closest_short = liqMap.shortLiqs.length > 0 ? liqMap.shortLiqs[3].price : Infinity; // 10x short
  const closest_long = liqMap.longLiqs.length > 0 ? liqMap.longLiqs[3].price : 0; // 10x long

  // --- GRAVITY ENGINE & EVASION (ENTRY TARGETS) ---
  let entry_target = wave.basis_fast;
  let actionType: ActionType = "WAIT";
  let entryReason = "SIDEWAY_AVOID";
  
  const is_fast_cross = kl.length >= 2 ? ((currentPrice > wave.basis_fast && kl[kl.length-2].close <= wave.basis_fast) || (currentPrice < wave.basis_fast && kl[kl.length-2].close >= wave.basis_fast)) : false;
    const recentLow = Math.min(...kl.slice(-10).map(k => k.low));
    const recentHigh = Math.max(...kl.slice(-10).map(k => k.high));
  
  

  if (isBullishConfluence && sqz.sqzOn && v_flow >= 30) {
      entry_target = currentPrice;
      entryReason = `MARKET NGAY: Squeeze nổ + Dòng tiền (Entry quanh: ${currentPrice.toFixed(4)})`;
      actionType = "MARKET";
  } else if (!isBullishConfluence && sqz.sqzOn && v_flow <= -30) {
      entry_target = currentPrice;
      entryReason = `MARKET NGAY: Squeeze xả + Dòng tiền (Entry quanh: ${currentPrice.toFixed(4)})`;
      actionType = "MARKET";
  } else if (isBullishConfluence) {
      if (v_trend >= 20 && v_flow > 0 && currentPrice < recentHigh * 0.995) {
          entry_target = recentHigh; 
          entryReason = "BẪY BREAKOUT: Đợi dòng tiền đâm thủng Đỉnh gần nhất";
          actionType = "LIMIT";
      } else if (v_trend >= 20 && closes.length >= 2 && closes[closes.length-2] > currentPrice && (v_mom < 0 || mfiValue < 30) && v_flow > 0) {
          const bunkers = [wave.basis_fast, wave.basis_line, wave.basis_mtf, closest_long].filter(b => b > 0 && b < currentPrice);
          entry_target = bunkers.length > 0 ? Math.max(...bunkers) : currentPrice * 0.99;
          entryReason = "BẪY ĐẢO CHIỀU: Đón lõng tại các Mặt Phẳng 13/26/144 hoặc Thanh Lý 10x Long";
          actionType = "LIMIT";
      } else {
          entry_target = wave.basis_fast;
          entryReason = `Khuyến nghị chờ hồi về Mặt phẳng Fast 13 (Limit tại: ${entry_target.toFixed(4)})`;
          actionType = "LIMIT";
      }
  } else {
      if (v_trend <= -20 && v_flow < 0 && currentPrice > recentLow * 1.005) {
          entry_target = recentLow;
          entryReason = "BẪY BREAKOUT: Đợi dòng tiền đâm thủng Đáy gần nhất";
          actionType = "LIMIT";
      } else if (v_trend <= -20 && closes.length >= 2 && closes[closes.length-2] < currentPrice && (v_mom > 0 || mfiValue > 70) && v_flow < 0) {
          const bunkers = [wave.basis_fast, wave.basis_line, wave.basis_mtf, closest_short !== Infinity ? closest_short : 0].filter(b => b > currentPrice);
          entry_target = bunkers.length > 0 ? Math.min(...bunkers) : currentPrice * 1.01;
          entryReason = "BẪY ĐẢO CHIỀU: Đón lõng tại các Mặt Phẳng 13/26/144 hoặc Thanh Lý 10x Short";
          actionType = "LIMIT";
      } else {
          entry_target = wave.basis_fast;
          entryReason = `Khuyến nghị chờ hồi về Mặt phẳng Fast 13 (Limit tại: ${entry_target.toFixed(4)})`;
          actionType = "LIMIT";
      }
  }

    let stopLoss = 0;
    // Tính ATR (14) chuẩn mực từ mảng nến thay vì ước lượng cứng
    let trSum = 0;
    const atrPeriod = 14;
    const recentBarsATR = kl.slice(-atrPeriod - 1);
    for (let i = 1; i < recentBarsATR.length; i++) {
      const h = recentBarsATR[i].high;
      const l = recentBarsATR[i].low;
      const pc = recentBarsATR[i - 1].close;
      trSum += Math.max(h - l, Math.abs(h - pc), Math.abs(l - pc));
    }
    const atr = trSum / atrPeriod || (currentPrice * 0.025); 
    
    const actualSwingLow = Math.min(liqMap.pL, recentLow);
    const actualSwingHigh = Math.max(liqMap.pH !== 0 ? liqMap.pH : 0, recentHigh);

    if (isBullishConfluence) {
        let baseSL = actualSwingLow > 0 ? actualSwingLow : currentPrice * 0.99;
        // Đệm SL 1.2 ATR chống quét râu thanh khoản (Wick Hunting)
        baseSL = baseSL - (atr * 1.2); 
        
        if (closest_long > 0 && closest_long < baseSL && (baseSL - closest_long) / currentPrice <= 0.015) {
            stopLoss = closest_long;
        } else {
            stopLoss = baseSL;
        }
    } else {
        let baseSL = actualSwingHigh > 0 ? actualSwingHigh : currentPrice * 1.01;
        // Đệm SL 1.2 ATR chống quét râu thanh khoản cho lệnh Short
        baseSL = baseSL + (atr * 1.2);
        
        if (closest_short !== Infinity && closest_short > baseSL && (closest_short - baseSL) / currentPrice <= 0.015) {
            stopLoss = closest_short;
        } else {
            stopLoss = baseSL;
        }
    }
  
  let takeProfit = 0;
  const base_risk = Math.abs(currentPrice - stopLoss);
  if (isBullishConfluence) {
      takeProfit = closest_short !== Infinity ? closest_short : (bounds.bearish.exists ? bounds.bearish.bottom : wave.basis_mtf);
      if (wave.er_fast_scale > 40 && Math.abs(currentPrice - takeProfit) < base_risk * 0.5) {
          takeProfit = entry_target + base_risk * 4.236;
      } else {
          takeProfit = Math.max(takeProfit, entry_target + base_risk * 1.5);
      }
  } else {
      takeProfit = closest_long > 0 ? closest_long : (bounds.bullish.exists ? bounds.bullish.top : wave.basis_mtf);
      if (wave.er_fast_scale > 40 && Math.abs(currentPrice - takeProfit) < base_risk * 0.5) {
          takeProfit = entry_target - base_risk * 4.236;
      } else {
          takeProfit = Math.min(takeProfit, entry_target - base_risk * 1.5);
      }
  }

  let urgentAction = "Giữ lệnh bình thường.";
  if (wave.er_fast_scale >= 85) urgentAction = "⚠️ LỆNH KHẨN: ÉP CHỐT LỜI NGAY (Sóng đạt đỉnh Climax)!";
  else if (mfiValue > 80 || mfiValue < 20) urgentAction = "⚠️ LỆNH KHẨN: CHỐT LỜI DẦN (MFI chạm ngưỡng Cực Đoan)!";

  const flags: string[] = [];
  if (wave.er_fast_scale >= 85) flags.push("CLIMAX_WARNING");

  let computedOnchainFilter = "ACTIVE";
  if (cvdSlope !== undefined) {
      if (oiFlow.isGomLong && cvdSlope > 0) computedOnchainFilter = "SAFE_NETFLOW";
      else if (oiFlow.isGomShort && cvdSlope < 0) computedOnchainFilter = "SMART_MONEY_SHORT";
      else computedOnchainFilter = "ACTIVE_TRACKING";
  } else {
      if (oiFlow.isGomLong) computedOnchainFilter = "GOM_LONG";
      else if (oiFlow.isGomShort) computedOnchainFilter = "GOM_SHORT";
  }

  const envText = v_trend >= 50 ? "Bùng nổ (Golden Trend)" : v_trend <= -50 ? "Gãy cấu trúc (Bear Market)" : "Tích lũy (Sideway)";
  const waveText = `Khung 13 (Nhanh): ${wave.isFastUp ? 'Tăng' : 'Giảm'} | Khung 26 (Cốt lõi): ${wave.isBasisUp ? 'Tăng' : 'Giảm'} | Khung 144 (Vĩ mô): ${wave.isMtfUp ? 'Tăng' : 'Giảm'}`;
  const erText = `Độ mạnh xu hướng (ER): ${wave.er_fast_scale.toFixed(1)}/100`;
  
  let cfText = cvd_up ? "CVD (Gom hàng): Cá mập đang tích lũy chủ động." : "CVD (Xả hàng): Dòng tiền chủ động thoát ra.";
  if (oiFlow.isGomLong) cfText += " OI mở mới ủng hộ phe Long.";
  else if (oiFlow.isGomShort) cfText += " OI mở mới ủng hộ phe Short.";
  else if (oiFlow.isShortCover) cfText += " OI giảm (Short Cover).";
  else if (oiFlow.isLongLiq) cfText += " OI giảm (Long Liquidation).";
  
  const momText = `Gia tốc (Tachyon DNA): ${v_mom > 0 ? '+' : ''}${v_mom.toFixed(1)}. Tốc độ bơm/xả hiện tại: ${Math.abs(v_mom) > 40 ? 'Rất Gắt' : 'Trung Bình'}`;
  
  const smcText = `Cấu trúc: ${structure}. Phá vỡ (BOS/CHoCH): ${structure !== 'NO_BREAK' ? 'Xác nhận' : 'Chưa có'}`;
  let trapText = "Bẫy giá & Thanh khoản: ";
  if (sweep) trapText += "Quét thanh khoản (Liquidity Sweep). ";
  if (bounds.bullish.exists) trapText += `Gap Giá Lên (FVG Bullish) tại ${bounds.bullish.top.toFixed(4)}. `;
  if (bounds.bearish.exists) trapText += `Gap Giá Xuống (FVG Bearish) tại ${bounds.bearish.bottom.toFixed(4)}. `;
  if (!sweep && !bounds.bullish.exists && !bounds.bearish.exists) trapText += "Chưa xuất hiện bẫy đáng kể.";
  
  const confDesc = ai_confluence_score >= 40 ? "Golden Trend (Bùng nổ)" : ai_confluence_score <= -40 ? "Counter-Trend (Dò đỉnh/đáy)" : Math.abs(ai_confluence_score) > 20 ? "Golden Pullback (Hồi đẹp)" : "Trap (Bẫy giá / Nhiễu)";
  
  const reasoning = `Tầng 1: Môi trường & Sóng Vĩ mô (Wave Structure)
- Phân loại Môi trường: Crypto Spot / Futures (${envText})
- Định hướng 3 Tầng sóng: ${waveText}
- ${erText}

Tầng 2: Dòng tiền Vi mô & Gia tốc (Cash Flow & Momentum)
- ${cfText}
- ${momText}

Tầng 3: Hành vi Smart Money & Thanh khoản (SMC & Liquidation)
- ${smcText}
- ${trapText}
- Bể Thanh Khoản 10x: Long tại ${closest_long.toFixed(4)}, Short tại ${closest_short !== Infinity ? closest_short.toFixed(4) : 'N/A'}

Tầng 4: AI Hợp lưu & Trạng thái (AI Confluence Score)
- Điểm hợp lưu 4 Vector: ${ai_confluence_score.toFixed(1)}/100
- Trạng thái dòng tiền: ${confDesc}
- Đánh giá Vector (Xu hướng: ${v_trend.toFixed(1)} | Gia tốc: ${v_mom.toFixed(1)} | SmartMoney: ${v_sm.toFixed(1)} | Dòng tiền: ${v_flow.toFixed(1)})

Tầng 5: Kết luận & Khuyến nghị
- Hành động ưu tiên: ${actionType}
- Cố vấn chiến lược: ${entryReason}
- ${urgentAction}`;

  const executionPlan = {
    actionType,
    suggestedEntry: parseFloat(entry_target.toFixed(4)),
    stopLoss: parseFloat(stopLoss.toFixed(4)),
    takeProfit: parseFloat(takeProfit.toFixed(4)),
    entryReason: entryReason,
    breakevenTrigger: parseFloat((isBullishConfluence ? entry_target + base_risk * 1.5 : entry_target - base_risk * 1.5).toFixed(4)),
  };

  const aiMatrix: AIMatrix = {
    v_trend: {
        mtf_scale: Math.round(wave.er_mtf_scale),
        core_scale: Math.round(wave.er_basis_scale),
        fast_scale: Math.round(wave.er_fast_scale),
        master_index: Math.round(wave.master_index),
        description: v_trend >= 50 ? "Sóng Tăng vĩ mô rất khỏe. Phe Long kiểm soát." : (v_trend <= -50 ? "Sóng Giảm vĩ mô rất khỏe. Phe Short kiểm soát." : "Vĩ mô đi ngang, cấu trúc yếu.")
    },
    v_mom: { value: Math.round(v_mom), description: v_mom >= 40 ? "Gia tốc bơm mạnh. Lực Long áp đảo." : (v_mom <= -40 ? "Gia tốc xả gắt. Lực Short áp đảo." : "Động lượng trung tính.") },
    v_sm: { value: Math.round(v_sm), description: v_sm >= 40 ? "Quét thanh khoản đáy thành công. Hút Long." : (v_sm <= -40 ? "Quét đỉnh xả hàng. Hút Short." : "Dấu chân cá mập mờ nhạt.") },
    v_flow: { value: Math.round(v_flow), description: v_flow >= 30 ? "Dòng tiền (CVD/OI) bơm mạnh Long." : (v_flow <= -30 ? "Dòng tiền xả mạnh Short." : "Dòng tiền yếu.") },
    confluence: { score: Math.round(ai_confluence_score), description: ai_confluence_score >= 40 ? "Đồng thuận TĂNG cực mạnh." : (ai_confluence_score <= -40 ? "Đồng thuận GIẢM cực mạnh." : "Xung đột Vector. Trạng thái Nhiễu.") },
    forecast: `${ai_confluence_score > 0 ? "TĂNG" : "GIẢM"} ${Math.min(50 + Math.abs(ai_confluence_score)/2, 99).toFixed(1)}%`,
    action: entryReason,
    urgentAction,
    executionPlan,
    reasoning
  };

  let oppScore = Math.abs(ai_confluence_score) * 1.5;
  let timingBonus = 0;
  let overextendedPenalty = 0;
  let normalizedScore = 5.0;

  if (sqz.sqzOn) {
      timingBonus += 15;
      if (Math.abs(v_flow) >= 40) timingBonus += 30;
  }

  if (v_trend >= 20) {
      let baseScore = ai_confluence_score > 0 ? oppScore : 0;
      if (divs.hiddenBull) timingBonus += 20;
      if (wave.er_fast_raw < 0.4) timingBonus += 20; 
      if (struct_h1 === "CHOCH_UP" || struct_h4 === "CHOCH_UP") timingBonus += 15;
      if (fvg.bullish) timingBonus += 15;
      if (sweep) timingBonus += 15;
      if (wave.er_fast_raw > 0.85) overextendedPenalty += 80;
      else if (wave.er_fast_raw > 0.8) overextendedPenalty += 40;
      else if (wave.er_fast_raw > 0.7) overextendedPenalty += 20;
      if (mfiValue > 80) overextendedPenalty += 30;
      const isCvdTrapBull = currentPrice >= (closest_short !== Infinity ? closest_short : Infinity) * 0.995 && divs.bearDiv;
      if (isCvdTrapBull) overextendedPenalty += 100;
      const finalOpp = Math.max(0, Math.min(100, baseScore + timingBonus - overextendedPenalty));
      normalizedScore = ai_confluence_score < 0 ? (5.0 - (Math.abs(ai_confluence_score) / 100) * 5.0) : (5.0 + (finalOpp / 100) * 5.0);
  } else if (v_trend <= -20) {
      let baseScore = ai_confluence_score < 0 ? oppScore : 0;
      if (divs.hiddenBear) timingBonus += 20;
      if (wave.er_fast_raw < 0.4) timingBonus += 20; 
      if (struct_h1 === "CHOCH_DOWN" || struct_h4 === "CHOCH_DOWN") timingBonus += 15;
      if (fvg.bearish) timingBonus += 15;
      if (sweep) timingBonus += 15;
      if (wave.er_fast_raw > 0.85) overextendedPenalty += 80;
      else if (wave.er_fast_raw > 0.8) overextendedPenalty += 40;
      else if (wave.er_fast_raw > 0.7) overextendedPenalty += 20;
      if (mfiValue < 20) overextendedPenalty += 30;
      const isCvdTrapBear = currentPrice <= (closest_long > 0 ? closest_long : 0) * 1.005 && divs.bullDiv;
      if (isCvdTrapBear) overextendedPenalty += 100;
      const finalOpp = Math.max(0, Math.min(100, baseScore + timingBonus - overextendedPenalty));
      normalizedScore = ai_confluence_score > 0 ? (5.0 + (ai_confluence_score / 100) * 5.0) : (5.0 - (finalOpp / 100) * 5.0);
  } else {
      let isExplosive = (sqz.sqzOn && (Math.abs(v_flow) >= 30 || Math.abs(v_mom) >= 30)); 
      if (!isExplosive) overextendedPenalty += 100;
      if (v_flow > 0) {
          let baseScore = ai_confluence_score > 0 ? oppScore : 0;
          if (sweep) timingBonus += 25;
          if (mfiValue >= 40 && mfiValue <= 60) timingBonus += 20;
          if (struct_h1 === "CHOCH_UP" || struct_h4 === "CHOCH_UP") timingBonus += 15;
          if (mfiValue > 80) overextendedPenalty += 30;
          const finalOpp = Math.max(0, Math.min(100, baseScore + timingBonus - overextendedPenalty));
          normalizedScore = 5.0 + (finalOpp / 100) * 5.0;
      } else if (v_flow < 0) {
          let baseScore = ai_confluence_score < 0 ? oppScore : 0;
          if (sweep) timingBonus += 25;
          if (mfiValue >= 40 && mfiValue <= 60) timingBonus += 20;
          if (struct_h1 === "CHOCH_DOWN" || struct_h4 === "CHOCH_DOWN") timingBonus += 15;
          if (mfiValue < 20) overextendedPenalty += 30;
          const finalOpp = Math.max(0, Math.min(100, baseScore + timingBonus - overextendedPenalty));
          normalizedScore = 5.0 - (finalOpp / 100) * 5.0;
      } else {
          normalizedScore = 5.0;
      }
  }

  // --- MTF VĨ MÔ ANCHOR TỪ NẾN 1D (Khắc phục triệt để độ trễ 24h & lọc nhiễu 4H) ---
  let macroTrend: "UPTREND" | "DOWNTREND" | "SIDEWAY" = args.precomputedMacro?.macroTrend || "SIDEWAY";
  let macroScore = args.precomputedMacro?.macroScore || 5.0;

  if (!args.precomputedMacro && kl1d && kl1d.length >= 20) {
    const waveDaily = computeWaveStructure(kl1d);
    const closes1d = kl1d.map(k => k.close);
    const ma200_1d = closes1d.length >= 200 
      ? closes1d.slice(-200).reduce((s, c) => s + c, 0) / 200 
      : closes1d.slice(-50).reduce((s, c) => s + c, 0) / Math.max(1, closes1d.slice(-50).length);

    const isDailyAboveMA200 = currentPrice >= ma200_1d;
    if (waveDaily.master_index > 20 && isDailyAboveMA200) {
      macroTrend = "UPTREND";
      macroScore = 8.0;
    } else if (waveDaily.master_index < -20 || !isDailyAboveMA200) {
      macroTrend = "DOWNTREND";
      macroScore = 2.0;
    }
  }

  // 1. Nếu Daily Downtrend (dưới MA200), khống chế không cho 4H cấp Kèo Vàng Long (>6.5)
  if (macroTrend === "DOWNTREND" && normalizedScore > 6.0) {
    normalizedScore = 5.0 + (normalizedScore - 5.0) * 0.35;
  }
  // 2. Nếu Daily Uptrend và 4H có tín hiệu bùng nổ tốt, cộng thưởng đẩy lên Kèo Vàng (>= 8.5)
  if (macroTrend === "UPTREND" && normalizedScore >= 7.0) {
    normalizedScore = Math.min(10.0, normalizedScore + 1.2);
  }
  // 3. Nếu Daily Downtrend và 4H xả gãy cấu trúc, đẩy điểm Short về < 2.5 (Kèo Short Vàng)
  if (macroTrend === "DOWNTREND" && normalizedScore <= 4.0) {
    normalizedScore = Math.max(0.0, normalizedScore - 1.2);
  }

  const score = parseFloat(Math.max(0, Math.min(10, normalizedScore)).toFixed(1));

  const rawData: CryptoScoreResultRawData = {
    is_fast_cross,
    er_fast_raw: wave.er_fast_raw, er_fast_scale: wave.er_fast_scale, is_fast_up: wave.isFastUp,
    er_basis_raw: wave.er_basis_raw, er_basis_scale: wave.er_basis_scale, is_basis_up: wave.isBasisUp,
    er_mtf_raw: wave.er_mtf_raw, er_mtf_scale: wave.er_mtf_scale, is_mtf_up: wave.isMtfUp,
    w_fast: wave.w_fast, w_basis: wave.w_basis, w_mtf: wave.w_mtf,
    net_fast: wave.net_fast, net_basis: wave.net_basis, net_mtf: wave.net_mtf,
    master_index: wave.master_index,
    basis_fast: wave.basis_fast, basis_line: wave.basis_line, basis_mtf: wave.basis_mtf,
    flat_zones: wave.flat_zones,
      wave_status: wave.status,
      wave_ai_analysis: wave.ai_analysis,
      wave_recommendation: wave.recommendation,
    struct_h1,
    struct_h4,
    sqz_on: sqz.sqzOn,
    tachyon_target_price: tachyon.targetPrice, tachyon_cum_percent: tachyon.cumPercent,
    tachyon_cum_force: tachyon.cumForce, tachyon_smart_vol: tachyon.lastSmartVolWeight,
    mfi_raw: mfiValue, is_mfi_pump: mfiValue > 80, is_mfi_dump: mfiValue < 20,
    oi_gom_long: oiFlow.isGomLong, oi_gom_short: oiFlow.isGomShort, oi_short_cover: oiFlow.isShortCover, oi_long_liq: oiFlow.isLongLiq,
    v_trend_score: wave.master_index, v_trend_text: aiMatrix.v_trend.description,
    v_mom_score: v_mom, v_mom_text: aiMatrix.v_mom.description,
    v_sm_score: v_sm, v_sm_text: aiMatrix.v_sm.description,
    v_flow_score: v_flow, v_flow_text: aiMatrix.v_flow.description,
    ai_confluence_score: ai_confluence_score, ai_action_plan: urgentAction,
    has_hidden_bull: divs.hiddenBull,
    has_hidden_bear: divs.hiddenBear,
    closest_long_liq: closest_long,
    closest_short_liq: closest_short,
    has_bull_div: divs.bullDiv,
    has_bear_div: divs.bearDiv,
    vol_compression_ratio: volCompressionRatio,
    volume_ma26: avgVol26,
    hma_slope_value: hmaSlopeValue,
    cvd_slope: computedCvdSlope,
    taker_buy_ratio: takerBuyRatio ?? undefined,
    avg_trade_size: avgTradeSize ?? undefined,
    whale_density_ratio: whaleDensityRatio ?? undefined,
    whale_tier: whaleTier,
    true_vwap: trueVwap ?? undefined,
    trapped_liquidity_bias: trappedLiquidityBias
  };

  return {
    score,
    structure,
    vwapPosition: vwapPos,
    fvgBullish: fvg.bullish,
    fvgBearish: fvg.bearish,
    sweep,
    noisy,
    volumePressure: false,
    rsi: rsiValue,
    mfi: mfiValue,
    flags: [],
    executionPlan,
    exhaustionMode: wave.er_fast_scale >= 85,
    priceTrapDetected: false, 
    nextUnlockDays: 0,
    cvdStatus: computedCvdStatus,
    cvdSlope: computedCvdSlope,
    onchainTraceFilter: computedOnchainFilter,
    volCompressionRatio,
    hmaSlope: hmaSlopeValue,
    takerBuyRatio: takerBuyRatio ?? undefined,
    avgTradeSize: avgTradeSize ?? undefined,
    whaleDensityRatio: whaleDensityRatio ?? undefined,
    whaleTier,
    trueVwap: trueVwap ?? undefined,
    trappedLiquidityBias,
    signalPhase: entryReason.includes("ĐẢO CHIỀU") ? "REVERSAL_ENTRY" : "CONTINUATION",
    optimalLeverage: Math.max(1, Math.floor(currentPrice / (Math.abs(currentPrice - stopLoss) || 1))), 
    rrRatio: Math.abs((takeProfit - currentPrice) / (currentPrice - stopLoss) || 0),
    aiMatrix,
    rawData,
    macroTrend,
    macroScore
  };
}

export function computeMacroAnchorCrypto(kl1d: Kline[], currentPrice: number): { macroTrend: "UPTREND" | "DOWNTREND" | "SIDEWAY"; macroScore: number } {
  if (!kl1d || kl1d.length < 20) {
    return { macroTrend: "SIDEWAY", macroScore: 5.0 };
  }
  const waveDaily = computeWaveStructure(kl1d);
  const closes1d = kl1d.map(k => k.close);
  const ma200_1d = closes1d.length >= 200 
    ? closes1d.slice(-200).reduce((s, c) => s + c, 0) / 200 
    : closes1d.slice(-50).reduce((s, c) => s + c, 0) / Math.max(1, closes1d.slice(-50).length);

  const isDailyAboveMA200 = currentPrice >= ma200_1d;
  let macroTrend: "UPTREND" | "DOWNTREND" | "SIDEWAY" = "SIDEWAY";
  let macroScore = 5.0;
  if (waveDaily.master_index > 20 && isDailyAboveMA200) {
    macroTrend = "UPTREND";
    macroScore = 8.0;
  } else if (waveDaily.master_index < -20 || !isDailyAboveMA200) {
    macroTrend = "DOWNTREND";
    macroScore = 2.0;
  }
  return { macroTrend, macroScore };
}
