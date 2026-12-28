<#
.SYNOPSIS
  Controlled, non-destructive backup of SA Chat durable data (PowerShell 5.1+ compatible).
  Requires explicit environment separation: legacy `sachat` vs standalone production `sachat-prod`.
  Never silently targets production for legacy or vice versa. Never prints secrets.
#>
[CmdletBinding()]
param(
    [string]$BackupRoot = "",
    [string]$OffsiteDestination = $(if ($env:SA_CHAT_OFFSITE_BACKUP_DIR) { $env:SA_CHAT_OFFSITE_BACKUP_DIR } else { "" }),
    [string]$ProjectName = $(if ($env:SA_CHAT_COMPOSE_PROJECT) { $env:SA_CHAT_COMPOSE_PROJECT } else { "" }),
    [switch]$Prod,
    [switch]$ApplyRetention,
    [int]$KeepDaily = 7,
    [int]$KeepWeekly = 4,
    [int]$KeepMonthly = 6
)

$ErrorActionPreference = "Stop"

if ($Prod) {
    if ([string]::IsNullOrWhiteSpace($ProjectName)) {
        throw "Production backup requires explicit -ProjectName sachat-prod (or SA_CHAT_COMPOSE_PROJECT=sachat-prod)."
    }
    if ($ProjectName -eq "sachat" -or $ProjectName -eq "sachat-staging") {
        throw "Refusing to run -Prod backup against non-production project '$ProjectName'."
    }
    if ([string]::IsNullOrWhiteSpace($BackupRoot)) {
        $BackupRoot = if ($env:SA_CHAT_BACKUP_DIR) { $env:SA_CHAT_BACKUP_DIR } else { ".\backups\sachat-prod" }
    }
    $composeArgs = @("-p", $ProjectName, "--env-file", ".env.prod", "-f", "docker-compose.prod.yml")
    $envProdMap = @{}
    if (Test-Path ".env.prod") {
        Get-Content ".env.prod" | ForEach-Object {
            if ($_ -match '^\s*(SYNAPSE_DB_USER|SYNAPSE_DB_NAME)\s*=\s*(.+?)\s*$') {
                $envProdMap[$matches[1]] = $matches[2].Trim('"', "'")
            }
        }
    }
    $synapseDbUser = if ($env:SYNAPSE_DB_USER) { $env:SYNAPSE_DB_USER } elseif ($envProdMap.ContainsKey("SYNAPSE_DB_USER")) { $envProdMap["SYNAPSE_DB_USER"] } else { "synapse_prod" }
    $synapseDbName = if ($env:SYNAPSE_DB_NAME) { $env:SYNAPSE_DB_NAME } elseif ($envProdMap.ContainsKey("SYNAPSE_DB_NAME")) { $envProdMap["SYNAPSE_DB_NAME"] } else { "synapse_prod" }
    $volPrefix = "sachat_prod"
} else {
    if ([string]::IsNullOrWhiteSpace($ProjectName)) {
        throw "Legacy backup requires explicit -ProjectName sachat (or SA_CHAT_COMPOSE_PROJECT=sachat)."
    }
    if ($ProjectName -eq "sachat-prod") {
        throw "Refusing to run legacy backup against production project 'sachat-prod'; pass -Prod."
    }
    if ([string]::IsNullOrWhiteSpace($BackupRoot)) {
        $BackupRoot = if ($env:SA_CHAT_BACKUP_DIR) { $env:SA_CHAT_BACKUP_DIR } else { ".\backups\sachat" }
    }
    $composeArgs = @("-p", $ProjectName, "-f", "docker-compose.yml", "-f", "docker-compose.dev.yml")
    $synapseDbUser = "synapse"
    $synapseDbName = "synapse"
    $volPrefix = $ProjectName
}

$timestampUtc = (Get-Date).ToUniversalTime()
$backupId = $timestampUtc.ToString("yyyyMMddTHHmmssZ")

