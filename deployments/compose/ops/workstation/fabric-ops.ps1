# Watches a Fabric deployment from the operator's Windows workstation
# (CR-0004 decision 4):
#
#   fabric-ops.ps1 -Mode Health   reads the host's health.json and shows a
#                                 Windows notification when something fails
#   fabric-ops.ps1 -Mode Pull     copies the newest backup off the host
#                                 (fabric-pull.sh, run in WSL)
#   fabric-ops.ps1 -Mode Test     shows a test notification
#
# It lives in <base>\bin beside fabric-pull.sh; the copies go to
# <base>\weekly, its state to <base>\state and its log to <base>\logs. Two
# scheduled tasks run it: Health every ten minutes and Pull every Monday,
# each also when a run was missed (install-tasks.ps1).
#
# Health raises a notification when the host's check fails, when that check
# has not run for fifteen minutes, when the host cannot be reached twice in a
# row, and when the newest copy off the host is more than eight days old. It
# repeats an unchanged failure once an hour, and says when all is well again.
# The workstation must be on to tell anybody: the SLO is best effort and the
# RTO one working day (CR-0004 decision 4).
#
# Saved as UTF-8 with a byte order mark: Windows PowerShell 5.1 reads a file
# without one in the ANSI code page.
param(
    [ValidateSet('Health', 'Pull', 'Test')] [string] $Mode = 'Health',
    [string] $Server = 'jack@8.133.22.7',
    [string] $Distro = 'Ubuntu-24.04',
    [string] $LinuxUser = 'admin',
    [string] $Base = (Split-Path -Parent $PSScriptRoot)
)
# Native commands write to stderr; under Stop, Windows PowerShell would end
# the script on the first line of it.
$ErrorActionPreference = 'Continue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8

$weekly = Join-Path $Base 'weekly'
$stateDir = Join-Path $Base 'state'
$logDir = Join-Path $Base 'logs'
New-Item -ItemType Directory -Force -Path $weekly, $stateDir, $logDir | Out-Null
$stateFile = Join-Path $stateDir 'health.json'
$logFile = Join-Path $logDir 'fabric-ops.log'

function Write-Log([string] $Text) {
    Add-Content -Path $logFile -Value ('{0} {1}' -f (Get-Date -Format 's'), $Text) -Encoding UTF8
}

function Show-Notification([string] $Title, [string] $Body) {
    [void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]
    [void][Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType = WindowsRuntime]
    $title = [Security.SecurityElement]::Escape($Title)
    $body = [Security.SecurityElement]::Escape($Body)
    $xml = New-Object Windows.Data.Xml.Dom.XmlDocument
    $xml.LoadXml("<toast><visual><binding template=`"ToastGeneric`"><text>$title</text><text>$body</text></binding></visual></toast>")
    $toast = New-Object Windows.UI.Notifications.ToastNotification $xml
    $app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe'
    [Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)
}

function ConvertTo-WslPath([string] $Path) {
    $full = [IO.Path]::GetFullPath($Path)
    '/mnt/' + $full.Substring(0, 1).ToLower() + ($full.Substring(2) -replace '\\', '/')
}

# Failures that differ only in a number (minutes, hours, attempts) are the
# same failure.
function Get-Shape($List) { (@($List) -replace '\d+', '#') -join '|' }

switch ($Mode) {
    'Test' {
        Show-Notification 'Fabric 告警测试' '看到这条通知，说明这台电脑能收到 Fabric 的告警。'
        Write-Log 'TEST notification shown'
    }

    'Pull' {
        $script = ConvertTo-WslPath (Join-Path $PSScriptRoot 'fabric-pull.sh')
        $output = & wsl.exe -d $Distro -u $LinuxUser -- bash $script $Server (ConvertTo-WslPath $weekly) 2>&1 |
            ForEach-Object { "$_" }
        $code = $LASTEXITCODE
        Write-Log ("PULL exit=$code " + ($output -join ' | '))
        if ($code -ne 0) {
            Show-Notification 'Fabric 异地备份失败' (($output | Select-Object -Last 2) -join ' ')
            exit 1
        }
    }

    'Health' {
        $previous = $null
        if (Test-Path $stateFile) {
            try { $previous = Get-Content -Path $stateFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $previous = $null }
        }
        if (-not $previous) {
            $previous = [pscustomobject]@{ status = 'unknown'; failures = @(); notified_at = $null; unreachable = 0 }
        }
        $failures = New-Object System.Collections.Generic.List[string]
        $unreachable = 0

        $raw = & wsl.exe -d $Distro -u $LinuxUser -- ssh -o BatchMode=yes -o ConnectTimeout=15 $Server cat /var/lib/idp-fabric-ops/health.json 2> $null
        $health = $null
        if ($LASTEXITCODE -eq 0 -and $raw) {
            try { $health = ($raw -join "`n") | ConvertFrom-Json } catch { $health = $null }
        }
        if (-not $health) {
            $unreachable = [int]$previous.unreachable + 1
            if ($unreachable -lt 2) {
                # One miss is not an alarm: the next run decides.
                $previous.unreachable = $unreachable
                $previous | ConvertTo-Json -Depth 4 | Set-Content -Path $stateFile -Encoding UTF8
                exit 0
            }
            $failures.Add("连不上服务器 $Server，已经连续 $unreachable 次（也可能是这台电脑断网了）")
        } else {
            $minutes = [int]((Get-Date) - [DateTimeOffset]::Parse($health.checked_at).LocalDateTime).TotalMinutes
            if ($minutes -gt 15) { $failures.Add("服务器上的健康检查已经 $minutes 分钟没有运行") }
            if ($health.status -ne 'ok') { foreach ($failure in @($health.failures)) { $failures.Add([string]$failure) } }
        }

        $newest = Get-ChildItem -Path $weekly -Directory -Filter '20*' -ErrorAction SilentlyContinue |
            Sort-Object Name | Select-Object -Last 1
        if (-not $newest) {
            $failures.Add('这台电脑上还没有异地备份')
        } else {
            $taken = [datetime]::ParseExact($newest.Name, 'yyyyMMdd-HHmmss', $null)
            $days = [int]((Get-Date) - $taken).TotalDays
            if ($days -gt 8) { $failures.Add("异地备份最新一份是 $days 天前的") }
        }

        $now = Get-Date
        $status = if ($failures.Count -gt 0) { 'fail' } else { 'ok' }
        $notified = if ($previous.notified_at) { [datetime]$previous.notified_at } else { [datetime]::MinValue }
        $unchanged = ($status -eq $previous.status) -and ((Get-Shape $failures) -eq (Get-Shape $previous.failures))
        if ($status -eq 'fail' -and (-not $unchanged -or ($now - $notified).TotalMinutes -ge 60)) {
            Show-Notification 'Fabric 出问题了' ($failures -join '；')
            Write-Log ('FAIL ' + ($failures -join '；'))
            $notified = $now
        } elseif ($status -eq 'ok' -and $previous.status -eq 'fail') {
            Show-Notification 'Fabric 恢复正常' '服务器上的各项检查都通过了。'
            Write-Log 'OK again'
        } elseif ($status -eq 'ok' -and $previous.status -ne 'ok') {
            Write-Log 'OK'
        }
        [pscustomobject]@{
            status      = $status
            failures    = @($failures)
            notified_at = $notified.ToString('o')
            unreachable = $unreachable
            checked_at  = $now.ToString('o')
        } | ConvertTo-Json -Depth 4 | Set-Content -Path $stateFile -Encoding UTF8
    }
}
