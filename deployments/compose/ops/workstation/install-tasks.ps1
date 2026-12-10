# Installs fabric-ops.ps1 on the operator's workstation: install-tasks.ps1 [-Base D:\idp-backups\idp-api-fabric]
#
# Copies fabric-ops.ps1 and fabric-pull.sh to <Base>\bin and registers two
# scheduled tasks under \IDP\ for the user who runs it, without
# administrator rights: the health check every ten minutes and the copy off
# the host every Monday at 10:00. Both run only while that user is signed in,
# so that a notification can be shown, and a run that was missed starts as
# soon as it can. conhost --headless keeps a console window from flashing up.
# Running it again replaces both tasks.
param([string] $Base = 'D:\idp-backups\idp-api-fabric')
$ErrorActionPreference = 'Stop'

$bin = Join-Path $Base 'bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
Copy-Item -Force -Path (Join-Path $PSScriptRoot 'fabric-ops.ps1'), (Join-Path $PSScriptRoot 'fabric-pull.sh') -Destination $bin
$script = Join-Path $bin 'fabric-ops.ps1'

function New-Action([string] $Mode) {
    New-ScheduledTaskAction -Execute 'conhost.exe' `
        -Argument "--headless powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$script`" -Mode $Mode"
}
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10) -MultipleInstances IgnoreNew

$every10 = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 10)
Register-ScheduledTask -Force -TaskPath '\IDP\' -TaskName 'Fabric 健康检查' -Action (New-Action 'Health') `
    -Trigger $every10 -Principal $principal -Settings $settings `
    -Description 'Reads the health check of fabric.idp.xyz and shows a notification when it fails (CR-0004).' | Out-Null

$weekly = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday -At '10:00'
Register-ScheduledTask -Force -TaskPath '\IDP\' -TaskName 'Fabric 每周异地备份' -Action (New-Action 'Pull') `
    -Trigger $weekly -Principal $principal -Settings $settings `
    -Description 'Copies the newest backup of fabric.idp.xyz to this computer (CR-0004).' | Out-Null

Get-ScheduledTask -TaskPath '\IDP\' | Select-Object TaskName, State
