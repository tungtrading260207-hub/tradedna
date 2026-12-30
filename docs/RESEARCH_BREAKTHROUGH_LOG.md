# NHẬT KÝ CĂN CƠ NGHIÊN CỨU & KIỂM THỬ ĐỘT PHÁ (TRADEDNA)

> Tài liệu này lưu giữ các mốc kiểm thử đã được xác minh trên dữ liệu lớn (`30–43 mã × 80 ngày`, `0% nhìn trộm tương lai`, có trừ phí sàn và khóa trần vốn) để làm căn cơ phát triển cho các giai đoạn sau, không phải chạy lại từ đầu.

---

## BƯỚC 1: LÕI DỰ PHÓNG (CORE FORECAST ENGINE) — ĐÃ XÁC MINH
* **Script chuẩn:** `scripts/research-core-breakthrough-v4.ts`
* **Quy mô kiểm chứng:** `43 mã × ~80 ngày liên tục = 2.299 mẫu` (kiểm chứng chéo `40 ngày đầu T1 vs 40 ngày sau T2` và `22 mã A vs 21 mã B`).
* **Kết quả đột phá:**
  1. **Baseline cũ (`1H` đơn thuần):** Phủ 51.2% | Đúng hướng `+10n`: `55.2%` (`T1/T2 = 54.9%/55.5%`).
  2. **Chuẩn Phủ Rộng Mới (`HTF 1D Close vs EMA20` + `Consensus >= 72%` + `Prob >= 75%`):**
     * Độ phủ: **25.2%** (`580/2.299 mẫu`).
     * Độ chính xác hướng `+10n`: **`61.9%`** (`T1/T2 = 63.0% / 60.8%`, `MãA/MãB = 62.4% / 61.4%`).
  3. **Chuẩn Siêu Kèo (`(2)` + `TripleWave F13/B26/M144` + `Consensus >= 75%` + `Prob >= 78%`):**
     * Độ phủ: **4.8%** (`110/2.299 mẫu`).
     * Độ chính xác hướng `+20n`: **`69.1%`**.

---

## BƯỚC 2: QUẢN LÝ LỆNH (POSITION MANAGEMENT) — CÓ KHÓA TRẦN VỐN
* **Script chuẩn:** `scripts/research-step2-position-mgmt.ts`
* **Quy mô kiểm chứng:** `30 mã đủ sâu × ~80 ngày` (238 nhịp đánh giá, 0% lookahead, phí `0.08%`).
* **Bảng đối chiếu Đánh đều không lãi kép (`$200/lệnh`, vốn gốc `$10,000`):**

| Chiến lược | Lệnh | Thắng / Thua | Winrate | Lãi ròng | PF | MaxDD | Lãi T1 / T2 |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: |
| **Q1. SL gốc + TP3** | 365 | 148 / 217 | 40.5% | +355.37% | 1.79 | 17.54% | $18,602 / $16,935 |
| **Q2. EarlyCut `-0.45R` + Flat `0.35R` + TP3** | 499 | 246 / 253 | 49.3% | **+457.73%** | **1.89** | **11.15%** | **$24,537 / $21,235** |
| **Q3. EarlyCut `-0.45R` + Flat `0.35R` + TP2** | 524 | 261 / 263 | 49.8% | +306.74% | 1.57 | 18.78% | $15,504 / $15,170 |
| **Q5. EarlyCut `-0.45R` + BE `0.7R` + TP2** | 476 | 191 / 285 | 40.1% | +336.65% | 1.83 | 14.20% | $19,596 / $14,068 |
| **Q6. EarlyCut `-0.45R` + Chốt 50% TP1 + BE** | 431 | 239 / 192 | **55.5%** | +279.90% | 1.72 | **10.48%** | $14,525 / $13,375 |
| **Q8. Q2 + Tăng vốn 3% cho Siêu Kèo** | 499 | 246 / 253 | 49.3% | **+516.46%** | 1.88 | 13.03% | $27,378 / $24,267 |

* **Chốt chuẩn Bước 2 (ĐÃ DUYỆT):**
  * **Chính thức chọn `Q8` (`EarlyCut -0.45R` + `Flat 0.35R` + `TP3` + Tăng vốn `3%` cho Siêu Kèo):** Đạt lãi ròng `+516.46%` (`$200/lệnh`), `PF = 1.88`, `DD = 13.03%`, thắng đều `+$27,378` (40 ngày đầu) / `+$24,267` (40 ngày sau).
  * **Lưu dự phòng `Q2` (`2%` đồng đều mọi kèo):** Đạt lãi ròng `+457.73%`, `PF = 1.89`, `DD = 11.15%`, thắng đều `+$24,537 / +$21,235`.


---

## BƯỚC 3: KHÓA THỊ TRƯỜNG LINH HOẠT (`REGIME SHIELD`) — ĐÃ DUYỆT `K3`
* **Script chuẩn:** `scripts/research-step3-regime.ts`
* **Kết quả trên nền `Lõi Bước 1 + Quản lý Q8` (`$200/lệnh`, không lãi kép):**
  * **K0 (Không khóa):** 499 lệnh | Win 49.3% | Lãi `+516.46%` | PF `1.88` | DD `13.03%`.
  * **K1 / K2 (Khóa cứng khi BTC đi ngang):** 347–348 lệnh | Lãi tụt còn `+406% – +408%` | DD vọt lên `20.98%` (Bị khóa ~95 nhịp).
  * **K3 (ĐÃ DUYỆT — Khóa linh hoạt: Khi BTC đi ngang chỉ đánh Siêu Kèo hoặc Tách đàn `|RS| >= 2.5%`):**
    * **449 lệnh** (`0` nhịp bị khóa đóng băng toàn bộ).
    * **Winrate:** **`51.2%`** | **Lãi ròng:** **`+563.46%`** | **PF:** **`2.09`** | **DD:** **`13.18%`**.
