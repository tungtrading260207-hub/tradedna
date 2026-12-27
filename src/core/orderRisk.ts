export type AssetType = 'CRYPTO' | 'FOREX' | 'VN_STOCK' | 'VN_DERIVATIVES';

export function getAssetType(symbol: string): AssetType {
  const upperSymbol = (symbol || '').toUpperCase();

  if (/^VN30F\d[A-Z]\d+|^VN30F\d+/.test(upperSymbol)) return 'VN_DERIVATIVES';
  if (upperSymbol.startsWith('HOSE:') || upperSymbol.startsWith('HNX:') || upperSymbol.startsWith('UPCOM:')) return 'VN_STOCK';
  if (/^[A-Z]{3}$/.test(upperSymbol) && !upperSymbol.endsWith('USDT') && !upperSymbol.endsWith('USD') && !upperSymbol.endsWith('BTC') && !upperSymbol.endsWith('ETH')) return 'VN_STOCK';
  const cleanedSymbol = upperSymbol.replace(/^BINANCE:/, '').replace(/\.P$/, '');
  if (cleanedSymbol.startsWith('OANDA:') || cleanedSymbol.startsWith('FX:') || cleanedSymbol.startsWith('FOREXCOM:')) return 'FOREX';
  // XAU crypto futures should still be treated as CRYPTO, not FOREX
  if ((cleanedSymbol.includes('XAUUSD') && !cleanedSymbol.includes('USDT')) || cleanedSymbol.includes('WTI')) return 'FOREX';
  return 'CRYPTO';
}

// VN Stock prices are provided in chart units (e.g., 20.566). Do not auto-normalize here.
// All VN monetary calculations multiply by 1000 when converting chart units to VND.

export interface ComputeParams {
  assetType: AssetType;
  entry: number;
  sl: number;
  capital: number; // VND or USD depending on asset
  riskPct: number; // percent, e.g., 1 for 1%
  leverage?: number; // for crypto or margin
  direction?: 'LONG' | 'SHORT';
  symbol?: string;
}

export interface ComputeResult {
  qty: number | null; // null when cannot compute (fallback)
  unit: string; // e.g., 'Lot', 'HĐ', 'Qty'
  marginRequired: number | null;
  notional?: number | null;
  riskAmount: number;
}

interface QuantityMeta {
  quantityPrecision: number;
  stepSize: number;
  minQty: number;
}

function normalizeSymbolForPrecision(symbol?: string): string {
  if (!symbol) return '';
  const raw = symbol.toUpperCase().trim();
  const withoutPrefix = raw.includes(':') ? raw.split(':')[1] : raw;
  const cleaned = withoutPrefix.replace(/\..*$/, '').replace(/[^A-Z0-9]/g, '');
  if (cleaned === 'XAUUSDT' || cleaned === 'XAUTUSDT') return 'XAUTUSDT';
  return cleaned;
}

export function getSymbolQuantityMeta(symbol?: string, assetType?: AssetType): QuantityMeta {
  const normalized = normalizeSymbolForPrecision(symbol);

  if (assetType === 'FOREX') {
    return { quantityPrecision: 2, stepSize: 0.01, minQty: 0.01 };
  }

  if (assetType === 'VN_STOCK') {
    return { quantityPrecision: 0, stepSize: 100, minQty: 100 };
  }

  if (assetType === 'VN_DERIVATIVES') {
    return { quantityPrecision: 0, stepSize: 1, minQty: 1 };
  }

  if (assetType === 'CRYPTO') {
    if (normalized === 'XAUTUSDT') {
      return { quantityPrecision: 3, stepSize: 0.001, minQty: 0.001 };
    }
    if (normalized.endsWith('USDT') || normalized.endsWith('BTC') || normalized.endsWith('ETH')) {
      return { quantityPrecision: 4, stepSize: 0.0001, minQty: 0.0001 };
    }
    return { quantityPrecision: 4, stepSize: 0.0001, minQty: 0.0001 };
  }

  return { quantityPrecision: 4, stepSize: 0.0001, minQty: 0.0001 };
}

function roundToStep(value: number, step: number, precision: number): number {
  if (step <= 0) return parseFloat(value.toFixed(precision));
  const rounded = Math.floor(value / step + Number.EPSILON) * step;
  return parseFloat(Math.max(0, rounded).toFixed(precision));
}

export function computePosition(p: ComputeParams): ComputeResult {
  const { assetType, entry, sl, capital, riskPct, leverage = 1 } = p;
  const riskAmount = capital * (riskPct / 100);

  if (!entry || !isFinite(entry) || entry <= 0) return { qty: null, unit: '-', marginRequired: null, notional: null, riskAmount };

  if (assetType === 'VN_STOCK') {
    // entry and sl are in chart units (e.g., 20.566). To convert to VND multiply by 1000.
    const distance = Math.abs(entry - sl) || 1;
    // riskAmount is in VND; per-share risk in VND is distance * 1000
    const rawQty = riskAmount / (distance * 1000);
    const qty = Math.max(0, Math.floor(rawQty));
    const notional = qty * entry * 1000;
    const marginRequired = qty * entry * 1000 * (leverage > 1 ? Math.min(1, 1 / leverage) : 1);
    return { qty, unit: 'Qty', marginRequired, notional, riskAmount };
  }

  if (assetType === 'VN_DERIVATIVES') {
    const distance = Math.abs(entry - sl) || 1;
    const contractPointValue = 100000; // 1 point = 100,000 VND
    const qty = Math.floor(riskAmount / (distance * contractPointValue));
    const marginRequired = qty * contractPointValue;
    return { qty, unit: 'HĐ', marginRequired, notional: qty * contractPointValue * entry, riskAmount };
  }

  if (assetType === 'FOREX') {
    const contractSize = 100;
    const distance = Math.abs(entry - sl) || 0.0001;
    let qty = riskAmount / (distance * contractSize);
    qty = Math.max(0.01, parseFloat(qty.toFixed(2)));
    const marginRequired = null;
    return { qty, unit: 'Lot', marginRequired, notional: qty * contractSize * entry, riskAmount };
  }

  if (assetType === 'CRYPTO') {
    const { quantityPrecision, stepSize, minQty } = getSymbolQuantityMeta(p.symbol, assetType);
    const rawQty = (capital * leverage) / entry;
    const qty = Math.max(minQty, roundToStep(rawQty, stepSize, quantityPrecision));
    const notional = qty * entry;
    const marginRequired = leverage > 0 ? notional / leverage : notional;
    return { qty, unit: 'Qty', marginRequired, notional, riskAmount };
  }

  return { qty: null, unit: '-', marginRequired: null, notional: null, riskAmount };
}

function getSlippageWarningThreshold(assetType: AssetType) {
  if (assetType === 'VN_STOCK' || assetType === 'VN_DERIVATIVES') {
    return 1.0;
  }
  return 0.5;
}

export function generateTradingAdvise(
  actualEntry: number,
  idealEntry: number,
  actualSL: number,
  idealSL: number,
  assetType: AssetType,
  direction: 'LONG' | 'SHORT' = 'LONG'
) {
  const idealGap = Math.abs(idealEntry - idealSL) || 0.000001;
  const actualGap = Math.abs(actualEntry - actualSL) || 0.000001;

  const slippagePct = idealEntry ? (((actualEntry - idealEntry) / idealEntry) * 100) : 0;
  const gapDeltaPct = idealGap ? (((actualGap - idealGap) / idealGap) * 100) : 0;

  const WARNING_THRESHOLD_PCT = getSlippageWarningThreshold(assetType);

  if (slippagePct > WARNING_THRESHOLD_PCT) {
    return {
      status: `⚠️ VÀO LỆNH MUỘN (Trượt giá +${slippagePct.toFixed(2)}%)`,
      level: 'warning',
      advise: `Bạn vào muộn ${(actualEntry - idealEntry).toFixed(2)} giá so với Entry tối ưu. Khoảng cách đến SL thực tế có thể nới rộng ${gapDeltaPct.toFixed(2)}%.`,
      slippagePct,
      idealGap,
      actualGap,
      gapDeltaPct,
    };
  }

  if (actualGap > idealGap + 0.01) {
    return {
      status: `⚠️ RỦI RO TĂNG (SL thực tế rộng hơn mẫu)` ,
      level: 'warning',
      advise: `Mức giá vào tốt nhưng khoảng cách đến SL thực tế rộng hơn mẫu ${gapDeltaPct.toFixed(2)}%. Cân nhắc giảm khối lượng hoặc dịch SL.`,
      slippagePct,
      idealGap,
      actualGap,
      gapDeltaPct,
    };
  }

  if (slippagePct < -WARNING_THRESHOLD_PCT) {
    const improvementPct = Math.abs(slippagePct);
    return {
      status: `🔥 VỊ THẾ TỐT HƠN MẪU (Tối ưu ${improvementPct.toFixed(2)}%)`,
      level: 'success',
      advise: `Mức giá khớp thực tế tốt hơn hệ thống dự toán và khoảng cách đến SL không tăng thêm.`,
      slippagePct,
      improvementPct,
      idealGap,
      actualGap,
      gapDeltaPct,
    };
  }

  return {
    status: `✅ KHỚP CHUẨN XÁC VỊ THẾ`,
    level: 'ok',
    advise: `Vị thế khớp hoàn hảo với hệ thống.`,
    slippagePct,
    idealGap,
    actualGap,
    gapDeltaPct,
  };
}

// Utility: calculate slippage percent (exported for UI use if needed)
export interface DynamicTradeParams {
  actualEntry: number;
  actualCapital: number;
  actualLeverage: number;
  actualSL?: number;
  idealEntry: number;
  idealSL: number;
  idealTP1: number;
  idealTP2: number;
  atr: number;
  assetType: AssetType;
  symbol?: string;
  direction?: 'LONG' | 'SHORT';
  // Optional market/scan-derived helpers
  vwapPosition?: 'ABOVE' | 'BELOW' | 'AT';
  fvg?: boolean;
  fvgTop?: number; // approximate top of FVG / recent swing high
  fvgBottom?: number; // approximate bottom of FVG / recent swing low
  moneySurge?: boolean;
  dividendStrike?: boolean;
  marketPrice?: number; // scanner current price (if different from actualEntry)
}

export interface DynamicTradeStats {
  safeSL: number;
  safeGap: number;
  actualSL: number;
  actualGap: number;
  optimalLeverage: number;
  liquidationPrice: number;
  isLeverageTooHigh: boolean;
  totalPositionSize: number;
  qty: number;
  realLossCash: number;
  realLossCashActualSL: number;
  realProfitTP1: number;
  realProfitTP2: number;
  slippagePct: number;
}

