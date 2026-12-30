import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const USB_LOCK_MASTER_SECRET = "TRADEDNA_HW_KEY_V1_9F8A7C6B5E4D3210";

export interface UsbLockManifest {
  version: number;
  label: string;
  pnpHardwareId: string;
  serialNumber: string;
  signature: string;
  issuedAt: number;
}

export type UsbVerificationResult =
  | { isUsbMode: false }
  | { isUsbMode: true; valid: false; reason: string }
  | {
      isUsbMode: true;
      valid: true;
      usbRoot: string;
      usbDataDir: string;
      usbHardwareKey: string;
    };

export function signUsbHardwareIdentity(pnpHardwareId: string, serialNumber: string): string {
  const payload = `${pnpHardwareId.trim().toUpperCase()}|${serialNumber.trim().toUpperCase()}`;
  return crypto.createHmac("sha256", USB_LOCK_MASTER_SECRET).update(payload).digest("hex");
}

function queryUsbDriveInfo(driveLetter: string): {
  interfaceType: string;
  pnpDeviceId: string;
  serialNumber: string;
} | null {
  try {
    const cleanDrive = driveLetter.replace(":", "").toUpperCase();
    const psScript = [
      `$p = Get-CimInstance -Query "ASSOCIATORS OF {Win32_LogicalDisk.DeviceID='${cleanDrive}:'} WHERE AssocClass=Win32_LogicalDiskToPartition" | Select-Object -First 1;`,
      `if (-not $p) { exit 0 };`,
      `$d = Get-CimInstance -Query "ASSOCIATORS OF {Win32_DiskPartition.DeviceID='$($p.DeviceID)'} WHERE AssocClass=Win32_DiskDriveToDiskPartition" | Select-Object -First 1;`,
      `if ($d) { [PSCustomObject]@{ InterfaceType=$d.InterfaceType; PNPDeviceID=$d.PNPDeviceID; SerialNumber=$d.SerialNumber } | ConvertTo-Json -Compress }`,
    ].join(" ");

    const raw = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
      encoding: "utf8",
      timeout: 5000,
      windowsHide: true,
    }).trim();

    if (!raw) return null;
    const parsed = JSON.parse(raw) as {
      InterfaceType?: string;
      PNPDeviceID?: string;
      SerialNumber?: string;
    };
    return {
      interfaceType: String(parsed.InterfaceType ?? "").toUpperCase(),
      pnpDeviceId: String(parsed.PNPDeviceID ?? "").toUpperCase(),
      serialNumber: String(parsed.SerialNumber ?? "").toUpperCase(),
    };
  } catch {
    return null;
  }
}

export function extractPnpHardwareId(pnpDeviceId: string): string {
  const parts = pnpDeviceId.split("\\");
  const last = parts[parts.length - 1] ?? "";
  return last.split("&")[0] ?? last;
}

/**
 * Kiểm tra xem app có đang chạy trong chế độ USB Khóa cứng hay không.
 * - Nếu KHÔNG có file `usb-lock.json` cạnh `process.execPath` -> trả về `{ isUsbMode: false }` (giữ nguyên 100% hệ thống gốc).
 * - Nếu CÓ `usb-lock.json` -> bắt buộc xác thực đúng ổ USB vật lý & chữ ký HMAC-SHA256, nếu copy ra ngoài sẽ từ chối chạy.
 */
export function detectAndVerifyUsbMode(): UsbVerificationResult {
  const execDir = path.dirname(process.execPath);
  const lockPath = path.join(execDir, "usb-lock.json");

  if (!fs.existsSync(lockPath)) {
    return { isUsbMode: false };
  }

  let manifest: UsbLockManifest;
  try {
    const rawLock = fs.readFileSync(lockPath, "utf8").replace(/^\uFEFF/, "");
    manifest = JSON.parse(rawLock) as UsbLockManifest;
    if (!manifest.pnpHardwareId || !manifest.signature) {
      return { isUsbMode: true, valid: false, reason: "Tệp khóa cứng usb-lock.json bị hỏng hoặc thiếu chữ ký." };
    }
  } catch {
    return { isUsbMode: true, valid: false, reason: "Không thể đọc tệp khóa cứng usb-lock.json." };
  }

  const rootMatch = path.parse(execDir).root; // VD: "F:\"
  const driveLetter = rootMatch.replace(/[\\/:]/g, "").toUpperCase();
  if (!driveLetter || driveLetter === "C") {
    return {
      isUsbMode: true,
      valid: false,
      reason: "Bản khóa cứng USB không được phép chạy từ ổ đĩa hệ thống hoặc bản sao trên máy tính.",
    };
  }

  let verifyDrive = driveLetter;
  const hostDrive = (process.env.TRADEDNA_HOST_DRIVE ?? "").replace(/[\\/:]/g, "").toUpperCase();
  if (hostDrive && hostDrive !== "C" && hostDrive !== driveLetter) {
    // Chỉ cho phép xác thực qua hostDrive khi tiến trình đang chạy từ phân vùng ẩn mang nhãn TRADEDNA_SYS
    try {
      const labelOut = execFileSync(
        "powershell.exe",
        ["-NoProfile", "-Command", `[System.IO.DriveInfo]::new('${driveLetter}').VolumeLabel`],
        { encoding: "utf8", windowsHide: true, timeout: 5000 }
      ).trim();
      if (labelOut === "TRADEDNA_SYS") {
        verifyDrive = hostDrive;
      }
    } catch {
      // Giữ nguyên verifyDrive = driveLetter
    }
  }

  const hw = queryUsbDriveInfo(verifyDrive);
  if (!hw || hw.interfaceType !== "USB") {
    return {
      isUsbMode: true,
      valid: false,
      reason: "Thiết bị đang chạy không phải là USB Khóa cứng hợp lệ. Chặn khởi chạy để bảo vệ bản quyền.",
    };
  }

  const actualPnpId = extractPnpHardwareId(hw.pnpDeviceId);
  const expectedSig = signUsbHardwareIdentity(actualPnpId, hw.serialNumber);

  try {
    const a = Buffer.from(manifest.signature, "hex");
    const b = Buffer.from(expectedSig, "hex");
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return {
        isUsbMode: true,
        valid: false,
        reason: "Chữ ký phần cứng USB không khớp! Dữ liệu chỉ được phép chạy trên đúng chiếc USB gốc đã cấp khóa.",
      };
    }
  } catch {
    return { isUsbMode: true, valid: false, reason: "Xác thực chữ ký USB thất bại." };
  }

  const usbRoot = path.resolve(execDir, "..");
  const usbDataDir = path.join(usbRoot, "TradeDNA-Data");
  fs.mkdirSync(usbDataDir, { recursive: true });

  return {
    isUsbMode: true,
    valid: true,
    usbRoot,
    usbDataDir,
    usbHardwareKey: `${actualPnpId}:${hw.serialNumber}:${expectedSig}`,
  };
}
