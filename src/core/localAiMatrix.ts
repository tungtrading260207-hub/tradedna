export interface AiMatrixInput {
  symbol: string;
  lastPrice: number;
  direction: "LONG" | "SHORT" | "NEUTRAL";
  triggerState?: "GOLDEN_TRIGGER" | "WAITING_PULLBACK" | "CHASE_BLOCKED" | "WATCHING";
  score?: number;
  entryDriftPct?: number;
  riskRewardRatio?: number;
  effectiveRR?: number;
  tf1d?: { bias: "LONG" | "SHORT" | "NEUTRAL"; probability: number; expectedReturnPct: number } | null;
  tf1h?: { bias: "LONG" | "SHORT" | "NEUTRAL"; probability: number; expectedReturnPct: number } | null;
  tf5m?: { bias: "LONG" | "SHORT" | "NEUTRAL"; probability: number; expectedReturnPct: number } | null;
  fundingRatePct?: number | null;
  openInterestUsd?: number | null;
  takerBuyPct1h?: number | null;
  rOi1h?: number | null;
  oiChange1hPct?: number | null;
  oiRegime?: "GOM_LONG" | "GOM_SHORT" | "SHORT_COVER" | "LONG_LIQ" | "FLAT" | null;
  oiReady?: boolean;
  rsVsBtc24h?: number;
  activeOrder?: {
    side: "LONG" | "SHORT";
    status: "PENDING" | "ACTIVE";
    entryPrice: number;
    slPrice: number;
    tpPrice: number;
    pnl: number;
  } | null;
}

export interface LocalAiVerdict {
  code: string;
  tone: "BULLISH" | "BEARISH" | "CAUTION" | "DANGER" | "NEUTRAL";
  headline: string;
  detail: string;
  actionPlan: string;
  tags: string[];
}

/**
 * Bộ suy luận AI Local + Ma trận Tình huống Toàn diện (tham khảo cấu trúc Lyly - mrtungdna).
 * Chạy 0ms cục bộ trên PC, bao trùm mọi diễn biến đa khung 1D -> 1H -> 5M, dòng tiền & vị thế đang giữ.
 */
