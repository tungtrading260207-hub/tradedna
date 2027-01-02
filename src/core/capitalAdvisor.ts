export interface CapitalRecommendation {
  tierId: "MICRO" | "SMALL" | "STANDARD" | "PRO";
  tierLabel: string;
  balanceUsdt: number;
  riskPct: number;
  maxOpenPositions: number;
  scalpRiskPct: number;
  scalpMaxOpenPositions: number;
  maxOrdersPerSector: number;
  dailyMaxDrawdownPct: number;
  minQuoteVolume24hUsdt: number;
  estimatedRiskUsdPerOrder: number;
  estimatedTotalMarginPct: string;
  headline: string;
  whyBullets: string[];
}

/**
 * Ma trận Cố vấn Quản trị Vốn Thực chiến 4 tầng (đồng bộ chuẩn Dual-Engine: Trend + Scalp 1H·5M):
 * - Cố định kỷ luật 1 lệnh/ngành trên mỗi nhánh (người dùng có thể tự nới tối đa 3 lệnh/ngành khi muốn).
 * - Kill-Switch ngày >= 3x Risk để chịu được chuỗi SL ngắn hạn trước khi tự ngắt bảo vệ.
 */
export function recommendCapitalConfig(balanceUsdt: number): CapitalRecommendation {
  const bal = Number.isFinite(balanceUsdt) && balanceUsdt > 0 ? balanceUsdt : 10_000;

  if (bal < 300) {
    const riskPct = 3;
    const scalpRiskPct = 2;
    return {
      tierId: "MICRO",
      tierLabel: "Tầng Siêu Nhỏ ($100 – $300)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 2,
      scalpRiskPct,
      scalpMaxOpenPositions: 3,
      maxOrdersPerSector: 1,
      dailyMaxDrawdownPct: 9,
      minQuoteVolume24hUsdt: 3_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~20% – 28% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Trend Risk 3% (~$${(bal * 0.03).toFixed(1)}/lệnh, tối đa 2) + Scalp 1H·5M Risk 2% (tối đa 3), 1/ngành, Vol >= $3M, Kill-Switch 9%.`,
      whyBullets: [
        "Tại sao Trend 2 lệnh & Scalp 3 lệnh (1/ngành): Giữ tổng tối đa 5 vị thế cho ví nhỏ để tránh nghẽn ký quỹ và vượt chuẩn MIN_NOTIONAL sàn thật.",
        "Tại sao Vol 24h >= $3M: Phễu V13 đã chứng minh nhóm $3M–$15M mang lại biên độ sóng khỏe nhất mà vẫn đủ thanh khoản khớp lệnh.",
        "Tại sao Kill-Switch 9%: Tương đương 3 lệnh SL chuẩn trong ngày — bảo vệ tài khoản nhỏ trước các phiên biến động bất thường.",
      ],
    };
  }

  if (bal < 1000) {
    const riskPct = 2.5;
    const scalpRiskPct = 2;
    return {
      tierId: "SMALL",
      tierLabel: "Tầng Vốn Nhỏ ($300 – $1,000)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 4,
      scalpRiskPct,
      scalpMaxOpenPositions: 4,
      maxOrdersPerSector: 1,
      dailyMaxDrawdownPct: 8,
      minQuoteVolume24hUsdt: 3_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~20% – 28% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Trend Risk 2.5% (~$${(bal * 0.025).toFixed(1)}/lệnh, tối đa 4) + Scalp 1H·5M Risk 2% (tối đa 4), 1/ngành, Vol >= $3M, Kill-Switch 8%.`,
      whyBullets: [
        "Tại sao Trend 4 lệnh (2.5%) & Scalp 4 lệnh (2%): Cân bằng hiệu suất Dual-Engine trên vốn vừa, không dồn quá 1 vị thế cùng ngành.",
        "Tại sao Vol 24h >= $3M: Tận dụng trọn vẹn Phễu V13 (120 mã), không bỏ sót các đồng Mid-cap bùng nổ sớm.",
        "Tại sao Kill-Switch 8%: Tự ngắt sau ~3 lệnh thua liên tiếp trong ngày để bảo vệ vốn gốc.",
      ],
    };
  }

  if (bal <= 5000) {
    const riskPct = 2.5;
    const scalpRiskPct = 2;
    return {
      tierId: "STANDARD",
      tierLabel: "Tầng Tiêu Chuẩn ($1,000 – $5,000)",
      balanceUsdt: bal,
      riskPct,
      maxOpenPositions: 4,
      scalpRiskPct,
      scalpMaxOpenPositions: 6,
      maxOrdersPerSector: 1,
      dailyMaxDrawdownPct: 8,
      minQuoteVolume24hUsdt: 3_000_000,
      estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
      estimatedTotalMarginPct: "~22% – 30% ví",
      headline: `Vốn $${bal.toLocaleString("en-US")}: Trend Risk 2.5% (~$${(bal * 0.025).toFixed(1)}/lệnh, tối đa 4) + Scalp 1H·5M Risk 2% (tối đa 6), 1/ngành, Vol >= $3M, Kill-Switch 8%.`,
      whyBullets: [
        "Tại sao Trend 4 (2.5%) + Scalp 6 (2%): Đây là cấu hình chuẩn mặc định của hệ thống — tối đa 10 slot độc lập nhưng tách biệt rủi ro 2 nhánh.",
        "Tại sao Vol 24h >= $3M & Kill-Switch 8%: Phễu V13 lọc sạch đi ngang từ cửa vào, kết hợp cắt lỗ sớm -0.30R và OI Regime giúp đường cong vốn tăng ổn định.",
      ],
    };
  }

  const riskPct = 2.5;
  const scalpRiskPct = 2;
  return {
    tierId: "PRO",
    tierLabel: "Tầng Vốn Lớn (> $5,000)",
    balanceUsdt: bal,
    riskPct,
    maxOpenPositions: 4,
    scalpRiskPct,
    scalpMaxOpenPositions: 6,
    maxOrdersPerSector: 1,
    dailyMaxDrawdownPct: 8,
    minQuoteVolume24hUsdt: 3_000_000,
    estimatedRiskUsdPerOrder: Math.round(bal * (riskPct / 100) * 100) / 100,
    estimatedTotalMarginPct: "~22% – 30% ví",
    headline: `Vốn $${bal.toLocaleString("en-US")}: Trend Risk 2.5% (~$${(bal * 0.025).toFixed(1)}/lệnh, tối đa 4) + Scalp 1H·5M Risk 2% (tối đa 6), 1/ngành, Vol 24h >= $3M, Kill-Switch 8%.`,
    whyBullets: [
      "Tại sao giữ chuẩn Trend 4 lệnh (2.5%) + Scalp 6 lệnh (2%) (1/ngành): Đây là cấu hình Dual-Engine tối ưu nhất đã qua kiểm chứng toàn sàn — không mở rộng lên 12 slot để tránh phình rủi ro treo và giữ nguyên kỷ luật 1 lệnh/ngành.",
      "Tại sao giữ Vol 24h >= $3M & Kill-Switch 8%: Sàn Vol $3M của Phễu V13 đã được kiểm chứng không bỏ sót các mã Mid-cap bùng nổ sớm, kết hợp OI Regime & Meta-Labeler tự điều chỉnh size theo xác suất thắng.",
    ],
  };
}
