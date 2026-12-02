<#
  sleep-reminder.ps1  ——  23:20 睡前提醒（Windows 侧）

  由计划任务 QQSleepReminder 每天 23:20 调用：
      powershell -NoProfile -ExecutionPolicy Bypass -File F:\qqbot\scripts\sleep-reminder.ps1

  为什么这么写（都是实测结论，别改回去）：
    - BurntToast 模块本机没有
    - 老式 NotifyIcon 气泡在 Windows 11 上**静默失效**：实测跑完脚本日志写了
      "shown via=notifyicon"，但屏幕上什么都没有（Win11 用 Toast 取代了气泡，
      没有 AppID 的进程发的气泡会被直接丢掉）
    - 所以改成两条腿，互相独立：
        ① WinRT Toast（真·系统通知，会进通知中心，锁屏/被窗口盖住也看得见）
        ② 置顶小窗口（右下角，默认停 30 秒自动关，点一下也能提前关）
    任一条成功就算送达，两条都失败才 exit 2

  文案：5 分钟后休眠，qqbot 会一起睡
  日志：F:\qqbot\logs\boot.log（只写 ASCII 关键词，中文在通知里）

  参数：
    -HoldSeconds  置顶窗口停留秒数（默认 30；正式任务用默认值）
    -NoWindow     只发 Toast，不弹窗口（调试用）
    -LogPath      日志路径（默认 boot.log）
#>
[CmdletBinding()]
param(
    [int]$HoldSeconds = 30,
    [switch]$NoWindow,
    [switch]$Force,
    [string]$LogPath = 'F:\qqbot\logs\boot.log'
)

$ErrorActionPreference = 'Continue'

$title = 'qqbot 睡前提醒'
$text = '5 分钟后休眠，qqbot 会一起睡'

function Write-BootLog {
    param([string]$Message)
    $line = '[' + (Get-Date -Format 'yyyy-MM-dd HH:mm:ss') + '] REMIND ' + $Message
    try {
        $dir = Split-Path -Parent $LogPath
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
        # ASCII：中文会变成 ?，保证 boot.log 是纯 ASCII，任何编码下都能读
        Add-Content -LiteralPath $LogPath -Value $line -Encoding ASCII -ErrorAction Stop
    } catch { }
}

# ---- 时间窗守卫（2026-11-26 复盘新增）----------------------------------
# QQSleepReminder 的 StartWhenAvailable=true，错过的 23:20 会在开机后补跑，
# 早上 8 点弹「5 分钟后休眠」会吓人。只允许 23 点正常出提醒，其它时间跳过。
# 手动测试请加 -Force。
$hour = (Get-Date).Hour
if (-not $Force -and $hour -ne 23) {
    Write-BootLog ('SKIP out-of-window hour=' + $hour + ' (only 23 allowed; use -Force to override)')
    exit 0
}

Write-BootLog ("fired pid={0} hold={1}s text_len={2}" -f $PID, $HoldSeconds, $text.Length)

$okToast = $false
$okWin = $false

# ============================================================ ① WinRT Toast
try {
    [Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null
    [Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime] | Out-Null

    $tpl = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent(
        [Windows.UI.Notifications.ToastTemplateType]::ToastText02)
    $nodes = $tpl.GetElementsByTagName('text')
    $nodes.Item(0).AppendChild($tpl.CreateTextNode($title)) | Out-Null
    $nodes.Item(1).AppendChild($tpl.CreateTextNode($text)) | Out-Null

    # 借用 PowerShell 自己的 AppID：Win10/11 都有，不需要注册任何东西
    $appId = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
    $toast = [Windows.UI.Notifications.ToastNotification]::new($tpl)
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($appId).Show($toast)
    $okToast = $true
    Write-BootLog 'toast=ok'
} catch {
    Write-BootLog ('toast=FAIL ' + $_.Exception.Message)
}

# ============================================================ ② 置顶小窗口
if (-not $NoWindow) {
    try {
        Add-Type -AssemblyName System.Windows.Forms -ErrorAction Stop
        Add-Type -AssemblyName System.Drawing -ErrorAction Stop
        [System.Windows.Forms.Application]::EnableVisualStyles()

        $wa = [System.Windows.Forms.Screen]::PrimaryScreen.WorkingArea
        $w = 430
        $h = 140

        $form = New-Object System.Windows.Forms.Form
        $form.Text = $title
        $form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedToolWindow
        $form.StartPosition = [System.Windows.Forms.FormStartPosition]::Manual
        $form.TopMost = $true
        $form.ShowInTaskbar = $false
        $form.BackColor = [System.Drawing.Color]::FromArgb(24, 32, 48)
        $form.ClientSize = New-Object System.Drawing.Size($w, $h)
        $form.Location = New-Object System.Drawing.Point(($wa.Right - $w - 16), ($wa.Bottom - $h - 16))

        $lbl = New-Object System.Windows.Forms.Label
        $lbl.Text = ("{0}`r`n{1}" -f $title, $text)
        $lbl.Dock = [System.Windows.Forms.DockStyle]::Fill
        $lbl.TextAlign = [System.Drawing.ContentAlignment]::MiddleCenter
        $lbl.ForeColor = [System.Drawing.Color]::White
        $lbl.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 13, [System.Drawing.FontStyle]::Bold)
        $lbl.Add_Click({ $form.Close() })
        $form.Controls.Add($lbl)

        $timer = New-Object System.Windows.Forms.Timer
        $timer.Interval = ([Math]::Max(2, $HoldSeconds)) * 1000
        $timer.Add_Tick({ $timer.Stop(); $form.Close() })
        $timer.Start()

        try { [System.Media.SystemSounds]::Exclamation.Play() } catch { }

        [System.Windows.Forms.Application]::Run($form)

        $timer.Dispose()
        $form.Dispose()
        $okWin = $true
        Write-BootLog 'window=ok'
    } catch {
        Write-BootLog ('window=FAIL ' + $_.Exception.Message)
    }
}

if ($okToast -or $okWin) {
    Write-BootLog ('shown toast={0} window={1}' -f $okToast, $okWin)
    exit 0
} else {
    Write-BootLog 'FAILED both toast and window'
    exit 2
}