export function evaluateLocalAiMatrix(input: AiMatrixInput): LocalAiVerdict {
  const b1d = input.tf1d?.bias ?? "NEUTRAL";
  const b1h = input.tf1h?.bias ?? "NEUTRAL";
  const b5m = input.tf5m?.bias ?? null;
  const p1d = input.tf1d?.probability ?? 0;
  const p1h = input.tf1h?.probability ?? 0;
  const p5m = input.tf5m?.probability ?? 0;

  const tags: string[] = [];
  if (input.rsVsBtc24h !== undefined && input.rsVsBtc24h !== null) {
    tags.push(`RS ${input.rsVsBtc24h >= 0 ? "+" : ""}${input.rsVsBtc24h.toFixed(1)}% vs BTC`);
  }
  if (input.takerBuyPct1h !== null && input.takerBuyPct1h !== undefined) {
    if (input.takerBuyPct1h >= 53) tags.push(`Mua CĐ ${input.takerBuyPct1h.toFixed(0)}%`);
    else if (input.takerBuyPct1h <= 47) tags.push(`Bán CĐ ${(100 - input.takerBuyPct1h).toFixed(0)}%`);
    else tags.push(`CĐ cân bằng ${input.takerBuyPct1h.toFixed(0)}%`);
  }
  if (input.fundingRatePct !== null && input.fundingRatePct !== undefined) {
    if (input.fundingRatePct >= 0.03) tags.push(`Funding nóng +${input.fundingRatePct.toFixed(3)}%`);
    else if (input.fundingRatePct <= -0.03) tags.push(`Funding âm ${input.fundingRatePct.toFixed(3)}%`);
    else tags.push(`Funding ${input.fundingRatePct >= 0 ? "+" : ""}${input.fundingRatePct.toFixed(3)}%`);
  }
  if (input.openInterestUsd !== null && input.openInterestUsd !== undefined && input.openInterestUsd > 0) {
    const oi = input.openInterestUsd;
    const oiFmt =
      oi >= 1_000_000_000
        ? `$${(oi / 1_000_000_000).toFixed(2)}B`
        : oi >= 1_000_000
        ? `$${(oi / 1_000_000).toFixed(1)}M`
        : oi >= 1_000
        ? `$${(oi / 1_000).toFixed(0)}K`
        : `$${oi.toFixed(0)}`;
    tags.push(`OI ${oiFmt}`);
  }
  if (input.oiReady && input.oiRegime && input.oiRegime !== "FLAT") {
    const regimeLabel =
      input.oiRegime === "GOM_LONG"
        ? "Gom Long"
        : input.oiRegime === "GOM_SHORT"
        ? "Gom Short"
        : input.oiRegime === "SHORT_COVER"
        ? "Đóng Short"
        : "Xả Long";
    const chgStr =
      input.oiChange1hPct !== null && input.oiChange1hPct !== undefined
        ? ` ${input.oiChange1hPct >= 0 ? "+" : ""}${input.oiChange1hPct.toFixed(1)}%`
        : "";
    const rStr =
      input.rOi1h !== null && input.rOi1h !== undefined ? ` (R-OI ${input.rOi1h.toFixed(1)}x)` : "";
    tags.push(`${regimeLabel}${chgStr}${rStr}`);
  }

  // NHÁNH 1: ĐANG GIỮ VỊ THẾ THỰC TẾ (ACTIVE / PENDING)
  if (input.activeOrder) {
    const o = input.activeOrder;
    const isOrderLong = o.side === "LONG";

    // Kịch bản B3: Đảo chiều cả 1H + 5M ngược vị thế đang giữ
    if (b1h !== "NEUTRAL" && b1h !== o.side && b5m !== null && b5m !== "NEUTRAL" && b5m !== o.side) {
      return {
        code: "POS_FLIP_WARNING",
        tone: "DANGER",
        headline: `CẢNH BÁO ĐẢO CHIỀU: Cả 1H (${b1h} ${p1h}%) và 5M (${b5m} ${p5m}%) đang quay ngược vị thế ${o.side}!`,
        detail: `Cấu trúc dự phóng đã xoay chiều chống lại lệnh ${o.side} ${input.symbol}. Nếu duy trì 3 chu kỳ liên tiếp, hệ thống sẽ tự kích hoạt thoát lệnh chủ động.`,
        actionPlan: o.pnl > 0 ? "Chủ động chốt lời bảo toàn lãi hoặc kéo SL sát giá thị trường." : "Siết chặt SL hoặc đóng lệnh sớm tránh quét lỗ sâu.",
        tags,
      };
    }

    // Kịch bản B2: 1D + 1H vẫn thuận lệnh, nhưng 5M rung lắc ngược pha tạm thời
    if ((b1h === o.side || b1d === o.side) && b5m !== null && b5m !== "NEUTRAL" && b5m !== o.side) {
      return {
        code: "POS_5M_PULLBACK",
        tone: "CAUTION",
        headline: `RUNG LẮC NGẮN HẠN 5M: Khung lớn 1D/1H vẫn giữ ${o.side}, chỉ có 5M hồi kỹ thuật (${b5m} ${p5m}%).`,
        detail: `Đây thường là nhịp rũ/hồi bình thường trên khung nhỏ trước khi tiếp diễn sóng chính ${o.side}.`,
        actionPlan: `Giữ vững kỷ luật theo SL (${o.slPrice}) đã đặt, không cắt non vì nhiễu 5M.`,
        tags,
      };
    }

    // Kịch bản A1 (Active): Cả 3 khung đều ủng hộ lệnh đang giữ
    if (b1d === o.side && b1h === o.side && b5m === o.side) {
      return {
        code: "POS_TRIPLE_SUPPORT",
        tone: isOrderLong ? "BULLISH" : "BEARISH",
        headline: `ĐỒNG PHA TUYỆT ĐỐI: Cả 3 khung 1D (${p1d}%) • 1H (${p1h}%) • 5M (${p5m}%) đang đẩy đúng hướng ${o.side}!`,
        detail: `Vị thế ${o.side} ${input.symbol} đang nằm trên trục sóng thuận lợi nhất, lực đẩy đa khung hội tụ mạnh.`,
        actionPlan: o.pnl > 0 ? "Giữ SL cấu trúc 1H, gồng lãi hướng TP3 và chốt khi dự phóng đảo chiều hoặc đi ngang >= 0.35R." : "Giữ SL cấu trúc 1H theo kế hoạch ban đầu.",
        tags,
      };
    }

    return {
      code: "POS_MONITORING",
      tone: "NEUTRAL",
      headline: `ĐANG THEO DÕI VỊ THẾ ${o.side}: Cấu trúc 1D (${b1d}) • 1H (${b1h}) • 5M (${b5m ?? "—"}).`,
      detail: `Chưa ghi nhận tín hiệu đảo chiều nguy hiểm. PnL hiện tại: ${o.pnl >= 0 ? "+" : ""}$${o.pnl.toFixed(2)}.`,
      actionPlan: `Giữ SL cứng tại ${o.slPrice} và TP tại ${o.tpPrice}.`,
      tags,
    };
  }

  // NHÁNH 2: ĐÁNH GIÁ KÈO MỚI TRÊN BẢNG DỰ PHÓNG
  const dir = input.direction;

  // Kịch bản C3: Giá đã chạy quá điểm Entry (Chase Blocked)
  if (input.triggerState === "CHASE_BLOCKED") {
    return {
      code: "CHASE_BLOCKED",
      tone: "DANGER",
      headline: `CẤM FOMO ĐUỔI GIÁ: Điểm vào ${input.symbol} đã trôi ${input.entryDriftPct ?? 0}%, R:R thực tế chỉ còn 1:${input.effectiveRR ?? 0}.`,
      detail: `Giá thị trường đã chạy quá xa vùng thân nến dự phóng 1H. Mua đuổi lúc này có rủi ro dính nhịp hồi điều chỉnh rất cao.`,
      actionPlan: "Bỏ qua kèo này hoặc kiên nhẫn chờ thiết lập chu kỳ sóng mới.",
      tags,
    };
  }

  // Kịch bản B1: Xung đột ngược xu hướng khung lớn 1D
  if (dir !== "NEUTRAL" && b1d !== "NEUTRAL" && b1d !== dir) {
    return {
      code: "COUNTER_1D_BLOCKED",
      tone: "CAUTION",
      headline: `NGƯỢC SÓNG LỚN 1D: Khung 1D đang dự phóng ${b1d} (${p1d}%), trong khi 1H báo ${dir} (${p1h}%).`,
      detail: `Nhịp ${dir} trên 1H khả năng cao chỉ là sóng hồi kỹ thuật ngược xu hướng chính. Hệ thống đã tự động khóa quyền vào lệnh.`,
      actionPlan: `Đứng ngoài quan sát; chỉ ưu tiên tìm điểm đánh thuận chiều ${b1d} của khung 1D.`,
      tags,
    };
  }

  // Kịch bản C1: Bẫy Funding quá nóng
  if (
    dir !== "NEUTRAL" &&
    input.fundingRatePct !== null &&
    input.fundingRatePct !== undefined &&
    ((dir === "LONG" && input.fundingRatePct >= 0.04) || (dir === "SHORT" && input.fundingRatePct <= -0.04))
  ) {
    return {
      code: "FUNDING_TRAP_RISK",
      tone: "CAUTION",
      headline: `CẢNH BÁO BẪY FUNDING: Đám đông đang quá nghiêng về ${dir} (Funding ${input.fundingRatePct.toFixed(4)}%).`,
      detail: `Dù cấu trúc dự phóng hướng ${dir}, tỷ lệ Funding cực đoan thường kéo theo các pha quét râu thanh lý trước khi đi tiếp.`,
      actionPlan: "Chờ quét thanh khoản xong hoặc giảm một nửa khối lượng vào lệnh.",
      tags,
    };
  }

  // Kịch bản C2: Phân kỳ dòng tiền Taker (dự phóng tăng nhưng phe bán xả mạnh, hoặc ngược lại)
  if (
    dir !== "NEUTRAL" &&
    input.takerBuyPct1h !== null &&
    input.takerBuyPct1h !== undefined &&
    ((dir === "LONG" && input.takerBuyPct1h <= 45) || (dir === "SHORT" && input.takerBuyPct1h >= 55))
  ) {
    return {
      code: "TAKER_DIVERGENCE",
      tone: "CAUTION",
      headline: `PHÂN KỲ DÒNG TIỀN 1H: Dự phóng ${dir} nhưng lực khớp chủ động đang đi ngược (${input.takerBuyPct1h.toFixed(1)}% mua).`,
      detail: `Sổ lệnh thực tế chưa xác nhận dòng tiền chủ động ủng hộ kịch bản ${dir}.`,
      actionPlan: "Chờ lực Mua/Bán chủ động đảo chiều đồng thuận trên 5M rồi mới bóp cò.",
      tags,
    };
  }

  // Kịch bản A1: Thời điểm Vàng (Golden Trigger)
  if (input.triggerState === "GOLDEN_TRIGGER" && dir !== "NEUTRAL") {
    return {
      code: "GOLDEN_TRIGGER_READY",
      tone: dir === "LONG" ? "BULLISH" : "BEARISH",
      headline: `THỜI ĐIỂM VÀNG (${dir}): Hợp lưu 1D (${b1d} ${p1d}%) • 1H (${p1h}%) • 5M (${p5m}%) ngay vùng Entry!`,
      detail: `Giá đang nằm sát điểm tối ưu (lệch ${input.entryDriftPct ?? 0}%), R:R đạt 1:${input.riskRewardRatio ?? 1.5} với điểm đánh giá ${input.score ?? 0}/100.`,
      actionPlan: `Có thể bấm "Vào Ngay" (Market) hoặc để chế độ Auto tự khớp kèm SL/TP cứng.`,
      tags,
    };
  }

  // Kịch bản A2: Chờ hồi về Entry hoặc chờ 5M đồng pha
  if (input.triggerState === "WAITING_PULLBACK" && dir !== "NEUTRAL") {
    return {
      code: "WAITING_PULLBACK_SETUP",
      tone: "CAUTION",
      headline: `KÈO ĐẠT CHUẨN — CHỜ ĐIỂM TỐI ƯU: 1D/1H thuận ${dir}, nhưng ${
        b5m && b5m !== dir ? `5M đang ${b5m}` : `giá lệch Entry ${input.entryDriftPct ?? 0}%`
      }.`,
      detail: `Xu hướng lớn và cấu trúc 1H đã xác nhận, chỉ cần kiên nhẫn đợi nhịp hồi về vùng thân nến dự phóng hoặc 5M xoay đồng pha.`,
      actionPlan: `Bấm "Đặt Limit" đón tại Entry tối ưu thay vì khớp Market.`,
      tags,
    };
  }

  // Kịch bản D1: Trung tính / Tích lũy
  return {
    code: "NEUTRAL_ACCUMULATION",
    tone: "NEUTRAL",
    headline: `TÍCH LŨY / CHƯA ĐỦ HỢP LƯU: 1D (${b1d} ${p1d}%) • 1H (${b1h} ${p1h}%) • 5M (${b5m ? `${b5m} ${p5m}%` : "—"}).`,
    detail: `Biên độ dự phóng chưa đủ lớn hoặc xác suất chưa vượt ngưỡng an toàn để mở vị thế Futures có lợi thế.`,
    actionPlan: "Tiếp tục để Engine theo dõi tự động theo từng phút quanh vùng Basis 26.",
    tags,
  };
}