if (-not (Test-Path $BackupRoot)) {
    New-Item -ItemType Directory -Path $BackupRoot -Force | Out-Null
}
$resolvedRoot = (Resolve-Path $BackupRoot).Path
$runDir = Join-Path $resolvedRoot $backupId

if (Test-Path $runDir) {
    throw "Backup directory $runDir already exists. Refusing to overwrite existing backup."
}
New-Item -ItemType Directory -Path $runDir -Force | Out-Null

try {
    $currentUser = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
    icacls $runDir /inheritance:r /grant:r "${currentUser}:(OI)(CI)F" "BUILTIN\Administrators:(OI)(CI)F" | Out-Null
} catch {
    Write-Warning "Could not apply restrictive ACL on $runDir; verify filesystem permissions manually."
}

$artifacts = @()

function Invoke-VerifiedDump([string]$Service, [string]$DbUser, [string]$DbName, [string]$OutFile) {
    $outPath = Join-Path $runDir $OutFile
    $cmdArgs = $composeArgs + @("exec", "-T", $Service, "pg_dump", "-U", $DbUser, "-d", $DbName, "-Fc")
    $proc = Start-Process -FilePath "docker" -ArgumentList (@("compose") + $cmdArgs) -NoNewWindow -Wait -PassThru -RedirectStandardOutput $outPath
    if ($proc.ExitCode -ne 0) {
        throw "pg_dump failed for service=$Service db=$DbName (exit $($proc.ExitCode))"
    }
    if (-not (Test-Path $outPath) -or (Get-Item $outPath).Length -le 0) {
        throw "Backup artifact $OutFile is missing or empty"
    }
    $verifyProc = Start-Process -FilePath "docker" -ArgumentList (@("compose") + $composeArgs + @("exec", "-T", $Service, "pg_restore", "--list")) -NoNewWindow -Wait -PassThru -RedirectStandardInput $outPath -RedirectStandardOutput ([System.IO.Path]::GetTempFileName())
    if ($verifyProc.ExitCode -ne 0) {
        throw "pg_restore --list verification failed for $OutFile"
    }
    $item = Get-Item $outPath
    $hash = (Get-FileHash -Path $outPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $script:artifacts += [ordered]@{
        name = $OutFile
        kind = "postgres_custom_dump"
        service = $Service
        size_bytes = [int64]$item.Length
        sha256 = $hash
        verified = $true
    }
}

function Invoke-VolumeTar([string]$VolumeName, [string]$OutFile, [string]$SubPath = ".") {
    $outPath = Join-Path $runDir $OutFile
    $tarArgs = @("run", "--rm", "-v", "${VolumeName}:/source:ro", "postgres:17-alpine@sha256:69bacad2d537e24ac7f3e54cf875c3f0c2e8a985a40db3f63d27ab777748cd67", "tar", "-czf", "-", "-C", "/source", $SubPath)
    $proc = Start-Process -FilePath "docker" -ArgumentList $tarArgs -NoNewWindow -Wait -PassThru -RedirectStandardOutput $outPath
    if ($proc.ExitCode -ne 0) {
        throw "Volume backup failed for $VolumeName (exit $($proc.ExitCode))"
    }
    if (-not (Test-Path $outPath) -or (Get-Item $outPath).Length -le 0) {
        throw "Volume archive $OutFile is missing or empty"
    }
    $item = Get-Item $outPath
    $hash = (Get-FileHash -Path $outPath -Algorithm SHA256).Hash.ToLowerInvariant()
    $script:artifacts += [ordered]@{
        name = $OutFile
        kind = "volume_tar_gz"
        volume = $VolumeName
        size_bytes = [int64]$item.Length
        sha256 = $hash
        verified = $true
    }
}

try {
    Write-Host "Starting SA Chat backup $backupId (project=$ProjectName, prod=$($Prod.IsPresent)) ..."
    Invoke-VerifiedDump -Service "matrix-postgres" -DbUser $synapseDbUser -DbName $synapseDbName -OutFile "synapse.pgdump"
    Invoke-VolumeTar -VolumeName "${volPrefix}_synapse_data" -OutFile "synapse_data.tar.gz"
    Invoke-VolumeTar -VolumeName "${volPrefix}_sygnal_data" -OutFile "sygnal_data.tar.gz"
    Invoke-VolumeTar -VolumeName "${volPrefix}_sygnal_public" -OutFile "sygnal_public.tar.gz"
    Invoke-VolumeTar -VolumeName "${volPrefix}_caddy_data" -OutFile "caddy_data.tar.gz"
    Invoke-VolumeTar -VolumeName "${volPrefix}_caddy_config" -OutFile "caddy_config.tar.gz"

    if (-not $Prod) {
        Invoke-VerifiedDump -Service "postgres" -DbUser "sa_chat" -DbName "sa_chat" -OutFile "sa_chat.pgdump"
        Invoke-VolumeTar -VolumeName "${volPrefix}_sa_files" -OutFile "sa_files.tar.gz"
    }

    # Non-secret operational configuration snapshot (explicitly excludes .env and .env.prod).
    $cfgPath = Join-Path $runDir "config_snapshot.tar.gz"
    tar -czf $cfgPath docker-compose.yml docker-compose.dev.yml docker-compose.staging.yml docker-compose.prod.yml .env.example .env.prod.example nginx.conf ops/nginx/nginx.conf ops/nginx/prod.conf ops/caddy/Caddyfile ops/caddy/Caddyfile.staging ops/caddy/Caddyfile.prod ops/matrix/homeserver.yaml ops/matrix/homeserver.prod.yaml ops/matrix/entrypoint.sh ops/sygnal/entrypoint.sh backend/alembic.ini
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $cfgPath) -or (Get-Item $cfgPath).Length -le 0) {
        throw "Non-secret config snapshot failed"
    }
    $cfgItem = Get-Item $cfgPath
    $artifacts += [ordered]@{
        name = "config_snapshot.tar.gz"
        kind = "non_secret_config"
        size_bytes = [int64]$cfgItem.Length
        sha256 = (Get-FileHash -Path $cfgPath -Algorithm SHA256).Hash.ToLowerInvariant()
        verified = $true
    }

    $manifest = [ordered]@{
        backup_id = $backupId
        project_name = $ProjectName
        environment = $(if ($Prod) { "production" } else { "legacy" })
        created_at_utc = $timestampUtc.ToString("o")
        status = "complete"
        consistency_note = "synapse.pgdump and synapse_data.tar.gz captured sequentially in same window; stop writers for zero-skew snapshot."
        offsite_destination_configured = (-not [string]::IsNullOrWhiteSpace($OffsiteDestination))
        artifacts = $artifacts
    }
    $manifestPath = Join-Path $runDir "manifest.json"
    ($manifest | ConvertTo-Json -Depth 5) | Set-Content -Path $manifestPath -Encoding UTF8

    if (-not [string]::IsNullOrWhiteSpace($OffsiteDestination)) {
        $offsiteRunDir = Join-Path $OffsiteDestination $backupId
        if (Test-Path $offsiteRunDir) {
            throw "Offsite destination $offsiteRunDir already exists. Refusing to overwrite."
        }
        New-Item -ItemType Directory -Path $offsiteRunDir -Force | Out-Null
        Copy-Item -Path (Join-Path $runDir "*") -Destination $offsiteRunDir -Force
        Write-Host "Replicated backup to off-host destination: $offsiteRunDir"
    } else {
        Write-Host "Local backup complete at $runDir (copy off-host for disaster recovery)."
    }

    if ($ApplyRetention) {
        & (Join-Path $PSScriptRoot "retention-sachat.ps1") -BackupRoot $resolvedRoot -KeepDaily $KeepDaily -KeepWeekly $KeepWeekly -KeepMonthly $KeepMonthly
    }
} catch {
    $incompletePath = Join-Path $runDir "INCOMPLETE.txt"
    "Backup failed at $((Get-Date).ToUniversalTime().ToString('o')): $($_.Exception.Message)" | Set-Content -Path $incompletePath -Encoding UTF8
    throw
}
