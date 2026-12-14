<#
.SYNOPSIS
  Verifies a SA Chat backup directory's manifest SHA-256 checksums, sizes, and optional disposable Postgres restore drill.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BackupDir,
    [switch]$RestoreDrill
)

$ErrorActionPreference = "Stop"

$manifestPath = Join-Path $BackupDir "manifest.json"
if (-not (Test-Path $manifestPath)) {
    throw "Missing manifest.json in $BackupDir"
}

$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
if ($manifest.status -ne "complete") {
    throw "Backup $($manifest.backup_id) is not marked complete (status=$($manifest.status))"
}

foreach ($art in $manifest.artifacts) {
    $filePath = Join-Path $BackupDir $art.name
    if (-not (Test-Path $filePath)) {
        throw "Missing artifact $($art.name)"
    }
    $actualSize = (Get-Item $filePath).Length
    if ($actualSize -ne [int64]$art.size_bytes) {
        throw "Size mismatch for $($art.name): expected $($art.size_bytes), got $actualSize"
    }
    $actualHash = (Get-FileHash -Path $filePath -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne $art.sha256) {
        throw "SHA-256 mismatch for $($art.name)"
    }
    Write-Host "[PASS] Verified $($art.name) ($actualSize bytes, SHA-256 ok)"
}

if ($RestoreDrill) {
    $drillDb = "sa_chat_restore_drill"
    $dumpPath = Join-Path $BackupDir "sa_chat.pgdump"
    Write-Host "Running disposable PostgreSQL restore drill into $drillDb ..."
    docker exec sachat-postgres-1 psql -U sa_chat -d postgres -c "DROP DATABASE IF EXISTS $drillDb;" | Out-Null
    docker exec sachat-postgres-1 psql -U sa_chat -d postgres -c "CREATE DATABASE $drillDb;" | Out-Null
    try {
        $proc = Start-Process -FilePath "docker" -ArgumentList @("exec", "-i", "sachat-postgres-1", "pg_restore", "-U", "sa_chat", "-d", $drillDb, "--no-owner", "--no-acl") -NoNewWindow -Wait -PassThru -RedirectStandardInput $dumpPath
        if ($proc.ExitCode -ne 0) {
            throw "pg_restore drill failed with exit code $($proc.ExitCode)"
        }
        $ver = docker exec sachat-postgres-1 psql -U sa_chat -d $drillDb -tAc "SELECT version_num FROM alembic_version;"
        if (-not $ver) {
            throw "Restored database missing alembic_version"
        }
        Write-Host "[PASS] Disposable restore drill succeeded (alembic_version=$($ver.Trim()))"
    } finally {
        docker exec sachat-postgres-1 psql -U sa_chat -d postgres -c "DROP DATABASE IF EXISTS $drillDb;" | Out-Null
    }
}
