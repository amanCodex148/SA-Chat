<#
.SYNOPSIS
  Registers a daily Windows Scheduled Task for SA Chat backups + retention (operator-run on production host).
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$TaskName = "SA-Chat-Daily-Backup",
    [string]$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path,
    [string]$BackupRoot = "C:\SA-Chat-Backups",
    [Parameter(Mandatory = $true)]
    [string]$OffsiteDestination,
    [string]$At = "02:30AM"
)

$ErrorActionPreference = "Stop"
$scriptPath = Join-Path $RepoRoot "ops\scripts\backup-sachat.ps1"
$argList = "-NoProfile -ExecutionPolicy Bypass -File `"$scriptPath`" -BackupRoot `"$BackupRoot`" -OffsiteDestination `"$OffsiteDestination`" -Prod -ApplyRetention"

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $argList -WorkingDirectory $RepoRoot
$trigger = New-ScheduledTaskTrigger -Daily -At $At
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries

if ($PSCmdlet.ShouldProcess($TaskName, "Register daily SA Chat backup task at $At")) {
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
    Write-Host "[PASS] Registered scheduled task '$TaskName' running daily at $At."
}
