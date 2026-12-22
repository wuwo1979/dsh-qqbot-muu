# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference='Continue'
Add-Type @"
using System; using System.Text; using System.Runtime.InteropServices;
public class S {
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out RECT r);
  [DllImport("user32.dll")] public static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint c);
  public struct RECT { public int L,T,R,B; }
  public static string Info(IntPtr h) {
    RECT r; GetWindowRect(h, out r);
    int style = GetWindowLong(h, -16);
    return "visible=" + IsWindowVisible(h) + " iconic=" + IsIconic(h) + " rect=" + r.L + "," + r.T + "," + r.R + "," + r.B + " style=0x" + style.ToString("X8") + " owner=" + GetWindow(h, 4).ToInt64();
  }
}
"@
Add-Content -LiteralPath "$QQBOT_ROOT\logs\fc-show.log" -Value ("[" + (Get-Date -Format 'HH:mm:ss') + "] STATE " + [S]::Info([IntPtr]::new(524750))) -Encoding UTF8
