# 以管理员身份运行：UIA dump FanControl 主窗口结构
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot
$ErrorActionPreference = 'Continue'
$log = "$QQBOT_ROOT\logs\fc-uia.log"
function L($m) { $n = (Get-Date).ToString('HH:mm:ss'); Add-Content -LiteralPath $log -Value ("[$n] " + $m) -Encoding UTF8 }
L "===== UIA DUMP START ====="
try { Add-Type -AssemblyName UIAutomationClient; Add-Type -AssemblyName UIAutomationTypes } catch { L "UIA load fail: $_"; exit }
$AE = [System.Windows.Automation.AutomationElement]
$TS = [System.Windows.Automation.TreeScope]
$p = Get-Process FanControl -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1
if (-not $p) { L "no main window"; exit }
L "pid=$($p.Id) hwnd=$($p.MainWindowHandle) title=$($p.MainWindowTitle)"
$root = try { $AE::FromHandle([IntPtr]$p.MainWindowHandle) } catch { L "FromHandle fail: $_"; $null }
if (-not $root) { exit }
function Walk($el, $depth) {
  if ($depth -gt 14) { return }
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  $child = $walker.GetFirstChild($el)
  while ($child -ne $null) {
    try {
      $c = $child.Current
      $pad = ' ' * ($depth * 2)
      L ($pad + $c.ControlType.ProgrammaticName.Replace('ControlType.','') + " | name='" + $c.Name + "' | aid='" + $c.AutomationId + "' | cls='" + $c.ClassName + "' | " + [int]$c.BoundingRectangle.Width + "x" + [int]$c.BoundingRectangle.Height)
    } catch { }
    Walk $child ($depth + 1)
    $child = $walker.GetNextSibling($child)
  }
}
Walk $root 0
L "===== UIA DUMP END ====="
