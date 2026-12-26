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
    [int]$HoldSeconds = 90,
    [switch]$NoWindow,
    [switch]$Force,
    [string]$LogPath = ""
)
# 2026-12-19: repo root derived from this script's own location
$QQBOT_ROOT = Split-Path -Parent $PSScriptRoot

# param() 里拿不到 $QQBOT_ROOT，默认值在这里补
if (-not $LogPath) { $LogPath = "$QQBOT_ROOT\logs\boot.log" }
$ErrorActionPreference = 'Continue'

$title = 'qqbot 睡前提醒'
$text = "5 分钟后休眠，qqbot 会一起睡`r`n要接着跑任务就点「今晚不关机」"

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
        $w = 470
        $h = 200
        # 2026-12-16：23:25 的休眠脚本会读这个标记，内容为当天 yyyy-MM-dd。
        # 只认当天的日期，用完即删，所以「跳过」永远只作用于今晚这一次。
        $skipFlag = "$QQBOT_ROOT\data\sleep-skip-tonight.flag"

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
        $lbl.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 12, [System.Drawing.FontStyle]::Bold)
        $lbl.Add_Click({ $form.Close() })

        $panel = New-Object System.Windows.Forms.Panel
        $panel.Dock = [System.Windows.Forms.DockStyle]::Bottom
        $panel.Height = 54
        $panel.BackColor = [System.Drawing.Color]::FromArgb(24, 32, 48)

        $btnSkip = New-Object System.Windows.Forms.Button
        $btnSkip.Text = '今晚不关机'
        $btnSkip.Dock = [System.Windows.Forms.DockStyle]::Right
        $btnSkip.Width = 160
        $btnSkip.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
        $btnSkip.ForeColor = [System.Drawing.Color]::White
        $btnSkip.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 11, [System.Drawing.FontStyle]::Bold)
        $btnSkip.Add_Click({
            try {
                $dir = Split-Path -Parent $skipFlag
                if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
                $today = Get-Date -Format 'yyyy-MM-dd'
                Set-Content -LiteralPath $skipFlag -Value $today -Encoding ASCII -ErrorAction Stop
                Write-BootLog ('skip-requested date=' + $today + ' flag=' + $skipFlag)
                $lbl.Text = "已跳过今晚休眠`r`n23:25 不会休眠，明晚照旧"
            } catch {
                Write-BootLog ('skip-requested FAIL ' + $_.Exception.Message)
                $lbl.Text = "跳过失败：写标记出错`r`n详见 $LogPath"
            }
            $timer.Stop()
            $timer.Interval = 3000
            $timer.Start()
        })

        $btnOk = New-Object System.Windows.Forms.Button
        $btnOk.Text = '知道了'
        $btnOk.Dock = [System.Windows.Forms.DockStyle]::Right
        $btnOk.Width = 110
        $btnOk.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
        $btnOk.ForeColor = [System.Drawing.Color]::White
        $btnOk.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 11)
        $btnOk.Add_Click({ $form.Close() })

        $panel.Controls.Add($btnSkip)
        $panel.Controls.Add($btnOk)

        $form.Controls.Add($lbl)
        $form.Controls.Add($panel)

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
