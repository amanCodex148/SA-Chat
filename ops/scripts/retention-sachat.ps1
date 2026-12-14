<#
.SYNOPSIS
  Configurable GFS (daily/weekly/monthly) backup retention with accidental-deletion safeguards.
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$BackupRoot = $(if ($env:SA_CHAT_BACKUP_DIR) { $env:SA_CHAT_BACKUP_DIR } else { ".\backups" }),
    [int]$KeepDaily = 7,
    [int]$KeepWeekly = 4,
    [int]$KeepMonthly = 6,
    [int]$MinAgeHours = 24,
    [switch]$DryRun
)

$ErrorActionPreference = "Stop"

if (-not (Test-Path $BackupRoot)) {
    Write-Host "Backup root $BackupRoot does not exist; nothing to prune."
    exit 0
}

$nowUtc = (Get-Date).ToUniversalTime()
$candidates = @()

$calendar = [System.Globalization.CultureInfo]::InvariantCulture.Calendar
foreach ($dir in Get-ChildItem -Path $BackupRoot -Directory) {
    if ($dir.Name -notmatch '^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$') {
        continue
    }
    $manifestPath = Join-Path $dir.FullName "manifest.json"
    if (-not (Test-Path $manifestPath)) {
        continue
    }
    $ts = [DateTime]::SpecifyKind([DateTime]::ParseExact($dir.Name, "yyyyMMddTHHmmssZ", $null), [DateTimeKind]::Utc)
    $weekNum = $calendar.GetWeekOfYear($ts, [System.Globalization.CalendarWeekRule]::FirstFourDayWeek, [System.DayOfWeek]::Monday)
    $candidates += [PSCustomObject]@{
        Dir = $dir
        Timestamp = $ts
        DayKey = $ts.ToString("yyyy-MM-dd")
        WeekKey = "{0}-W{1:D2}" -f $ts.Year, $weekNum
        MonthKey = $ts.ToString("yyyy-MM")
    }
}

if ($candidates.Count -le 1) {
    Write-Host "Retaining all backups (count=$($candidates.Count); minimum 1 backup always protected)."
    exit 0
}

$ordered = $candidates | Sort-Object Timestamp -Descending
$keepSet = New-Object 'System.Collections.Generic.HashSet[string]'

# Always protect the newest valid backup and anything newer than MinAgeHours.
[void]$keepSet.Add($ordered[0].Dir.FullName)
foreach ($item in $ordered) {
    if (($nowUtc - $item.Timestamp).TotalHours -lt $MinAgeHours) {
        [void]$keepSet.Add($item.Dir.FullName)
    }
}

# Daily tier: newest N distinct days.
$dailyKeys = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($item in $ordered) {
    if ($dailyKeys.Count -ge $KeepDaily) { break }
    if ($dailyKeys.Add($item.DayKey)) {
        [void]$keepSet.Add($item.Dir.FullName)
    }
}

# Weekly tier: newest N distinct ISO weeks.
$weeklyKeys = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($item in $ordered) {
    if ($weeklyKeys.Count -ge $KeepWeekly) { break }
    if ($weeklyKeys.Add($item.WeekKey)) {
        [void]$keepSet.Add($item.Dir.FullName)
    }
}

# Monthly tier: newest N distinct months.
$monthlyKeys = New-Object 'System.Collections.Generic.HashSet[string]'
foreach ($item in $ordered) {
    if ($monthlyKeys.Count -ge $KeepMonthly) { break }
    if ($monthlyKeys.Add($item.MonthKey)) {
        [void]$keepSet.Add($item.Dir.FullName)
    }
}

foreach ($item in $ordered) {
    if ($keepSet.Contains($item.Dir.FullName)) {
        continue
    }
    if ($DryRun) {
        Write-Host "[DRY-RUN] Would prune expired backup: $($item.Dir.Name)"
    } elseif ($PSCmdlet.ShouldProcess($item.Dir.FullName, "Prune expired backup")) {
        Remove-Item -Path $item.Dir.FullName -Recurse -Force
        Write-Host "Pruned expired backup: $($item.Dir.Name)"
    }
}
