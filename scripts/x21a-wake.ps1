param([Parameter(Mandatory=$true)][string]$Serial)
$ErrorActionPreference='Stop'
if ($Serial -notmatch '^[a-zA-Z0-9_-]+$') {throw 'Invalid USB serial'}
if ((adb -s $Serial shell getprop ro.product.model).Trim() -ne 'vivo X21A') { throw 'Wrong phone' }
adb -s $Serial shell input keyevent KEYCODE_WAKEUP
Start-Sleep -Milliseconds 900
if ((adb -s $Serial shell dumpsys window policy) -match '^\s*showing=true\s*$') {
    Write-Output 'Please unlock X21A on the phone. No PIN input was attempted.'
    exit 2
}
