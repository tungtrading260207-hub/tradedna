export interface CapitalRecommendation {
  tierId: "MICRO" | "SMALL" | "STANDARD" | "PRO";
  tierLabel: string;
  balanceUsdt: number;
  riskPct: number;
  maxOpenPositions: number;
  dailyMaxDrawdownPct: number;
  minQuoteVolume24hUsdt: number;
  estimatedRiskUsdPerOrder: number;
  estimatedTotalMarginPct: string;
  headline: string;
  whyBullets: string[];
}

/**
 * Ma trận Cố vấn Quản trị Vốn Thực chiến 4 tầng (cân bằng Lợi nhuận vs Chi phí sàn & An toàn):
 * - Vốn nhỏ ($100-$300): nâng Risk 4%-5% để giá trị lệnh >= $150-$250, vượt MIN_NOTIONAL sàn và không bị phí ăn mòn.
 * - Kill-Switch ngày luôn >= 2.4x Risk để không bị khóa oan sau 1-2 nhịp SL.
 */
export function recommendCapitalConfig(balanceUsdt: number): CapitalRecommendation {
  const bal = Number.isFinite(balanceUsdt) && balanceUsdt > 0 ? balanceUsdt : 10_000;

  if (bal < 300) {
    const riskPct = 4.5;
    return {
      tierId: "MICRO",
      tierLabel: "Tầng Siêu Nhỏ ($100 – $300)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 5,
      dailyMaxDrawdownPct: 12,
      minQuoteVolume24hUsdt: 15_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~30% – 35% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Nên đặt Risk 4.5% (~$${(bal * 0.045).toFixed(1)}/lệnh), tối đa 5 lệnh (1/ngành), Kill-Switch 12%.`,
      whyBullets: [
        "Tại sao Risk 4.5%: Nếu để 1–2% ($2–$4), quy mô lệnh quá nhỏ sẽ dễ bị sàn từ chối (MIN_NOTIONAL $100 ở BTC hoặc $5–$20 ở Altcoin) và bị phí giao dịch ăn mòn biên lãi.",
        "Tại sao tối đa 5 lệnh: Mỗi lệnh khóa ~6.5% ví ký quỹ -> 5 lệnh mới dùng ~32% ví, vẫn chừa ~68% tiền mặt dự phòng và rải được 5 ngành khác nhau.",
        "Tại sao Kill-Switch 12%: Đảm bảo >= 2.5x mức Risk để tài khoản chịu được 2–3 lệnh SL trong ngày trước khi tự ngắt bảo vệ.",
      ],
    };
  }

  if (bal < 1000) {
    const riskPct = 3;
    return {
      tierId: "SMALL",
      tierLabel: "Tầng Vốn Nhỏ ($300 – $1,000)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 7,
      dailyMaxDrawdownPct: 9,
      minQuoteVolume24hUsdt: 15_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~28% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Nên đặt Risk 3% (~$${(bal * 0.03).toFixed(1)}/lệnh), tối đa 7 lệnh (1/ngành), Kill-Switch 9%.`,
      whyBullets: [
        "Tại sao Risk 3%: Tạo quy mô lệnh đủ lớn (~$250–$450) để vượt chuẩn MIN_NOTIONAL toàn sàn và giữ chi phí khứ hồi dưới 2% tiền lãi.",
        "Tại sao tối đa 7 lệnh: Rải đều 7 ngành dẫn dắt để tăng xác suất bắt sóng lớn mà tổng ký quỹ chỉ ~28% ví, dư >70% tiền mặt.",
        "Tại sao Kill-Switch 9%: Cho phép chịu tối đa 3 lệnh SL liên tiếp trong ngày trước khi cầu dao tự ngắt.",
      ],
    };
  }

  if (bal <= 5000) {
    const riskPct = 2;
    return {
      tierId: "STANDARD",
      tierLabel: "Tầng Tiêu Chuẩn ($1,000 – $5,000)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 8,
      dailyMaxDrawdownPct: 6,
      minQuoteVolume24hUsdt: 15_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~22% – 28% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Nên đặt Risk 2% (~$${(bal * 0.02).toFixed(1)}/lệnh), tối đa 8 lệnh (1/ngành), Kill-Switch 6%.`,
      whyBullets: [
        "Tại sao Risk 2% & 8 lệnh: Đủ sức rải 8 ngành khác nhau trên Top 40 mã toàn sàn mà tổng ký quỹ chỉ chiếm ~25% ví.",
        "Tại sao Kill-Switch 6%: Tương đương 3 lệnh SL chuẩn trong ngày — cân bằng tối ưu giữa tăng trưởng và bảo vệ vốn gốc.",
      ],
    };
  }

  const riskPct = 1.5;
  return {
    tierId: "PRO",
    tierLabel: "Tầng Vốn Lớn (> $5,000)",
    balanceUsdt: bal,
    riskPct,
    maxOpenPositions: 10,
    dailyMaxDrawdownPct: 6,
    minQuoteVolume24hUsdt: 25_000_000,
    estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
    estimatedTotalMarginPct: "~20% – 26% ví",
    headline: `Vốn $${bal.toLocaleString("en-US")}: Nên đặt Risk 1.5% (~$${(bal * 0.015).toFixed(1)}/lệnh), tối đa 10 lệnh, Vol 24h >= $25M, Kill-Switch 6%.`,
    whyBullets: [
      "Tại sao Risk 1.5% & 10 lệnh: Với vốn lớn, hạ Risk xuống 1.5% nhưng rải tới 10 ngành giúp đường cong vốn cực êm, tránh sụt giảm mạnh khi thị trường giật ngang.",
      "Tại sao nâng Vol 24h tối thiểu lên $25M: Khi quy mô mỗi lệnh lên tới vài nghìn USD, lọc thanh khoản dày giúp triệt tiêu trượt giá lúc khớp Market.",
    ],
  };
}