function quantizePositionQty(assetType: AssetType, symbol: string | undefined, rawQty: number) {
  if (!isFinite(rawQty) || rawQty <= 0) return 0;

  if (assetType === 'VN_STOCK') {
    // VN stock shares must be in lots of 100 as per algorithm docs.
    return Math.floor(rawQty / 100) * 100;
  }

  if (assetType === 'VN_DERIVATIVES') {
    return Math.floor(rawQty);
  }

  if (assetType === 'FOREX') {
    return Math.max(0.01, parseFloat(rawQty.toFixed(2)));
  }

  const { quantityPrecision, stepSize, minQty } = getSymbolQuantityMeta(symbol, assetType);
  return Math.max(minQty, roundToStep(rawQty, stepSize, quantityPrecision));
}

export function getSafeSL(
  idealSL: number, 
  atr: number, 
  direction: 'LONG' | 'SHORT' = 'LONG',
  assetType?: AssetType | string
) {
  // Chuẩn hóa đệm Stop Loss V67: 1.0 ATR cho Cổ phiếu VN chống quét ATC, 1.2 ATR cho Crypto chống râu nến biến động mạnh
  const isVn = assetType === 'VN_STOCK' || assetType === 'VN_DERIVATIVES';
  const multiplier = isVn ? 1.0 : 1.2;
  const buffer = multiplier * (atr || 0);
  return direction === 'LONG' ? Math.max(0.000001, idealSL - buffer) : idealSL + buffer;
}

/**
 * LÁ CHẮN BẢO VỆ MỐC GIÁ VỊ THẾ TOÀN DIỆN (GUARANTEED POSITION SL/TP SHIELD)
 * Triệt tiêu hoàn toàn lỗi Entry == SL == TP1 trên mọi thị trường (VN Stock, Crypto, Forex).
 * Luôn đảm bảo:
 * - LONG: SL < Entry (cắt lỗ thấp hơn giá vào), TP1 > Entry (chốt lời cao hơn giá vào, R:R >= 1:2)
 * - SHORT: SL > Entry (cắt lỗ cao hơn giá vào), TP1 < Entry (chốt lời thấp hơn giá vào, R:R >= 1:2)
 */
export function getGuaranteedPositionSLTP(
  symbol: string,
  entry: number,
  direction: 'LONG' | 'SHORT' = 'LONG',
  rawSL?: number,
  rawTP1?: number,
  atr?: number
) {
  const safeEntry = entry > 0 ? entry : 1;
  const assetType = getAssetType(symbol);
  const isVn = assetType === 'VN_STOCK' || assetType === 'VN_DERIVATIVES';
  
  // Tỷ lệ rủi ro tối thiểu chuẩn theo trường phái V67 / Minervini / CANSLIM:
  // Cổ phiếu VN: biên độ cắt lỗ chuẩn 5%, Crypto: biên độ 4%
  const defaultRiskPct = isVn ? 0.05 : 0.04;
  const defaultRewardRatio = 2.0; // Tỷ lệ R:R chuẩn tối thiểu 1 : 2

  // 1. TÍNH TOÁN VÀ BẢO VỆ MỐC CẮT LỖ (SL)
  let sl = rawSL;
  const isSlInvalid = !sl || !Number.isFinite(sl) || sl <= 0 || 
    (direction === 'LONG' && sl >= safeEntry) || 
    (direction === 'SHORT' && sl <= safeEntry);

  if (isSlInvalid) {
    if (atr && atr > 0 && atr < safeEntry * 0.2) {
      sl = direction === 'LONG' ? safeEntry - 1.5 * atr : safeEntry + 1.5 * atr;
    } else {
      sl = direction === 'LONG' ? safeEntry * (1 - defaultRiskPct) : safeEntry * (1 + defaultRiskPct);
    }
  }

  // Khóa cứng trần bảo vệ logic:
  if (direction === 'LONG' && sl! >= safeEntry) {
    sl = safeEntry * (1 - defaultRiskPct);
  } else if (direction === 'SHORT' && sl! <= safeEntry) {
    sl = safeEntry * (1 + defaultRiskPct);
  }

  const finalSL = sl!;
  const riskDistance = Math.max(safeEntry * 0.01, Math.abs(safeEntry - finalSL));

  // 2. TÍNH TOÁN VÀ BẢO VỆ MỐC CHỐT LỜI (TP1, TP2, TP3)
  let tp1 = rawTP1;
  const isTp1Invalid = !tp1 || !Number.isFinite(tp1) || tp1 <= 0 ||
    (direction === 'LONG' && tp1 <= safeEntry) ||
    (direction === 'SHORT' && tp1 >= safeEntry);

  if (isTp1Invalid) {
    tp1 = direction === 'LONG' ? safeEntry + riskDistance * defaultRewardRatio : safeEntry - riskDistance * defaultRewardRatio;
  }

  // Khóa cứng trần bảo vệ logic:
  if (direction === 'LONG' && tp1! <= safeEntry) {
    tp1 = safeEntry + riskDistance * defaultRewardRatio;
  } else if (direction === 'SHORT' && tp1! >= safeEntry) {
    tp1 = safeEntry - riskDistance * defaultRewardRatio;
  }

  const finalTP1 = tp1!;
  const tp2 = direction === 'LONG' ? safeEntry + riskDistance * 3.0 : safeEntry - riskDistance * 3.0;
  const tp3 = direction === 'LONG' ? safeEntry + riskDistance * 4.0 : safeEntry - riskDistance * 4.0;
  const breakevenTrigger = direction === 'LONG' ? safeEntry + riskDistance * 0.5 : safeEntry - riskDistance * 0.5;

  return {
    sl: Number(finalSL.toFixed(4)),
    tp1: Number(finalTP1.toFixed(4)),
    tp2: Number(tp2.toFixed(4)),
    tp3: Number(tp3.toFixed(4)),
    breakevenTrigger: Number(breakevenTrigger.toFixed(4)),
    riskDistance: Number(riskDistance.toFixed(4)),
  };
}

/**
 * Trọng tài kiểm tra kích hoạt cắn lệnh Limit giả lập thời gian thực (Real-time Matching Engine)
 */
export function checkLimitOrderTrigger(
  direction: 'LONG' | 'SHORT',
  limitPrice: number,
  currentPrice: number,
  lowPrice?: number,
  highPrice?: number
): { isFilled: boolean; filledPrice: number } {
  if (!limitPrice || limitPrice <= 0 || !currentPrice || currentPrice <= 0) {
    return { isFilled: false, filledPrice: 0 };
  }

  if (direction === 'LONG') {
    // Với lệnh LONG: Giá thị trường giảm chạm hoặc xuyên qua mốc Limit (hoặc nến có râu Low <= Limit)
    const effectiveLow = (lowPrice && lowPrice > 0) ? Math.min(currentPrice, lowPrice) : currentPrice;
    if (effectiveLow <= limitPrice) {
      return { isFilled: true, filledPrice: limitPrice };
    }
  } else {
    // Với lệnh SHORT: Giá thị trường tăng chạm hoặc vượt qua mốc Limit (hoặc nến có râu High >= Limit)
    const effectiveHigh = (highPrice && highPrice > 0) ? Math.max(currentPrice, highPrice) : currentPrice;
    if (effectiveHigh >= limitPrice) {
      return { isFilled: true, filledPrice: limitPrice };
    }
  }

  return { isFilled: false, filledPrice: 0 };
}

/**
 * Tính khoảng cách phần trăm từ giá hiện tại tới giá Limit (Khoảng cách rình mồi)
 */
export function calculateDistanceToLimit(
  limitPrice: number,
  currentPrice: number,
  direction: 'LONG' | 'SHORT'
): { gap: number; pct: number; isAhead: boolean } {
  if (!limitPrice || !currentPrice || limitPrice <= 0 || currentPrice <= 0) {
    return { gap: 0, pct: 0, isAhead: false };
  }

  const gap = Math.abs(currentPrice - limitPrice);
  const pct = (gap / currentPrice) * 100;
  // isAhead: Đã đi quá giá limit (sẵn sàng khớp)
  const isAhead = direction === 'LONG' ? currentPrice <= limitPrice : currentPrice >= limitPrice;

  return { gap, pct, isAhead };
}

// ============================================================================
// PHẦN: KIỂM ĐỊNH MỐC CẮT LỖ (SL) & CHỐT LỜI (TP) TỰ ĐẶT (CUSTOM SL/TP RISK VALIDATOR)
// ============================================================================

export interface CustomSLTPValidation {
  isValid: boolean;
  severity: 'safe' | 'warning' | 'danger';
  messages: string[];
  riskRewardRatio?: number;
  riskCash?: number;
  riskPct?: number;
  rewardCash?: number;
  rewardPct?: number;
  slDistancePct?: number;
  tpDistancePct?: number;
  isSLBeyondLiquidation: boolean;
  isSLWrongDirection: boolean;
  isTPWrongDirection: boolean;
  liquidationPrice: number;
}

/**
 * Trọng tài kiểm định rủi ro mốc SL và TP do người dùng tự nhập bằng tay
 * Phát hiện ngay tử huyệt đòn bẩy: SL xa hơn mốc thanh lý Liquidation, SL ngược hướng, R:R kém, đòn bẩy quá ngắn/dài.
 */
