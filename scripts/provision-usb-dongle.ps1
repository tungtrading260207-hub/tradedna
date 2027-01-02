<#
.SYNOPSIS
  Script sản xuất hàng loạt USB Dongle TradeDNA (V8 Bytecode + Khóa phần cứng + Thư mục ẩn + Launcher Logo).
.EXAMPLE
  powershell -ExecutionPolicy Bypass -File scripts/provision-usb-dongle.ps1 -DriveLetter F -FormatNtfs
#>
param(
  [Parameter(Mandatory = $true)]
  [ValidatePattern("^[D-Z]$")]
  [string]$DriveLetter,

  [switch]$FormatNtfs,
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
  throw "Vui lòng chạy script này bằng quyền Administrator (để format NTFS, gán thuộc tính hệ thống và khóa quyền icacls)."
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$driveRoot = "${DriveLetter}:\"
if (-not (Test-Path $driveRoot)) {
  throw "Không tìm thấy ổ đĩa $driveRoot"
}

$csc = "C:\Windows\Microsoft.NET\Framework64\v4.0.30319\csc.exe"
if (-not (Test-Path $csc)) {
  throw "Không tìm thấy trình biên dịch C# tại $csc"
}

if (-not $SkipBuild) {
  Write-Host "=== 1. BIÊN DỊCH V8 BYTECODE & UNPACKED APP ===" -ForegroundColor Cyan
  Push-Location $repoRoot
  try {
    node scripts/build-usb-bytecode.mjs
    if ($LASTEXITCODE -ne 0) { throw "build-usb-bytecode.mjs thất bại" }
  } finally {
    Pop-Location
  }
}

$launcherOut = Join-Path $repoRoot "release\TradeDNA-USB-Launcher.exe"
$launcherSrc = Join-Path $repoRoot "scripts\usb-launcher\TradeDNA_Launcher.cs"
$iconPath = Join-Path $repoRoot "public\tradedna.ico"
Write-Host "=== 2. BIÊN DỊCH LAUNCHER CÓ LOGO TRADEDNA ===" -ForegroundColor Cyan
& $csc /nologo /target:winexe /optimize+ /win32icon:$iconPath /out:$launcherOut $launcherSrc
if ($LASTEXITCODE -ne 0) { throw "Biên dịch TradeDNA_Launcher.cs thất bại" }

if ($FormatNtfs) {
  Write-Host "=== 3. ĐỊNH DẠNG Ổ ${DriveLetter}: SANG NTFS ===" -ForegroundColor Yellow
  Format-Volume -DriveLetter $DriveLetter -FileSystem NTFS -NewFileSystemLabel "TRADEDNA" -Confirm:$false | Out-Null
}

$sysDir = Join-Path $driveRoot ".tradedna"
$appDir = Join-Path $sysDir "TradeDNA"
$dataDir = Join-Path $sysDir "TradeDNA-Data"

if (Test-Path $sysDir) {
  icacls $sysDir /remove:d "*S-1-1-0" 2>$null | Out-Null
  attrib -h -s -r $sysDir
}

New-Item -ItemType Directory -Force -Path $appDir | Out-Null
New-Item -ItemType Directory -Force -Path $dataDir | Out-Null

Write-Host "=== 4. NẠP APP V8 BYTECODE VÀO $appDir ===" -ForegroundColor Cyan
robocopy (Join-Path $repoRoot "release\win-unpacked") $appDir /E /NFL /NDL /NJH /NJS /nc /ns /np
if ($LASTEXITCODE -ge 8) { throw "robocopy thất bại: $LASTEXITCODE" }

Write-Host "=== 5. TẠO KHÓA CỨNG PHẦN CỨNG USB (usb-lock.json) ===" -ForegroundColor Cyan
$genLockJs = @"
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('child_process');
const crypto = require('crypto');

const drive = '${DriveLetter}';
const ps = \`
\$ld = Get-CimInstance Win32_LogicalDisk -Filter "DeviceID='\${drive}:'"
\$part = Get-CimAssociatedInstance -InputObject \$ld -ResultClassName Win32_DiskPartition
\$disk = Get-CimAssociatedInstance -InputObject \$part -ResultClassName Win32_DiskDrive
[PSCustomObject]@{ SerialNumber=\$disk.SerialNumber; PNPDeviceID=\$disk.PNPDeviceID; InterfaceType=\$disk.InterfaceType } | ConvertTo-Json -Compress
\`;
const raw = execFileSync('powershell.exe', ['-NoProfile', '-Command', ps], { encoding: 'utf8' }).trim();
const info = JSON.parse(raw);
if (!info || info.InterfaceType !== 'USB') throw new Error('Ổ ' + drive + ': không phải USB vật lý!');
const pnpFull = String(info.PNPDeviceID || '').trim().toUpperCase();
const pnpParts = pnpFull.split('\\');
const pnpLast = pnpParts[pnpParts.length - 1] || '';
const pnpHardwareId = (pnpLast.split('&')[0] || pnpLast).trim().toUpperCase();
const serialNumber = String(info.SerialNumber || '').trim().toUpperCase();
const secret = 'TRADEDNA_HW_KEY_V1_9F8A7C6B5E4D3210';
const sig = crypto.createHmac('sha256', secret).update(pnpHardwareId + '|' + serialNumber).digest('hex');
const manifest = { version: 1, label: 'TRADEDNA', pnpHardwareId, serialNumber, signature: sig, issuedAt: Date.now() };
fs.writeFileSync(path.join('${appDir.Replace("\", "\\\\")}', 'usb-lock.json'), JSON.stringify(manifest, null, 2));
console.log('Đã cấp khóa cứng usb-lock.json cho PnpID=' + pnpHardwareId + ' Serial=' + serialNumber);
"@
node -e $genLockJs
if ($LASTEXITCODE -ne 0) { throw "Không thể tạo usb-lock.json" }

Write-Host "=== 6. ẨN THƯ MỤC .tradedna & KHÓA CỨNG LAUNCHER ===" -ForegroundColor Cyan
attrib +h +s $sysDir
icacls $sysDir /deny "*S-1-1-0:(DE,WDAC,WO)" | Out-Null

$targetLauncher = Join-Path $driveRoot "TradeDNA.exe"
if (Test-Path $targetLauncher) {
  takeown /f $targetLauncher | Out-Null
  icacls $targetLauncher /reset | Out-Null
  attrib -r $targetLauncher
}
Copy-Item $launcherOut $targetLauncher -Force
attrib +r $targetLauncher
icacls $targetLauncher /deny "*S-1-1-0:(DE)" | Out-Null

Write-Host "=== HOÀN TẤT SẢN XUẤT USB TRADEDNA TẠI ${driveRoot} ===" -ForegroundColor Green
