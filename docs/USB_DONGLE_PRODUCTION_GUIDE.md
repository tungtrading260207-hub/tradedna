# Hướng dẫn Sản xuất Hàng loạt USB Dongle TradeDNA

Tài liệu chuẩn hóa quy trình đóng gói, bảo mật và cấp khóa phần cứng cho phiên bản **TradeDNA USB Portable** dùng cho triển khai nội bộ hoặc thương mại hóa số lượng lớn.

---

## 1. Yêu cầu Phần cứng & Định dạng USB
- **Dung lượng USB tối thiểu:** `4 GB` (khuyến nghị `4 GB` hoặc `8 GB`, chuẩn USB 3.0 để tốc độ nạp và khởi động nhanh).
  - Dung lượng bản App V8 Bytecode: `~430 MB`.
  - Dung lượng dữ liệu SQLite + Cache (`TradeDNA-Data`): `~65 MB – 200 MB` (đã có cơ chế dọn nến/log theo chu kỳ, không bị phình vô hạn).
  - Dung lượng trống còn lại trên USB `4 GB`: `~3.3 GB` dùng chung cho tài liệu cá nhân.
- **Định dạng phân vùng bắt buộc:** **NTFS** (không dùng `exFAT`/`FAT32` vì cần cơ chế phân quyền NTFS ACL khóa chống xóa và hỗ trợ thuộc tính hệ thống).

---

## 2. Kiến trúc Bảo mật & Giao diện USB (4 Lớp)
1. **Giao diện 1 chạm siêu gọn ở thư mục gốc (`X:\`):**
   - Chỉ hiển thị **duy nhất 1 tệp `TradeDNA.exe`** (`~162 KB`, nhúng icon logo chuẩn [tradedna.ico](file:///C:/Users/thuy/Documents/GitHub/tradedna/public/tradedna.ico)).
   - Gắn thuộc tính **`Read-only` (`+R`)** kết hợp **NTFS `Deny Delete (DE)`** để chặn thao tác `Delete`, `Shift+Delete`, `Cut` từ người dùng thông thường.
   - Launcher tích hợp kiểm tra tiến trình đang chạy từ `.tradedna\TradeDNA\TradeDNA.exe` để chống mở trùng 2 phiên gây xung đột SQLite.
2. **Thư mục hệ thống ẩn hoàn toàn (`X:\.tradedna`):**
   - Gắn thuộc tính **`Hidden + System` (`attrib +h +s`)** và **`Deny Delete/WDAC/WO`**, giúp ẩn hoàn toàn khỏi File Explorer mặc định và tránh bị xóa nhầm khi dọn tài liệu.
   - Chứa `TradeDNA\` (App runtime + V8 Bytecode) và `TradeDNA-Data\` (SQLite WAL + `vault.bin`).
3. **Bảo vệ mã nguồn lõi (`bytenode` V8 Bytecode):**
   - Toàn bộ thuật toán backend (`main.core.jsc`, `worker.core.jsc`) được biên dịch sang mã nhị phân V8 Bytecode trực tiếp trong `utilityProcess` của Electron và kiểm chứng `INIT_OK` qua `scripts/build-usb-bytecode.mjs`.
4. **Khóa cứng theo phần cứng USB (`usb-lock.json`):**
   - Ký chữ ký `HMAC-SHA256` theo `PNPDeviceID` + `SerialNumber` vật lý của chính chiếc USB đó (`electron/security/usbLock.ts`). Nếu sao chép toàn bộ nội dung sang máy tính hoặc USB khác, ứng dụng sẽ từ chối khởi chạy.

---

## 3. Quy trình Sản xuất Hàng loạt (1 Lệnh Tự động)

Mỗi khi cắm một chiếc USB mới (ví dụ nhận ổ `F:`), mở PowerShell với quyền **Administrator** tại thư mục gốc dự án và chạy:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/provision-usb-dongle.ps1 -DriveLetter F -FormatNtfs
```

> **Lưu ý khi sản xuất nhiều chiếc liên tiếp:**
> - Chiếc đầu tiên chạy không cần cờ `-SkipBuild` để biên dịch V8 Bytecode mới nhất vào `release/win-unpacked`.
> - Từ chiếc thứ 2 trở đi (cùng phiên bản code), thêm cờ `-SkipBuild` để bỏ qua bước biên dịch lại, giúp nạp mỗi USB chỉ mất ~1–2 phút:
> ```powershell
> powershell -ExecutionPolicy Bypass -File scripts/provision-usb-dongle.ps1 -DriveLetter F -FormatNtfs -SkipBuild
> ```
> - Nếu là **USB cũ đã có dữ liệu `TradeDNA-Data` của khách hàng** cần nâng cấp phần mềm: **KHÔNG** truyền `-FormatNtfs` (dữ liệu trong `X:\.tradedna\TradeDNA-Data` được giữ nguyên 100%).

---

## 4. Lưu ý Kỹ thuật Đã Kiểm chứng (Tránh Lỗi Tái Diễn)
- **Không dùng phân vùng ẩn không Drive Letter + `DefineDosDevice`:** Thử nghiệm thực tế cho thấy Chromium/Electron bị thoát sớm với đường dẫn ổ đĩa ảo `DefineDosDevice`. Mô hình **1 phân vùng NTFS + thư mục ẩn `+h +s` khóa ACL** chạy ổn định 100% trên mọi máy Windows không cần quyền Admin khi sử dụng.
- **Không dùng `/inheritance:r` hoặc `Deny WDAC,WO` lên `X:\TradeDNA.exe`:** Sẽ làm trình chạy/SmartScreen chặn mở file từ PowerShell/Explorer; chỉ cần `attrib +R` + `icacls /deny "*S-1-1-0:(DE)"` là vừa chạy mượt vừa chặn được thao tác xóa/cut.
- **Bỏ qua `app.requestSingleInstanceLock()` phía Electron khi `usbState.isUsbMode === true`:** Vì `ProcessSingleton` của Chromium có thể trả `false` trong thư mục `+h +s`; thay thế bằng kiểm tra tiến trình ngay tại `TradeDNA_Launcher.cs`.