export function validateCustomSLTP(params: {
  direction: 'LONG' | 'SHORT';
  entry: number;
  sl?: number;
  tp?: number;
  leverage: number;
  capital: number;
  liquidationPrice?: number;
  atr?: number;
  assetType?: AssetType | string;
}): CustomSLTPValidation {
  const { direction, entry, sl, tp, leverage, capital, atr } = params;
  const messages: string[] = [];
  let isSLBeyondLiquidation = false;
  let isSLWrongDirection = false;
  let isTPWrongDirection = false;

  const rawLiq = params.liquidationPrice && params.liquidationPrice > 0
    ? params.liquidationPrice
    : getLiquidation(entry, leverage, direction);
  const liqPrice = Number(rawLiq.toFixed(4));

  if (!entry || entry <= 0) {
    return {
      isValid: false,
      severity: 'warning',
      messages: ['Vui lòng nhập giá vào lệnh (Entry) hợp lệ để hệ thống tính toán rủi ro.'],
      isSLBeyondLiquidation: false,
      isSLWrongDirection: false,
      isTPWrongDirection: false,
      liquidationPrice: liqPrice,
    };
  }

  let severity: 'safe' | 'warning' | 'danger' = 'safe';

  // 1. KIỂM ĐỊNH MỨC STOP LOSS (SL)
  if (sl !== undefined && sl > 0) {
    // 1.1 Sai hướng vị thế
    if (direction === 'LONG' && sl >= entry) {
      isSLWrongDirection = true;
      severity = 'danger';
      messages.push(`❌ LỖI VỊ THẾ LONG: Mức Cắt Lỗ (${sl}) phải THẤP HƠN giá Entry (${entry}).`);
    } else if (direction === 'SHORT' && sl <= entry) {
      isSLWrongDirection = true;
      severity = 'danger';
      messages.push(`❌ LỖI VỊ THẾ SHORT: Mức Cắt Lỗ (${sl}) phải CAO HƠN giá Entry (${entry}).`);
    }

    // 1.2 Xa hơn mốc thanh lý Liquidation (TỬ HUYỆT ĐÒN BẨY)
    if (!isSLWrongDirection && leverage > 1 && liqPrice > 0) {
      if (direction === 'LONG' && sl <= liqPrice) {
        isSLBeyondLiquidation = true;
        severity = 'danger';
        messages.push(
          `❌ TỬ HUYỆT RỦI RO: Mức SL (${sl}) nằm DƯỚI mốc thanh lý Liquidation (${liqPrice.toFixed(4)}). Tài khoản sẽ bị cháy sạch toàn bộ vốn trước khi giá kịp chạm tới SL! Vui lòng nâng SL cao hơn ${liqPrice.toFixed(4)} hoặc hạ đòn bẩy.`
        );
      } else if (direction === 'SHORT' && sl >= liqPrice) {
        isSLBeyondLiquidation = true;
        severity = 'danger';
        messages.push(
          `❌ TỬ HUYỆT RỦI RO: Mức SL (${sl}) nằm TRÊN mốc thanh lý Liquidation (${liqPrice.toFixed(4)}). Tài khoản sẽ bị cháy sạch toàn bộ vốn trước khi giá kịp chạm tới SL! Vui lòng hạ SL thấp hơn ${liqPrice.toFixed(4)} hoặc hạ đòn bẩy.`
        );
      }
    }

    // 1.3 Khoảng cách SL quá hẹp (Dễ bị dính Whipsaw quét râu nến)
    if (!isSLWrongDirection && !isSLBeyondLiquidation) {
      const slGap = Math.abs(entry - sl);
      const slDistPct = (slGap / entry) * 100;
      if (slDistPct < 0.4 || (atr && atr > 0 && slGap < 0.5 * atr)) {
        if (severity !== 'danger') severity = 'warning';
        messages.push(
          `⚠️ CẢNH BÁO ĐÒN BẨY / BIÊN ĐỘ QUÁ NGẮN: Khoảng cách SL chỉ cách Entry ${slDistPct.toFixed(2)}%. Biên độ quá hẹp rất dễ bị râu nến thị trường quét dính trước khi chạy đúng xu hướng.`
        );
      }
    }
  }

  // 2. KIỂM ĐỊNH MỨC TAKE PROFIT (TP)
  if (tp !== undefined && tp > 0) {
    if (direction === 'LONG' && tp <= entry) {
      isTPWrongDirection = true;
      severity = 'danger';
      messages.push(`❌ LỖI VỊ THẾ LONG: Mức Chốt Lời (${tp}) phải CAO HƠN giá Entry (${entry}).`);
    } else if (direction === 'SHORT' && tp >= entry) {
      isTPWrongDirection = true;
      severity = 'danger';
      messages.push(`❌ LỖI VỊ THẾ SHORT: Mức Chốt Lời (${tp}) phải THẤP HƠN giá Entry (${entry}).`);
    }
  }

  // 3. TÍNH TOÁN TỶ LỆ R:R VÀ THIỆT HẠI / LỢI NHUẬN DỰ KIẾN
  let riskRewardRatio: number | undefined;
  let riskCash: number | undefined;
  let riskPct: number | undefined;
  let rewardCash: number | undefined;
  let rewardPct: number | undefined;
  let slDistancePct: number | undefined;
  let tpDistancePct: number | undefined;

  const notional = capital * leverage;

  if (sl !== undefined && sl > 0 && !isSLWrongDirection) {
    const slGap = Math.abs(entry - sl);
    slDistancePct = Number(((slGap / entry) * 100).toFixed(2));
    const rawRiskCash = notional * (slGap / entry);
    riskCash = isSLBeyondLiquidation ? capital : Math.min(capital, rawRiskCash);
    riskPct = capital > 0 ? Number(((riskCash / capital) * 100).toFixed(2)) : 0;
  }

  if (tp !== undefined && tp > 0 && !isTPWrongDirection) {
    const tpGap = Math.abs(tp - entry);
    tpDistancePct = Number(((tpGap / entry) * 100).toFixed(2));
    rewardCash = notional * (tpGap / entry);
    rewardPct = capital > 0 ? Number(((rewardCash / capital) * 100).toFixed(2)) : 0;
  }

  if (slDistancePct && tpDistancePct && slDistancePct > 0) {
    riskRewardRatio = Number((tpDistancePct / slDistancePct).toFixed(2));
    if (riskRewardRatio < 1.0) {
      if (severity !== 'danger') severity = 'warning';
      messages.push(
        `⚠️ TỶ LỆ R:R KÉM (1:${riskRewardRatio}): Kỳ vọng lợi nhuận thấp hơn mức rủi ro chấp nhận mất. Tiêu chuẩn khuyến nghị là R:R tối thiểu từ 1:1.5 đến 1:2.`
      );
    }
  }

  if (messages.length === 0) {
    messages.push('✅ Thiết lập mốc SL/TP an toàn: Mức SL nằm trong biên độ an toàn trước ngưỡng Liquidation.');
  }

  const isValid = !isSLBeyondLiquidation && !isSLWrongDirection && !isTPWrongDirection;

  return {
    isValid,
    severity,
    messages,
    riskRewardRatio,
    riskCash: riskCash ? Number(riskCash.toFixed(2)) : undefined,
    riskPct,
    rewardCash: rewardCash ? Number(rewardCash.toFixed(2)) : undefined,
    rewardPct,
    slDistancePct,
    tpDistancePct,
    isSLBeyondLiquidation,
    isSLWrongDirection,
    isTPWrongDirection,
    liquidationPrice: liqPrice,
  };
}

// ============================================================================
// PHẦN: CẦU DAO BẢO VỆ TÀI NGUYÊN & TRẦN VỊ THẾ AN TOÀN (CIRCUIT BREAKER LIMITS)
// ============================================================================

export const MAX_ACTIVE_POSITIONS_LIMIT = 15;
export const MAX_PENDING_ORDERS_LIMIT = 15;
export const MAX_TOTAL_POSITIONS_LIMIT = 30;

// ============================================================================
// PHẦN: QUẢN LÝ LỊCH SỬ GIAO DỊCH & DỌN DẸP 30 NGÀY (TRADE HISTORY 30-DAY LEDGER)
// ============================================================================

export const MAX_HISTORY_DAYS = 30;
export const MAX_HISTORY_AGE_MS = 30 * 24 * 60 * 60 * 1000; // 30 ngày tính theo mili-giây

export type TradeCloseReason = 'TAKE_PROFIT' | 'STOP_LOSS' | 'MANUAL_CLOSE' | 'LIQUIDATION';
export type TradeResultType = 'WIN' | 'LOSS' | 'BREAKEVEN';

export interface PositionTPSLTriggerResult {
  isTriggered: boolean;
  reason?: TradeCloseReason;
  triggerPrice: number;
  triggerTime: number;
}

/**
 * Trọng tài kiểm tra kích hoạt Chốt Lời (Take Profit) và Cắt Lỗ (Stop Loss) thời gian thực
 */
export function checkPositionTPSLTrigger(
  position: {
    direction: 'LONG' | 'SHORT';
    actualEntry: number;
    sl: number;
    tp1: number;
    tp2?: number;
    liquidationPrice?: number;
  },
  currentPrice: number,
  lowPrice?: number,
  highPrice?: number,
  timestamp = Date.now()
): PositionTPSLTriggerResult {
  if (!position || !currentPrice || currentPrice <= 0) {
    return { isTriggered: false, triggerPrice: 0, triggerTime: timestamp };
  }

  const { direction, sl, tp1, liquidationPrice } = position;
  const effectiveLow = (lowPrice && lowPrice > 0) ? Math.min(currentPrice, lowPrice) : currentPrice;
  const effectiveHigh = (highPrice && highPrice > 0) ? Math.max(currentPrice, highPrice) : currentPrice;

  if (direction === 'LONG') {
    // 1. Kiểm tra thanh lý (Liquidation)
    if (liquidationPrice && liquidationPrice > 0 && effectiveLow <= liquidationPrice) {
      return { isTriggered: true, reason: 'LIQUIDATION', triggerPrice: liquidationPrice, triggerTime: timestamp };
    }
    // 2. Kiểm tra Cắt lỗ (Stop Loss)
    if (sl && sl > 0 && effectiveLow <= sl) {
      return { isTriggered: true, reason: 'STOP_LOSS', triggerPrice: sl, triggerTime: timestamp };
    }
    // 3. Kiểm tra Chốt lời (Take Profit)
    if (tp1 && tp1 > 0 && effectiveHigh >= tp1) {
      return { isTriggered: true, reason: 'TAKE_PROFIT', triggerPrice: tp1, triggerTime: timestamp };
    }
  } else {
    // SHORT
    // 1. Kiểm tra thanh lý (Liquidation)
    if (liquidationPrice && liquidationPrice > 0 && effectiveHigh >= liquidationPrice) {
      return { isTriggered: true, reason: 'LIQUIDATION', triggerPrice: liquidationPrice, triggerTime: timestamp };
    }
    // 2. Kiểm tra Cắt lỗ (Stop Loss)
    if (sl && sl > 0 && effectiveHigh >= sl) {
      return { isTriggered: true, reason: 'STOP_LOSS', triggerPrice: sl, triggerTime: timestamp };
    }
    // 3. Kiểm tra Chốt lời (Take Profit)
    if (tp1 && tp1 > 0 && effectiveLow <= tp1) {
      return { isTriggered: true, reason: 'TAKE_PROFIT', triggerPrice: tp1, triggerTime: timestamp };
    }
  }

  return { isTriggered: false, triggerPrice: 0, triggerTime: timestamp };
}

export interface ReplayPositionResult {
  status: 'REMAINS_PENDING' | 'BECOMES_ACTIVE' | 'CLOSED';
  updatedPosition: any;
  historyRecord?: TradeHistoryRecord;
}

/**
 * THUẬT TOÁN TÁI HIỆN NẾN LỊCH SỬ KHI VẮNG MẶT (HISTORICAL CANDLESTICK REPLAY ENGINE)
 * Giải quyết triệt để bài toán: Đặt Limit xong tắt ứng dụng 2 ngày sau mới mở lại.
 * Duyệt tuần tự chuỗi nến theo dòng thời gian để xác định chính xác:
 * 1. Nến nào cắn khớp Limit?
 * 2. Sau đó nến nào chạm TP hay chạm SL trước?
 * 3. Ghi nhận thời gian closedAt chuẩn xác theo timestamp của nến đó.
 */
