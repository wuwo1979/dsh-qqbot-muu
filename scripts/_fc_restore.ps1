# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference='Continue'
Add-Type -AssemblyName System.Drawing
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices;
public class R2 {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int c);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr a, int x, int y, int cx, int cy, uint f);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  public static void Front(IntPtr h) { ShowWindow(h, 9); ShowWindow(h, 5); SetWindowPos(h, new IntPtr(-2), 0,0,0,0, 0x0040); SetForegroundWindow(h); }
}
"@
$h = [IntPtr]::new(524750)
[R2]::Front($h)
Start-Sleep -Milliseconds 900
$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$bmp = New-Object System.Drawing.Bitmap $b.Width, $b.Height
$g = [System.Drawing.Graphics]::FromImage($bmp); $g.CopyFromScreen($b.X, $b.Y, 0, 0, $bmp.Size)
$fn = "$QQBOT_ROOT\logs\shots\restore-" + (Get-Date -Format 'HHmmss') + ".png"
$bmp.Save($fn, [System.Drawing.Imaging.ImageFormat]::Png); $g.Dispose(); $bmp.Dispose()
Add-Content -LiteralPath "$QQBOT_ROOT\logs\fc-show.log" -Value ("[" + (Get-Date -Format 'HH:mm:ss') + "] shot " + $fn) -Encoding UTF8
