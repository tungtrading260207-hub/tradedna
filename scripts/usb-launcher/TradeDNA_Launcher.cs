using System;
using System.Diagnostics;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;

[assembly: AssemblyTitle("TradeDNA Quant Desktop Launcher")]
[assembly: AssemblyProduct("TradeDNA")]
[assembly: AssemblyCompany("MrTungDNA")]
[assembly: AssemblyVersion("1.0.0.0")]

namespace TradeDNALauncher
{
    internal static class Program
    {
        private const int SW_RESTORE = 9;

        [DllImport("user32.dll")]
        private static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);

        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        [STAThread]
        private static void Main()
        {
            string root = Path.GetDirectoryName(Assembly.GetExecutingAssembly().Location) ?? "";
            string exePath = Path.Combine(root, ".tradedna", "TradeDNA", "TradeDNA.exe");
            if (!File.Exists(exePath))
            {
                MessageBox.Show(
                    "Không tìm thấy tệp hệ thống TradeDNA trong thư mục ẩn .tradedna.\nĐường dẫn: " + exePath,
                    "TradeDNA — Khởi chạy USB",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
                return;
            }

            // Chống mở trùng 2 phiên USB trên cùng 1 tệp SQLite (thay thế requestSingleInstanceLock trên thư mục ẩn)
            try
            {
                string normTarget = Path.GetFullPath(exePath);
                foreach (var proc in Process.GetProcessesByName("TradeDNA"))
                {
                    try
                    {
                        string pPath = proc.MainModule != null ? Path.GetFullPath(proc.MainModule.FileName) : "";
                        if (string.Equals(pPath, normTarget, StringComparison.OrdinalIgnoreCase))
                        {
                            if (proc.MainWindowHandle != IntPtr.Zero)
                            {
                                ShowWindowAsync(proc.MainWindowHandle, SW_RESTORE);
                                SetForegroundWindow(proc.MainWindowHandle);
                            }
                            else
                            {
                                MessageBox.Show(
                                    "TradeDNA đang chạy ngầm trên khay hệ thống (System Tray). Vui lòng nhấp biểu tượng TradeDNA ở góc phải màn hình để mở lại.",
                                    "TradeDNA — Đang hoạt động",
                                    MessageBoxButtons.OK,
                                    MessageBoxIcon.Information);
                            }
                            return;
                        }
                    }
                    catch
                    {
                        // Bỏ qua tiến trình không đọc được MainModule
                    }
                }
            }
            catch
            {
                // Bỏ qua lỗi liệt kê tiến trình
            }

            var psi = new ProcessStartInfo
            {
                FileName = exePath,
                WorkingDirectory = Path.GetDirectoryName(exePath) ?? root,
                UseShellExecute = false
            };
            Process.Start(psi);
        }
    }
}