export function replayCandlesForPosition(params: {
  position: any;
  bars: Array<{ openTime: number; open: number; high: number; low: number; close: number }>;
  sinceTimestamp: number;
  assetType?: AssetType | string;
}): ReplayPositionResult {
  const { position, bars, sinceTimestamp, assetType } = params;
  if (!position || !Array.isArray(bars) || bars.length === 0) {
    return { status: position?.status === 'PENDING' ? 'REMAINS_PENDING' : 'BECOMES_ACTIVE', updatedPosition: position };
  }

  // Lọc và sắp xếp nến tăng dần theo thời gian từ mốc sinceTimestamp
  const sortedBars = [...bars]
    .filter((b) => b && typeof b.openTime === 'number' && b.openTime >= sinceTimestamp)
    .sort((a, b) => a.openTime - b.openTime);

  if (sortedBars.length === 0) {
    return { status: position?.status === 'PENDING' ? 'REMAINS_PENDING' : 'BECOMES_ACTIVE', updatedPosition: position };
  }

  let currentPos = { ...position };

  for (const bar of sortedBars) {
    // 1. Nếu lệnh đang là PENDING (Limit)
    if (currentPos.status === 'PENDING') {
      const limitPrice = currentPos.limitPrice || currentPos.actualEntry;
      const trigger = checkLimitOrderTrigger(
        currentPos.direction,
        limitPrice,
        bar.close,
        bar.low,
        bar.high
      );

      if (trigger.isFilled) {
        // Cắn khớp tại nến này
        currentPos = {
          ...currentPos,
          status: 'ACTIVE',
          filledAt: bar.openTime,
          filledPrice: trigger.filledPrice,
          actualEntry: trigger.filledPrice,
        };
        // Tiếp tục duyệt các nến kế tiếp với vai trò là ACTIVE
        continue;
      } else {
        // Chưa khớp tại nến này, tiếp tục chờ
        continue;
      }
    }

    // 2. Nếu lệnh đang ACTIVE -> Kiểm tra chạm SL hoặc TP
    if (currentPos.status === 'ACTIVE') {
      const tpsl = checkPositionTPSLTrigger(
        currentPos,
        bar.close,
        bar.low,
        bar.high,
        bar.openTime
      );

      if (tpsl.isTriggered) {
        // Đóng vị thế chính xác tại cây nến này!
        const historyRecord = createTradeHistoryRecord({
          position: currentPos,
          exitPrice: tpsl.triggerPrice,
          closeReason: tpsl.reason,
          assetType,
        });

        // Ghi nhận thời gian đóng theo timestamp của cây nến đó
        historyRecord.closedAt = tpsl.triggerTime;

        return {
          status: 'CLOSED',
          updatedPosition: { ...currentPos, status: 'CLOSED' },
          historyRecord,
        };
      }
    }
  }

  return {
    status: currentPos.status === 'PENDING' ? 'REMAINS_PENDING' : 'BECOMES_ACTIVE',
    updatedPosition: currentPos,
  };
}

export interface TradeHistoryRecord {
  id: string;
  symbol: string;
  direction: 'LONG' | 'SHORT';
  orderType: 'MARKET' | 'LIMIT';
  actualEntry: number;
  exitPrice: number;
  actualCapital: number;
  actualLeverage: number;
  quantity?: number;
  sl: number;
  tp1: number;
  tp2?: number;
  pnlCash: number;
  pnlPct: number;
  result: TradeResultType;
  closeReason: TradeCloseReason;
  openedAt: number;
  closedAt: number;
}

export interface TradeHistoryStats {
  totalTrades: number;
  winCount: number;
  lossCount: number;
  breakevenCount: number;
  winRate: number; // 0 - 100 %
  totalPnLCash: number;
  totalPnLPct: number;
  avgWin: number;
  avgLoss: number;
  profitFactor: number;
}

/**
 * LÁ CHẮN DỌN DẸP BỘ NHỚ LỊCH SỬ GIAO DỊCH (30-DAY AUTO PRUNING ENGINE)
 * Tự động lọc bỏ các bản ghi cũ hơn 30 ngày, chống phình LocalStorage và bảo toàn hiệu năng.
 */
export function pruneTradeHistory(
  records: TradeHistoryRecord[],
  maxAgeMs = MAX_HISTORY_AGE_MS
): TradeHistoryRecord[] {
  if (!Array.isArray(records)) return [];
  const cutoff = Date.now() - maxAgeMs;
  return records
    .filter((r) => r && typeof r.closedAt === 'number' && r.closedAt >= cutoff)
    .sort((a, b) => b.closedAt - a.closedAt);
}

/**
 * Tính toán báo cáo thống kê hiệu suất lịch sử giao dịch (Performance Analytics)
 */
export function calculateTradeHistoryStats(
  records: TradeHistoryRecord[]
): TradeHistoryStats {
  if (!Array.isArray(records) || records.length === 0) {
    return {
      totalTrades: 0,
      winCount: 0,
      lossCount: 0,
      breakevenCount: 0,
      winRate: 0,
      totalPnLCash: 0,
      totalPnLPct: 0,
      avgWin: 0,
      avgLoss: 0,
      profitFactor: 0,
    };
  }

  let winCount = 0;
  let lossCount = 0;
  let breakevenCount = 0;
  let totalPnLCash = 0;
  let totalPnLPct = 0;
  let totalWinCash = 0;
  let totalLossCash = 0;

  for (const r of records) {
    const cash = Number(r.pnlCash) || 0;
    const pct = Number(r.pnlPct) || 0;
    totalPnLCash += cash;
    totalPnLPct += pct;

    if (r.result === 'WIN' || cash > 0.0001) {
      winCount++;
      totalWinCash += Math.max(0, cash);
    } else if (r.result === 'LOSS' || cash < -0.0001) {
      lossCount++;
      totalLossCash += Math.abs(cash);
    } else {
      breakevenCount++;
    }
  }

  const totalTrades = records.length;
  const winRate = totalTrades > 0 ? Number(((winCount / totalTrades) * 100).toFixed(2)) : 0;
  const avgWin = winCount > 0 ? Number((totalWinCash / winCount).toFixed(2)) : 0;
  const avgLoss = lossCount > 0 ? Number((totalLossCash / lossCount).toFixed(2)) : 0;
  const profitFactor = totalLossCash > 0
    ? Number((totalWinCash / totalLossCash).toFixed(2))
    : (totalWinCash > 0 ? 999 : 0);

  return {
    totalTrades,
    winCount,
    lossCount,
    breakevenCount,
    winRate,
    totalPnLCash: Number(totalPnLCash.toFixed(2)),
    totalPnLPct: Number(totalPnLPct.toFixed(2)),
    avgWin,
    avgLoss,
    profitFactor,
  };
}

/**
 * Đóng vị thế và tạo bản ghi lịch sử giao dịch chuẩn xác (Trade History Generator)
 */
