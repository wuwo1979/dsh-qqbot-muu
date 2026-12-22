# Waits for a UAC consent prompt (consent.exe) then presses ENTER to approve it.
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
Add-Type @"
using System; using System.Runtime.InteropServices;
public class KBY {
  [DllImport("user32.dll")] public static extern void keybd_event(byte vk, byte scan, uint flags, IntPtr extra);
  public static void Tap(byte vk) { keybd_event(vk,0,0,IntPtr.Zero); System.Threading.Thread.Sleep(90); keybd_event(vk,0,2,IntPtr.Zero); }
}
"@
$out = "$QQBOT_ROOT\logs\uac.log"
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
  $c = Get-Process consent -ErrorAction SilentlyContinue
  if ($c) {
    Start-Sleep -Milliseconds 450
    [KBY]::Tap(0x0D)
    Start-Sleep -Milliseconds 350
    [KBY]::Tap(0x0D)
    Add-Content -LiteralPath $out -Value ((Get-Date -Format 'HH:mm:ss') + " pressed ENTER for UAC") -Encoding UTF8
    exit 0
  }
  Start-Sleep -Milliseconds 250
}
Add-Content -LiteralPath $out -Value ((Get-Date -Format 'HH:mm:ss') + " no consent prompt seen") -Encoding UTF8