export function createTradeHistoryRecord(params: {
  position: {
    id: string;
    symbol: string;
    direction: 'LONG' | 'SHORT';
    orderType?: 'MARKET' | 'LIMIT';
    actualEntry: number;
    actualCapital: number;
    actualLeverage: number;
    quantity?: number;
    sl: number;
    tp1: number;
    tp2?: number;
    createdAt?: number;
  };
  exitPrice: number;
  closeReason?: TradeCloseReason;
  assetType?: AssetType | string;
}): TradeHistoryRecord {
  const { position, exitPrice, closeReason = 'MANUAL_CLOSE', assetType } = params;
  const entry = position.actualEntry > 0 ? position.actualEntry : 1;
  const isVn = assetType === 'VN_STOCK' || position.symbol.startsWith('HOSE:') || position.symbol.startsWith('HNX:') || position.symbol.startsWith('UPCOM:');
  const positionSize = position.actualCapital * (position.actualLeverage || 1);

  let pnlCash = 0;
  if (entry > 0) {
    if (position.direction === 'LONG') {
      pnlCash = positionSize * ((exitPrice - entry) / entry);
    } else {
      pnlCash = positionSize * ((entry - exitPrice) / entry);
    }
  }

  if (isVn) {
    pnlCash = Math.round(pnlCash);
  } else {
    pnlCash = Number(pnlCash.toFixed(2));
  }

  const pnlPct = position.actualCapital > 0
    ? Number(((pnlCash / position.actualCapital) * 100).toFixed(2))
    : 0;

  let result: TradeResultType = 'BREAKEVEN';
  if (pnlCash > 0.0001) result = 'WIN';
  else if (pnlCash < -0.0001) result = 'LOSS';

  return {
    id: `hist-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    symbol: position.symbol,
    direction: position.direction,
    orderType: position.orderType ?? 'MARKET',
    actualEntry: entry,
    exitPrice: Number(exitPrice.toFixed(4)),
    actualCapital: position.actualCapital,
    actualLeverage: position.actualLeverage || 1,
    quantity: position.quantity,
    sl: position.sl,
    tp1: position.tp1,
    tp2: position.tp2,
    pnlCash,
    pnlPct,
    result,
    closeReason,
    openedAt: position.createdAt || (Date.now() - 3600000),
    closedAt: Date.now(),
  };
}

export type NetflowStatus = 'outflow' | 'inflow' | 'neutral' | 'unknown';

export interface TP3TriggerParams {
  currentVolume: number;
  volumeMA26: number;
  netflowStatus: NetflowStatus;
}

export function isTP3Active(params: TP3TriggerParams) {
  const { currentVolume, volumeMA26, netflowStatus } = params;
  if (!currentVolume || !volumeMA26) return false;
  // Crypto TP3 activation guard:
  // - Volume candle > MA26
  // - On-chain flow indicates net outflow from exchanges
  return currentVolume > volumeMA26 && netflowStatus === 'outflow';
}

// ============================================================================
// PHẦN 1: THUẬT TOÁN CHỨNG KHOÁN VIỆT NAM
// ============================================================================

// Hàm tính Target Price dựa trên Fibonacci cho VN
export interface VNTargetPrices {
  tp1: number;
  tp2: number;
  tp3: number;
  tp3Active: boolean;
}

export interface VNTargetParams {
  entry: number;
  sl: number;
  direction: 'LONG' | 'SHORT';
  currentVolume: number;
  volumeMA26: number;
  hasInnerStrength?: boolean; // Nội lực 3T (Tiền dương, Tăng trưởng >15%, Tài sản sạch)
}

export function calculateVNTargetPrices(params: VNTargetParams): VNTargetPrices {
  const { entry, sl, direction, currentVolume, volumeMA26, hasInnerStrength = false } = params;
  
  const distance = Math.abs(entry - sl);
  if (distance <= 0) return { tp1: entry, tp2: entry, tp3: entry, tp3Active: false };

  // TP1: Vùng kháng cự cổ điển hoặc 1R
  const tp1 = direction === 'LONG' 
    ? entry + distance 
    : entry - distance;

  // TP2: Fibonacci 1.618
  const tp2 = direction === 'LONG'
    ? entry + distance * 1.618
    : entry - distance * 1.618;

  // TP3: Fibonacci 2.618 (chỉ kích hoạt nếu thỏa điều kiện)
  const tp3 = direction === 'LONG'
    ? entry + distance * 2.618
    : entry - distance * 2.618;

  // TP3 kích hoạt khi: Volume bùng nổ + On-chain outflow (Crypto) HOẶC Nội lực 3T (VN Stock)
  const tp3Active = (currentVolume > volumeMA26) && hasInnerStrength;

  return { tp1, tp2, tp3, tp3Active };
}

// Hàm xác định mốc ký quỹ tối đa theo quy định UBCKNN Việt Nam
export interface VNMarginConfig {
  maxLeverage: number; // Đòn bẩy tối đa theo từng nhóm cổ phiếu
  marginRatio: number; // Tỷ lệ ký quỹ (ví dụ: 0.3 = 30%)
  callMarginLevel: number; // Mức cảnh báo gọi vốn (ví dụ: 0.5 = 50% vốn còn lại)
}

export function getVNMarginConfig(symbol: string): VNMarginConfig {
  const upper = (symbol || '').toUpperCase().trim();
  const normalized = upper.includes(":") ? upper.split(":").pop() ?? upper : upper;
  const cleanSymbol = normalized.replace(/\..*$/, "");

  // Cổ phiếu cảnh báo: Không được phép vay
  if (/[A-Z]{3}C$/.test(cleanSymbol)) {
    return { maxLeverage: 1, marginRatio: 0, callMarginLevel: 0 };
  }

  // VN Derivatives: Ký quỹ quy định 13-17% (tương đương 5-7x leverage)
  if (/^VN30F/.test(cleanSymbol)) {
    return { maxLeverage: 7, marginRatio: 0.15, callMarginLevel: 0.5 };
  }

  // Cổ phiếu bình thường (Blue-chip, vốn hoá lớn)
  if (/^(FPT|VCB|ACB|TCB|CTG|BAA|HDB|SHB)$/.test(cleanSymbol)) {
    return { maxLeverage: 2.33, marginRatio: 0.43, callMarginLevel: 0.5 }; // 3:7 cho vay
  }

  // Cổ phiếu Mid-cap: 5:5 (tỷ lệ 50:50)
  if (/^[A-Z]{3}$/.test(cleanSymbol)) {
    return { maxLeverage: 2.0, marginRatio: 0.5, callMarginLevel: 0.5 };
  }

  // Mặc định: 2x leverage
  return { maxLeverage: 2, marginRatio: 0.5, callMarginLevel: 0.5 };
}

export interface ThreeTResult {
  label: 'Strong' | 'Medium' | 'Weak';
  score: number; // 1-10
  color: 'green' | 'yellow' | 'red';
}

/**
 * Compute 3T (Tiền - Tăng trưởng - Tài sản) label and score from innerStrength.
 * - Strong: growth >=8 && cashflow >=7 && assets >=7
 * - Medium: at least two metrics moderately good (>=6)
 * - Weak: otherwise
 */
export function computeThreeTLabel(innerStrength: { growth: number; cashflow: number; assets: number }): ThreeTResult {
  const { growth, cashflow, assets } = innerStrength || { growth: 0, cashflow: 0, assets: 0 };
  const score = Math.round((growth + cashflow + assets) / 3);

  if (growth >= 8 && cashflow >= 7 && assets >= 7) return { label: 'Strong', score, color: 'green' };

  const goodCount = [growth >= 6, cashflow >= 6, assets >= 6].filter(Boolean).length;
  if (goodCount >= 2) return { label: 'Medium', score, color: 'yellow' };

  return { label: 'Weak', score, color: 'red' };
}

// Hàm tính đòn bẩy tối đa an toàn cho VN (có ràng buộc Call Margin)
export function getOptimalVNLeverage(
  entry: number,
  safeSL: number,
  symbol: string,
  direction: 'LONG' | 'SHORT' = 'LONG'
): number {
  // entry and safeSL are chart units; operate directly on those values
  const gap = Math.abs(entry - safeSL);
  if (!entry || !isFinite(entry) || gap <= 0) return 1;

  const config = getVNMarginConfig(symbol);
  // Dynamic Margin Buffer: Trừ 5% biên độ an toàn
  const safeMaxLeverage = config.maxLeverage * 0.95;
  let raw = Math.floor(entry / gap);
  raw = Math.max(1, Math.min(safeMaxLeverage, raw));

  // Đảm bảo mốc call margin phải nằm dưới Safe SL tối thiểu 1%
  const minSafeDistance = 0.01 * Math.abs(safeSL);
  let lev = raw;

  while (lev > 1) {
    // Tính mốc Call Margin: nếu equity giảm xuống call level, sàn sẽ xử lý
    const callMarginPrice = direction === 'LONG'
      ? entry * (1 - (1 / lev) * config.callMarginLevel)
      : entry * (1 + (1 / lev) * config.callMarginLevel);

    const distToSL = Math.abs(callMarginPrice - safeSL);
    if (distToSL >= minSafeDistance) break;

    lev -= 1;
  }

  return Math.max(1, lev);
}

// ============================================================================
// PHẦN 2: BỘ LỌC CẢNH BÁO CHO BẢNG VỊ THẾ THỰC TẾ
// ============================================================================

export type PositionWarningLevel = 'ok' | 'warning' | 'danger';

export interface PositionWarning {
  level: PositionWarningLevel;
  status: string;
  message: string;
  details?: string;
}

export interface VNPositionRiskParams {
  actualEntry: number;
  idealEntry: number;
  idealSL: number;
  safeSL: number;
  actualLeverage: number;
  symbol: string;
  direction: 'LONG' | 'SHORT';
}

export function checkVNPositionRisk(params: VNPositionRiskParams): PositionWarning {
  const { actualEntry, idealEntry, idealSL, safeSL, actualLeverage, symbol, direction } = params;

  const config = getVNMarginConfig(symbol);
  const slippagePercent = ((actualEntry - idealEntry) / idealEntry) * 100;

  // ============================================================================
  // 🔴 TRẠNG THÁI 3: RỦI RO LỚN - VI PHẠM TỶ LỆ AN TOÀN SÀN
  // ============================================================================
  const callMarginPrice = direction === 'LONG'
    ? actualEntry * (1 - (1 / actualLeverage) * config.callMarginLevel)
    : actualEntry * (1 + (1 / actualLeverage) * config.callMarginLevel);

  const callMarginDist = Math.abs(callMarginPrice - safeSL);
  const minSafeDistance = 0.01 * Math.abs(safeSL);

  if (callMarginDist < minSafeDistance) {
    return {
      level: 'danger',
      status: '🚨 CẢNH BÁO CALL MARGIN',
      message: `Sàn sẽ xử lý tài khoản trước khi thị trường chạm điểm Safe SL kỹ thuật.`,
      details: `Mốc Call Margin: ${callMarginPrice.toFixed(2)} đang tiến sát Safe SL: ${safeSL.toFixed(2)}. Hạ ngay tỷ lệ margin hoặc đưa về tiền thịt!`
    };
  }

  // ============================================================================
  // 🟡 TRẠNG THÁI 2: ĐU ĐỈNH NGẮN HẠN (VÀO LỆNH MUỘN)
  // ============================================================================
  if (slippagePercent > 1.0) {
    return {
      level: 'warning',
      status: '⚠️ VÀO LỆNH MUỘN (Mua đuổi phiên ATO)',
      message: `Bạn đã mua đuổi vùng giá cao +${slippagePercent.toFixed(2)}%.`,
      details: `Khoảng cách đến Safe SL bị nới rộng. Gặp áp lực kẹp hàng T+. Khuyến nghị KHÔNG nở thêm margin mua gia tăng.`
    };
  }

  // ============================================================================
  // 🟢 TRẠNG THÁI 1: KHỚP VÙNG GIÁ AN TOÀN (FVG/Gap)
  // ============================================================================
  return {
    level: 'ok',
    status: '✅ KHỚP VÙNG GIÁ AN TOÀN',
    message: `Vị thế đẹp. Doanh nghiệp có nội lực 3T tăng trưởng >15%.`,
    details: `Khuyến nghị nắm giữ qua chu kỳ T+ để ăn trọn sóng.`
  };
}

export function getOptimalLeverage(entry: number, safeSL: number, direction: 'LONG' | 'SHORT' = 'LONG') {
  const gap = Math.abs(entry - safeSL);
  if (!entry || !isFinite(entry) || gap <= 0) return 1;
  let raw = Math.floor(entry / gap);
  raw = Math.max(1, Math.min(100, raw));

  // Ensure liquidation price stays at least 1% away from safeSL.
  const minSafeDistance = 0.01 * Math.abs(safeSL);
  let lev = raw;
  while (lev > 1) {
    const liq = getLiquidation(entry, lev, direction);
    const dist = Math.abs(liq - safeSL);
    if (dist >= minSafeDistance) break;
    lev -= 1;
  }

  return lev;
}

function computeCryptoSafeSL(price: number, atr: number, direction: 'LONG' | 'SHORT') {
  if (!price || !isFinite(price)) return 0;
  return direction === 'LONG' ? price - atr : price + atr;
}

function computeCryptoSafeLeverage(price: number, safeSL: number, direction: 'LONG' | 'SHORT', atr: number = 0) {
  const safeGapPct = Math.abs(price - safeSL) / price * 100;
  
  const mmrPct = 1.0; 
  // Vá lỗi code dư thừa: Chỉ cần fallback về 0 nếu atr không hợp lệ, Math.max sẽ tự chặn sàn 1.5
  const dynamicBuffer = Math.max(1.5, atr > 0 ? (atr / price * 100) : 0);
  const totalRiskBuffer = safeGapPct + dynamicBuffer + mmrPct;

  if (totalRiskBuffer <= 0) return 1; 
  let lev = Math.floor(100 / totalRiskBuffer);
  lev = Math.max(1, Math.min(lev, 100));

  while (lev > 1) {
    const liq = getLiquidation(price, lev, direction);
    const dist = Math.abs(liq - safeSL);
    const minSafeDistance = Math.abs(safeSL) * 0.015;
    const isSafe = direction === 'LONG' ? liq <= safeSL - minSafeDistance : liq >= safeSL + minSafeDistance;
    if (isSafe && dist >= minSafeDistance) break;
    lev -= 1;
  }

  return Math.max(1, lev);
}

export interface CryptoRiskEngineParams {
  price: number;
  score: number;
  signal: string;
  vwapPosition?: string;
  noisy?: boolean;
  volumeDivergence?: boolean;
  structure?: string;
  volumePressure?: boolean;
  fvg?: boolean;
  atr: number;
  direction: 'LONG' | 'SHORT';
  actualLeverage: number;
  capital: number;
  symbol?: string;
  
  // Smart Entry Parameters
  er?: number;
  mfi?: number;
  distance_to_fvg_bottom_pct?: number;
  cvd_divergence?: boolean;
  liquidity_sweep?: boolean;
  fvg_threshold_price?: number;
  fvg_50_price?: number;
  strategy_state?: string;

  // Kỹ thuật và Luồng lệnh
  volumeGreaterThanMA26?: boolean;
  priceClosesBelowBasis26?: boolean;
  structureBreakdown?: boolean;       // Báo động gãy cấu trúc CHoCH/BOS giảm H1
  orderBookImbalancePct?: number;     // Tỷ lệ phần trăm chặn lệnh Buy (Ví dụ: 65 = 65%)
  cvdSpeedBuyDominant?: boolean;      // Gia tốc dòng tiền phe mua áp đảo
  cvdAggressiveSelling?: boolean;     // Xả hàng quyết liệt

  // Khối dữ liệu On-chain
  fallbackMode?: boolean;             // Bật khi API On-chain bị lỗi/Null/Timeout
  onchainOutflowStrong?: boolean;     // Trạng thái rút sàn mạnh từ Cá mập
  onchainInflowSpike?: boolean;       // Tín hiệu nạp sàn đột biến (Nguy hiểm)
  whaleAbsorption?: boolean;          // Ví top/Quỹ đang chặn hấp thụ dòng vốn
}

export interface CryptoRiskEngineResult {
  safeSL: number;
  liquidationPrice: number;
  optimalLeverage: number;
  effectiveLeverage: number;
  recommendedPositionSize: number;
  recommendedQty: number;
  isLeverageTooHigh: boolean;
  dynamicActionAdvice: string;
  status: 'danger' | 'warning' | 'bullish' | 'neutral';
  isTradeDisabled: boolean;
  overrideType?: 'Liquidation Override';
  
  // Smart Entry Parameters
  recommended_action?: string;
  is_market_disabled?: boolean;
  order_plan?: string;
  
  // Multi-Layer Position Simulation 2.0
  optimalEntry1?: number;
  tp1?: number;
  tp2?: number;
  tp3?: number;
  totalEstimatedFees?: number;
  simulatedNetProfit?: number;
  actionAdvisorMessage?: string;

  dcaStatus?: 'danger' | 'success' | 'warning' | 'neutral';
  dynamicDcaAdvice?: string;

  // Added for compatibility with UserPositionPanel
  safeGap: number;
  actualSL: number;
  actualGap: number;
  qty: number;
  realLossCash: number;
  realLossCashActualSL: number;
  realProfitTP1: number;
  slippagePct: number;
}

export function calculateCryptoRiskEngine(params: CryptoRiskEngineParams): CryptoRiskEngineResult {
  const {
    price,
    score,
    signal,
    vwapPosition,
    noisy,
    volumeDivergence,
    structure,
    volumePressure,
    fvg,
    atr,
    direction,
    actualLeverage,
    capital,
    symbol,
    er = 0,
    mfi = 0,
    distance_to_fvg_bottom_pct = 0,
    cvd_divergence = false,
    liquidity_sweep = false,
    fvg_threshold_price = 0,
    fvg_50_price = 0,
    strategy_state = ''
  } = params;

  // LEGACY CORE SIZING
  const safeSL = computeCryptoSafeSL(price, atr, direction);
  const liquidationPrice = getLiquidation(price, actualLeverage, direction);
  const isLeverageTooHigh = direction === 'LONG'
    ? liquidationPrice > safeSL
    : liquidationPrice < safeSL;

  let optimalLeverage = computeCryptoSafeLeverage(price, safeSL, direction, atr);
  let effectiveLeverage = isLeverageTooHigh ? optimalLeverage : actualLeverage;
  
  let recommendedPositionSize = capital * effectiveLeverage;
  let rawQty = price > 0 ? recommendedPositionSize / price : 0;
  let recommendedQty = quantizePositionQty('CRYPTO', symbol, rawQty);

  // Position Simulation 2.0
  const optimalEntry1 = price;
  const riskDist = Math.abs(optimalEntry1 - safeSL);
  const tp1 = direction === 'LONG' ? optimalEntry1 + riskDist : optimalEntry1 - riskDist; // R:R 1:1
  const tp2 = direction === 'LONG' ? optimalEntry1 + riskDist * 2 : optimalEntry1 - riskDist * 2; // R:R 1:2
  const tp3 = direction === 'LONG' ? optimalEntry1 + riskDist * 3.5 : optimalEntry1 - riskDist * 3.5; // R:R 1:3.5
  
  // Tổng phí giả lập (0.05% Taker vào, 0.02% Maker ra, bỏ qua Funding fee tạm)
  const totalEstimatedFees = recommendedPositionSize * (0.0005 + 0.0002);
  const qtyTP1 = recommendedPositionSize * 0.5;
  const qtyTP2 = recommendedPositionSize * 0.3;
  const qtyTP3 = recommendedPositionSize * 0.2;
  const simulatedNetProfit = 
    ((qtyTP1 * 1) + (qtyTP2 * 2) + (qtyTP3 * 3.5)) * (riskDist / price) - totalEstimatedFees;

  // Giải nén và ép giá trị mặc định để triệt tiêu trạng thái undefined cho DCA Động
  const isStructureBreakdown = params.structureBreakdown ?? false;
  const isCvdAggressiveSelling = params.cvdAggressiveSelling ?? false;
  const isOnchainInflowSpike = params.onchainInflowSpike ?? false;
  const isFallbackMode = params.fallbackMode ?? false; // Mặc định là FALSE, chỉ TRUE khi được xác nhận chủ động
  const isOnchainOutflowStrong = params.onchainOutflowStrong ?? false;
  const isWhaleAbsorption = params.whaleAbsorption ?? false;
  const isVolumeGreaterThanMA26 = params.volumeGreaterThanMA26 ?? false;
  const isCvdSpeedBuyDominant = params.cvdSpeedBuyDominant ?? false;
  const isPriceClosesBelowBasis26 = params.priceClosesBelowBasis26 ?? false;
  const bookImbalance = params.orderBookImbalancePct ?? 0;

  let dcaStatus: 'danger' | 'success' | 'warning' | 'neutral' = 'neutral';
  let dynamicDcaAdvice = '';

  // Cấp độ ưu tiên tối thượng: Chặn đứng rủi ro sập cấu trúc kỹ thuật hoặc On-chain xả gấp (Áp dụng toàn hệ thống)
  if (isStructureBreakdown || isCvdAggressiveSelling || isOnchainInflowSpike) {
      dcaStatus = 'danger';
      dynamicDcaAdvice = '🚨 BÁO ĐỘNG SẬP CẤU TRÚC: CẮT LỖ CHỦ ĐỘNG NGAY! Áp lực xả hàng Market từ Cá mập và On-chain tăng mạnh, vị thế đã chuyển biến xấu. Tuyệt đối KHÔNG DCA gồng lỗ. Thoát vị thế lập tức để bảo vệ vốn.';
  } 
  // NHÁNH 1: HỆ THỐNG ON-CHAIN ĐANG TRỰC TUYẾN (NORMAL MODE)
  else if (!isFallbackMode) {
      if (isOnchainOutflowStrong && isWhaleAbsorption && !isVolumeGreaterThanMA26) {
          dcaStatus = 'success';
          dynamicDcaAdvice = '⚠️ CỐ VẤN: VỊ THẾ ĐẸP — KHUYẾN NGHỊ MUA THÊM (DCA). Dòng tiền ẩn và On-chain xác nhận Cá mập đang gom hàng, Vol bán cạn kiệt. Kích hoạt mua thêm để tối ưu lại Giá vốn trung bình (Average Entry) trên sàn.';
      } else {
          // VÁ LỖ HỔNG CHÍ TỬ: Xử lý trạng thái Trung lập khi On-chain Online
          dcaStatus = 'neutral';
          dynamicDcaAdvice = 'CỐ VẤN: Dữ liệu On-chain trực tuyến ổn định. Thị trường đang trong pha tích lũy kỹ thuật, chưa phát hiện hành vi gom hàng đột biến của Ví Top. Duy trì tỷ trọng vị thế hiện tại, KHÔNG kích hoạt DCA mua thêm.';
      }
  } 
  // NHÁNH 2: HỆ THỐNG KÍCH HOẠT CHẾ ĐỘ DỰ PHÒNG LUỒNG LỆNH (FALLBACK MODE - MẤT ON-CHAIN)
  else {
      if (bookImbalance >= 70 && isCvdSpeedBuyDominant && !isPriceClosesBelowBasis26) {
          dcaStatus = 'warning';
          dynamicDcaAdvice = '⚠️ CẢNH BÁO: HỆ THỐNG ĐANG CHẠY CHẾ ĐỘ DỰ PHÒNG LUỒNG LỆNH (MẤT ON-CHAIN). Sổ lệnh hiển thị tường mua chặn tốt (>70%), tốc độ khớp mua chủ động cao. Khuyến nghị MUA THÊM mức khối lượng nhỏ tối thiểu (<30% Volume dự kiến) để phòng thủ.';
      } else {
          dcaStatus = 'neutral';
          dynamicDcaAdvice = 'CẢNH BÁO: Thiếu dữ liệu On-chain xác thực dài hạn, luồng lệnh nội sàn suy yếu. KHÔNG MUA THÊM (DCA). Chuẩn bị kích hoạt lệnh Cắt lỗ chủ động nếu giá đóng nến dưới trục Basis 26 khung H1.';
      }
  }

  let dynamicActionAdvice = '⚙️ Chờ dữ liệu đầy đủ để khuyến nghị.';
  let actionAdvisorMessage = '';
  let status: CryptoRiskEngineResult['status'] = 'neutral';
  let isTradeDisabled = false;
  let overrideType: CryptoRiskEngineResult['overrideType'];
  
  let recommended_action = "KÍCH HOẠT LỆNH TIÊU CHUẨN";
  let is_market_disabled = false;
  let order_plan = direction === 'SHORT' ? 'Short_Execute' : 'Long_Execute';

  // SMART ENTRY PRE-FILTER
  let smartEntryTriggered = false;

  if (strategy_state === 'SIÊU BÙNG NỔ' && er > 80 && cvd_divergence) {
    recommended_action = "HỦY LỆNH - BỎ QUA KÈO TRAP";
    actionAdvisorMessage = "🚨 BẪY PUMP ẢO ĐÃ KÍCH HOẠT (CVD TẬP TRUNG XẢ)! Giá tăng căng cứng nhưng CVD dốc xuống. Hủy toàn bộ lệnh.";
    dynamicActionAdvice = actionAdvisorMessage;
    optimalLeverage = 0;
    effectiveLeverage = 0;
    recommendedQty = 0;
    isTradeDisabled = true;
    is_market_disabled = true;
    order_plan = 'Disabled';
    status = 'danger';
    smartEntryTriggered = true;
  } else if ((strategy_state === 'KÈO VÀNG LONG' || strategy_state === 'SIÊU BÙNG NỔ') && er > 85 && mfi > 80 && distance_to_fvg_bottom_pct > 5) {
    const safe_gap = ((price - safeSL) / price) * 100;
    const dynamic_leverage = Math.max(1, Math.floor((15 / safe_gap) * 0.5));
    
    recommended_action = "KHÓA LONG MARKET - ĐẶT LIMIT CHIẾT KHẤU";
    actionAdvisorMessage = `🚀 TRẠNG THÁI SIÊU BÙNG NỔ (EXHAUSTION MODE). Không dùng Market vì rủi ro trượt giá lớn. Khuyến nghị KÍCH HOẠT TWAP Limit: Đặt trước 40% tại ${fvg_threshold_price} và 60% Buy Stop đỉnh hộp.`;
    dynamicActionAdvice = actionAdvisorMessage;
    optimalLeverage = dynamic_leverage;
    effectiveLeverage = dynamic_leverage;
    recommendedPositionSize = capital * effectiveLeverage * 0.5; // reduce sizing
    rawQty = price > 0 ? recommendedPositionSize / price : 0;
    recommendedQty = quantizePositionQty('CRYPTO', symbol, rawQty);
    
    isTradeDisabled = false;
    is_market_disabled = true;
    order_plan = 'Pending_Pullback';
    status = 'warning';
    smartEntryTriggered = true;
  } else if (strategy_state === 'KÈO VÀNG SHORT' && er > 85 && mfi < 20 && (liquidity_sweep || cvd_divergence)) {
    const safe_gap = ((safeSL - price) / price) * 100;
    const dynamic_leverage = Math.max(1, Math.floor(15 / safe_gap));
    
    recommended_action = "KHÓA SHORT MARKET - ĐẶT SHORT LIMIT PHÍA TRÊN";
    actionAdvisorMessage = `💥 CỐ VẤN TRẠNG THÁI SHORT: Giá gãy trục, phát hiện bẫy giá (Price Trap) kèm phân kỳ âm CVD. Khớp lệnh Short trực tiếp tại râu nến bẫy giá, đặt Safe SL Short đỉnh Price Trap.`;
    dynamicActionAdvice = actionAdvisorMessage;
    optimalLeverage = dynamic_leverage;
    effectiveLeverage = dynamic_leverage;
    recommendedPositionSize = capital * effectiveLeverage * 0.4;
    rawQty = price > 0 ? recommendedPositionSize / price : 0;
    recommendedQty = quantizePositionQty('CRYPTO', symbol, rawQty);

    isTradeDisabled = false;
    is_market_disabled = true;
    order_plan = 'Pending_Pullback';
    status = 'warning';
    smartEntryTriggered = true;
  } else if (strategy_state === 'TRÁNH TUYỆT ĐỐI') {
    recommended_action = "KHÓA TOÀN BỘ HỆ THỐNG GIAO DỊCH";
    actionAdvisorMessage = "🚨 CỐ VẤN BEARISH RISK / TRÁNH TUYỆT ĐỐI: Mã nằm trong vùng rủi ro cực đoan. Khóa toàn bộ tính năng mở vị thế mới.";
    dynamicActionAdvice = actionAdvisorMessage;
    optimalLeverage = 0;
    effectiveLeverage = 0;
    recommendedQty = 0;
    isTradeDisabled = true;
    is_market_disabled = true;
    order_plan = 'Disabled';
    status = 'danger';
    smartEntryTriggered = true;
  }

  // FALLBACK TO LEGACY IF NO SMART ENTRY OVERRIDE
  if (!smartEntryTriggered) {
    if (noisy || structure === 'BOS_DOWN') {
      dynamicActionAdvice = '🚨 THỊ TRƯỜNG NHIỄU GIÁ / PHÁ CẤU TRÚC TĂNG -> BÁN THOÁT HÀNG NGAY.';
      status = 'danger';
      isTradeDisabled = true;
      is_market_disabled = true;
    } else if (isLeverageTooHigh) {
      dynamicActionAdvice = '🚨 Liquidation Override: Giảm đòn bẩy ngay để đẩy Giá Liq ra sau Safe SL ít nhất 1.5%.';
      status = 'danger';
      isTradeDisabled = true;
      overrideType = 'Liquidation Override';
    } else if (fvg || volumeDivergence) {
      dynamicActionAdvice = '⚠️ LỰC MUA SUY KIỆT - CHỐT LỜI TỪNG PHẦN HOẶC DỜI SL VỀ ENTRY.';
      status = 'warning';
    } else if (signal === 'ACCUMULATE' && volumePressure) {
      dynamicActionAdvice = '🟢 DÒNG TIỀN NÉN NỀN - CHIA VỐN GOM THẲNG (DCA CHỦ ĐỘNG).';
      status = 'warning';
    } else if (signal === 'GOLDEN' && vwapPosition === 'ABOVE') {
      dynamicActionAdvice = '🔥 KÈO VÀNG ĐỒNG THUẬN - MUA VÀO ĐỦ KHỐI LƯỢNG VỊ THẾ.';
      status = 'bullish';
    } else {
      if (signal === 'GOLDEN') {
        actionAdvisorMessage = '🟢 CỐ VẤN TRẠNG THÁI LONG (KÈO VÀNG LONG): Dòng tiền cá mập đang gom hàng ẩn danh. HÀNH ĐỘNG: Khớp ngay 50% khối lượng bằng lệnh Market tại Entry 1. Đặt sẵn lệnh Limit 50% khối lượng tại vùng FVG (Entry 2). Tính năng Break-even Guard và Auto-Cancel Trigger đã được kích hoạt.';
        dynamicActionAdvice = actionAdvisorMessage;
        status = 'warning';
      } else if (signal === 'ACCUMULATE') {
        actionAdvisorMessage = '🔄 CỐ VẤN CHỜ ĐIỀU CHỈNH: Giá đang trong sóng tăng mạnh. Tuyệt đối không mua đuổi. Đặt lệnh Buy Limit tại mốc chiết khấu toán học sát trục Basis 26 để ép Safe Gap hẹp lại.';
        dynamicActionAdvice = actionAdvisorMessage;
        status = 'neutral';
      } else {
        dynamicActionAdvice = '🔎 Theo dõi tình hình, ưu tiên quản lý rủi ro trước khi mở rộng vị thế.';
        actionAdvisorMessage = dynamicActionAdvice;
        status = 'neutral';
      }
    }
  }

  // Khống chế trần rủi ro lệnh Market
  const safe_gap = ((Math.abs(price - safeSL)) / price) * 100;
  if (safe_gap > 8.0) {
    is_market_disabled = true;
    recommended_action = "KHÓA LỆNH MARKET DO RỦI RO CAO";
    actionAdvisorMessage = `🚨 KHOẢNG CÁCH RỦI RO QUÁ RỘNG (Safe Gap: ${safe_gap.toFixed(1)}% > 8.0%). Hệ thống lập tức khóa lệnh Market. Chuyển sang chế độ Limit chiết khấu.`;
  }

  const actualGap = Math.abs(price - (safeSL));
  let realLossCash = recommendedPositionSize * (Math.abs(price - safeSL) / (price || 1));
  let realLossCashActualSL = recommendedPositionSize * (actualGap / (price || 1));

  if (isLeverageTooHigh) {
    realLossCash = capital;
    realLossCashActualSL = capital;
  }
  const realProfitTP1 = tp1 ? (recommendedPositionSize * (Math.abs(tp1 - price) / price)) : 0;

  return {
    safeSL,
    liquidationPrice,
    optimalLeverage,
    effectiveLeverage,
    recommendedPositionSize,
    recommendedQty,
    isLeverageTooHigh,
    dynamicActionAdvice,
    status,
    isTradeDisabled,
    overrideType,
    recommended_action,
    is_market_disabled,
    order_plan,
    optimalEntry1,
    tp1,
    tp2,
    tp3,
    totalEstimatedFees,
    simulatedNetProfit,
    actionAdvisorMessage,
    dcaStatus,
    dynamicDcaAdvice,
    safeGap: Math.abs(price - safeSL),
    actualSL: safeSL,
    actualGap,
    qty: recommendedQty,
    realLossCash,
    realLossCashActualSL,
    realProfitTP1,
    slippagePct: 0
  };
}

export interface VnStockRiskEngineParams {
  price: number;
  score: number;
  dividendStrike?: boolean;
  moneySurge?: boolean;
  shakeout?: boolean;
  rangeSqueeze?: boolean;
  structure?: string;
  capital: number;
  
  // Smart Entry Parameters
  er?: number;
  fvg_50_price?: number;
  distance_to_fvg_pct?: number;
}

export interface VnStockRiskEngineResult {
  recommendedQuantity: number;
  recommendedNotional: number;
  dynamicVnActionAdvice: string;
  status: 'danger' | 'warning' | 'bullish' | 'neutral';
  isTradeDisabled: boolean;
  lotSize: number;
  
  // Smart Entry Parameters
  recommended_action?: string;
  is_market_disabled?: boolean;
  recommended_order_type?: 'LIMIT' | 'MARKET' | 'NONE';
}

export function calculateVnStockRiskEngine(params: VnStockRiskEngineParams): VnStockRiskEngineResult {
  const {
    price,
    score,
    dividendStrike,
    moneySurge,
    shakeout,
    rangeSqueeze,
    structure,
    capital,
    er = 0,
    fvg_50_price = 0,
    distance_to_fvg_pct = 0
  } = params;

  // LEGACY CORE SIZING
  const lotSize = 100;
  const priceVND = price * 1000;
  const floorLots = priceVND > 0 ? Math.floor(capital / priceVND / lotSize) : 0;
  const recommendedQuantity = Math.max(0, floorLots * lotSize);
  const recommendedNotional = recommendedQuantity * priceVND;

  let dynamicVnActionAdvice = '🔎 Theo dõi tín hiệu, chưa đủ điều kiện mở rộng vị thế.';
  let status: VnStockRiskEngineResult['status'] = 'neutral';
  let isTradeDisabled = false;
  
  let recommended_action = "QUAN SÁT - CHỜ ĐỘNG LỰC";
  let is_market_disabled = false;
  let recommended_order_type: 'LIMIT' | 'MARKET' | 'NONE' = 'LIMIT';

  let smartEntryTriggered = false;

  // SMART ENTRY PRE-FILTER
  if (er > 80 && distance_to_fvg_pct > 3) {
    recommended_action = "MỞ LỆNH CHỜ GIỚI HẠN (LIMIT)";
    dynamicVnActionAdvice = `⚠️ CẢNH BÁO: GIÁ CHẠY XA! Đà tăng căng cứng (ER: ${er.toFixed(1)}%), nghiêm cấm mua đuổi ATO/ATC. KHÔNG DÙNG MARKET. Thiết lập lệnh BUY LIMIT tại vùng FVG 50% quanh giá ${fvg_50_price} hoặc sát trục Anchored VWAP Năm để có vị thế tối ưu.`;
    is_market_disabled = true;
    recommended_order_type = 'LIMIT';
    status = 'warning';
    smartEntryTriggered = true;
  } else if (er >= 50 && er <= 80 && distance_to_fvg_pct <= 1) {
    recommended_action = "GOM TÍCH LŨY CHỦ ĐỘNG";
    dynamicVnActionAdvice = "✅ VÙNG GOM LÝ TƯỞNG! Giá tích lũy ổn định, hiệu suất xu hướng mượt mà và đang bám sát cấu trúc cân bằng FVG. Khuyến nghị giải ngân VỐN TIỀN THẬT từng phần bằng lệnh Market hoặc Limit chủ động. Không dùng Margin.";
    is_market_disabled = false;
    recommended_order_type = 'MARKET';
    status = 'bullish';
    smartEntryTriggered = true;
  } else if (er > 0 && er < 30) {
    recommended_action = "QUAN SÁT - CHỜ ĐỘNG LỰC";
    dynamicVnActionAdvice = "⏳ CHỜ ĐỘNG LỰC! Chỉ số hiệu suất xu hướng quá thấp (ER < 30%), dòng tiền cạn kiệt và thị trường nhiễu cao. Nghiêm cấm giải ngân lớn. Chờ đợi tín hiệu bứt phá cấu trúc BOS/CHoCH rõ ràng trên khung D1/H4.";
    is_market_disabled = false;
    recommended_order_type = 'LIMIT';
    status = 'neutral';
    smartEntryTriggered = true;
  }

  // FALLBACK TO LEGACY IF NO SMART ENTRY OVERRIDE
  if (!smartEntryTriggered) {
    if (score >= 9) {
      recommended_action = "TẤN CÔNG TOÀN DIỆN";
      dynamicVnActionAdvice = "🔥 XU HƯỚNG MẠNH: Cho phép giải ngân tối đa vốn tiền thật kết hợp đòn bẩy Margin an toàn.";
      is_market_disabled = false;
      recommended_order_type = 'MARKET';
      status = 'bullish';
    } else if (score < 5 || structure === 'BOS_DOWN') {
      dynamicVnActionAdvice = '🚨 VI PHẠM QUY TẮC AN TOÀN - CẤU TRÚC GÃY GẬP -> TUYỆT ĐỐI KHÔNG BẮT ĐÁY, CƠ CẤU HẠ TỶ TRỌNG HOẶC THOÁT VỊ THẾ.';
      status = 'danger';
      isTradeDisabled = true;
      is_market_disabled = true;
      recommended_order_type = 'NONE';
    } else if (dividendStrike || moneySurge) {
      dynamicVnActionAdvice = '🔥 DÒNG TIỀN ĐẨY SÓNG MẠNH - KHỚP LỆNH MUA THẲNG TRONG PHIÊN / MUA THÊM TĂNG TỶ TRỌNG.';
      status = 'bullish';
      recommended_order_type = 'MARKET';
    } else if (shakeout || rangeSqueeze) {
      dynamicVnActionAdvice = '🟢 CÁ MẬP ĐÈ NỀN GOM HÀNG / RŨ BỎ CHÂN SÓNG - KHUYẾN NGHỊ: CHIA VỐN GOM TÍCH SẢN TỪNG PHẦN.';
      status = 'warning';
    }
  }

  return {
    recommendedQuantity,
    recommendedNotional,
    dynamicVnActionAdvice,
    status,
    isTradeDisabled,
    lotSize,
    recommended_action,
    is_market_disabled,
    recommended_order_type
  };
}

export function calculateDynamicTradeStats(params: DynamicTradeParams): DynamicTradeStats {
  const {
    actualEntry,
    actualCapital,
    actualLeverage,
    idealEntry,
    idealSL,
    idealTP1,
    idealTP2,
    atr,
    assetType,
    symbol,
    direction = 'LONG',
  } = params;

  // Use chart-unit prices directly. For money values convert by *1000 when needed.
  const marketPrice = params.marketPrice ?? actualEntry;
  const actual = actualEntry;
  const idealE = idealEntry;
  const idealS = idealSL;
  const idealT1 = idealTP1;
  const idealT2 = idealTP2;

  // LÁ CHẮN PHÒNG THỦ (DEFENSIVE SHIELD): Chuẩn hóa idealSL và actualSL để tuyệt đối không vi phạm logic vị thế
  let normalizedIdealSL = idealS;
  if (direction === 'LONG' && normalizedIdealSL >= actual && actual > 0) {
    normalizedIdealSL = actual - (atr && atr > 0 ? 1.5 * atr : actual * 0.02);
  } else if (direction === 'SHORT' && normalizedIdealSL <= actual && actual > 0) {
    normalizedIdealSL = actual + (atr && atr > 0 ? 1.5 * atr : actual * 0.02);
  }

  let normalizedActualSL = params.actualSL ?? normalizedIdealSL;
  if (direction === 'LONG' && normalizedActualSL >= actual && actual > 0) {
    normalizedActualSL = actual - (atr && atr > 0 ? 1.5 * atr : actual * 0.02);
  } else if (direction === 'SHORT' && normalizedActualSL <= actual && actual > 0) {
    normalizedActualSL = actual + (atr && atr > 0 ? 1.5 * atr : actual * 0.02);
  }

  const actualSL = normalizedActualSL;
  const safeSL = getSafeSL(normalizedIdealSL, atr, direction, assetType);

  // Compute optimalEntry according to new rules:
  // - If moneySurge or dividendStrike => use market price (market buy immediate)
  // - LONG: if fvg exists use fvgTop, else if vwapPosition === 'ABOVE' use marketPrice as VWAP proxy, else fallback to idealEntry
  // - SHORT: if fvg exists use fvgBottom, else if vwapPosition present use marketPrice as VWAP proxy, else fallback to idealEntry
  let optimalEntry = idealE;
  const isVNStock = assetType === 'VN_STOCK' || assetType === 'VN_DERIVATIVES';
  const { vwapPosition, fvg, fvgTop, fvgBottom, moneySurge, dividendStrike } = params;
  
  if (moneySurge || (isVNStock && dividendStrike)) {
    optimalEntry = marketPrice;
  } else if (direction === 'LONG') {
    if (fvg && typeof fvgTop === 'number' && isFinite(fvgTop) && fvgTop > 0) {
      optimalEntry = fvgTop;
    } else if (vwapPosition === 'ABOVE' && typeof marketPrice === 'number' && isFinite(marketPrice) && marketPrice > 0) {
      // no numeric VWAP available in asset model; use marketPrice as proxy for VWAP position
      optimalEntry = marketPrice;
    }
  } else {
    // SHORT
    if (fvg && typeof fvgBottom === 'number' && isFinite(fvgBottom) && fvgBottom > 0) {
      optimalEntry = fvgBottom;
    } else if (vwapPosition && typeof marketPrice === 'number' && isFinite(marketPrice) && marketPrice > 0) {
      optimalEntry = marketPrice;
    }
  }

  // Use optimalEntry as the canonical entry price for ideal volume, leverage and profit calcs
  // BUT for actual positions we MUST use actual entry for actual liquidation and qty calculations.
  const entryPriceUsed = optimalEntry;

  const safeGap = Math.abs(entryPriceUsed - safeSL);
  const actualGap = Math.abs(actual - actualSL);
  const optimalLeverage = (assetType === 'VN_STOCK' || assetType === 'VN_DERIVATIVES')
    ? getOptimalVNLeverage(entryPriceUsed, safeSL, symbol || '', direction)
    : getOptimalLeverage(entryPriceUsed, safeSL, direction);
  
  // Real calculations must use actual entry
  const liquidationPrice = getLiquidation(actual, actualLeverage, direction);
  const isLeverageTooHigh = direction === 'LONG' ? liquidationPrice > safeSL : liquidationPrice < safeSL;
  const totalPositionSize = actualCapital * actualLeverage; // capital in VND for VN
  const rawQty = assetType === 'VN_STOCK'
    ? (actual > 0 ? totalPositionSize / (actual * 1000) : 0)
    : (actual > 0 ? totalPositionSize / actual : 0);
  const qty = quantizePositionQty(assetType, symbol, rawQty);

  let realLossCash = totalPositionSize * (safeGap / (actual || 1));
  let realLossCashActualSL = totalPositionSize * (actualGap / (actual || 1));

  if (isLeverageTooHigh) {
    realLossCash = actualCapital;
    realLossCashActualSL = actualCapital;
  }
  const profitDiffTP1 = direction === 'LONG' ? idealT1 - entryPriceUsed : entryPriceUsed - idealT1;
  const profitDiffTP2 = direction === 'LONG' ? idealT2 - entryPriceUsed : entryPriceUsed - idealT2;
  const realProfitTP1 = entryPriceUsed > 0 ? totalPositionSize * (profitDiffTP1 / entryPriceUsed) : 0;
  const realProfitTP2 = entryPriceUsed > 0 ? totalPositionSize * (profitDiffTP2 / entryPriceUsed) : 0;
  const slippagePct = calculateSlippage(entryPriceUsed, idealE);

  return {
    safeSL,
    safeGap,
    actualSL,
    actualGap,
    optimalLeverage,
    liquidationPrice,
    isLeverageTooHigh,
    totalPositionSize,
    qty,
    realLossCash,
    realLossCashActualSL,
    realProfitTP1,
    realProfitTP2,
    slippagePct,
  };
}

export function calculateSlippage(actualEntry: number, idealEntry: number) {
  if (!idealEntry || !isFinite(idealEntry)) return 0;
  return ((actualEntry - idealEntry) / idealEntry) * 100;
}

// Utility: liquidation price helper
export function getLiquidation(entry: number, leverage: number, direction: 'LONG' | 'SHORT' = 'LONG') {
  if (!entry || !leverage || leverage <= 0) return 0;
  if (direction === 'LONG') return Math.max(0, entry * (1 - 1 / leverage));
  return entry * (1 + 1 / leverage);
}

