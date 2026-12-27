<#
.SYNOPSIS
  Verifies a SA Chat backup directory's manifest SHA-256 checksums, sizes, archive readability,
  and optional disposable PostgreSQL restore drills.
  Requires explicit -ProjectName (sachat for legacy, sachat-prod with -Prod for production).
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$BackupDir,
    [string]$ProjectName = $(if ($env:SA_CHAT_COMPOSE_PROJECT) { $env:SA_CHAT_COMPOSE_PROJECT } else { "" }),
    [switch]$Prod,
    [switch]$RestoreDrill
)

$ErrorActionPreference = "Stop"

if ($Prod) {
    if ([string]::IsNullOrWhiteSpace($ProjectName)) {
        throw "Production verification requires explicit -ProjectName sachat-prod."
    }
    if ($ProjectName -eq "sachat" -or $ProjectName -eq "sachat-staging") {
        throw "Refusing to verify -Prod backup against non-production project '$ProjectName'."
    }
    $composeArgs = @("-p", $ProjectName, "--env-file", ".env.prod", "-f", "docker-compose.prod.yml")
    $envProdMap = @{}
    if (Test-Path ".env.prod") {
        Get-Content ".env.prod" | ForEach-Object {
            if ($_ -match '^\s*(SYNAPSE_DB_USER)\s*=\s*(.+?)\s*$') {
                $envProdMap[$matches[1]] = $matches[2].Trim('"', "'")
            }
        }
    }
    $synapseDbUser = if ($env:SYNAPSE_DB_USER) { $env:SYNAPSE_DB_USER } elseif ($envProdMap.ContainsKey("SYNAPSE_DB_USER")) { $envProdMap["SYNAPSE_DB_USER"] } else { "synapse_prod" }
} else {
    if ([string]::IsNullOrWhiteSpace($ProjectName)) {
        throw "Legacy verification requires explicit -ProjectName sachat."
    }
    if ($ProjectName -eq "sachat-prod") {
        throw "Refusing to verify legacy backup against production project 'sachat-prod'; pass -Prod."
    }
    $composeArgs = @("-p", $ProjectName, "-f", "docker-compose.yml", "-f", "docker-compose.dev.yml")
    $synapseDbUser = "synapse"
}

$manifestPath = Join-Path $BackupDir "manifest.json"
if (-not (Test-Path $manifestPath)) {
    throw "Missing manifest.json in $BackupDir"
}

$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
if ($manifest.status -ne "complete") {
    throw "Backup $($manifest.backup_id) is not marked complete (status=$($manifest.status))"
}
if ($manifest.project_name -and $manifest.project_name -ne $ProjectName) {
    throw "Manifest project_name '$($manifest.project_name)' does not match requested -ProjectName '$ProjectName'."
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
    if ($art.kind -eq "volume_tar_gz" -or $art.kind -eq "non_secret_config") {
        tar -tzf $filePath | Out-Null
        if ($LASTEXITCODE -ne 0) {
            throw "Archive readability check failed for $($art.name)"
        }
    }
    Write-Host "[PASS] Verified $($art.name) ($actualSize bytes, SHA-256 ok)"
}

if ($RestoreDrill) {
    $synapseDump = Join-Path $BackupDir "synapse.pgdump"
    if (Test-Path $synapseDump) {
        $synapseDrillDb = "synapse_restore_drill"
        Write-Host "Running disposable Synapse PostgreSQL restore drill into $synapseDrillDb (project=$ProjectName) ..."
        docker compose @composeArgs exec -T matrix-postgres psql -U $synapseDbUser -d postgres -c "DROP DATABASE IF EXISTS $synapseDrillDb;" | Out-Null
        docker compose @composeArgs exec -T matrix-postgres psql -U $synapseDbUser -d postgres -c "CREATE DATABASE $synapseDrillDb;" | Out-Null
        try {
            $proc = Start-Process -FilePath "docker" -ArgumentList (@("compose") + $composeArgs + @("exec", "-T", "matrix-postgres", "pg_restore", "-U", $synapseDbUser, "-d", $synapseDrillDb, "--no-owner", "--no-acl")) -NoNewWindow -Wait -PassThru -RedirectStandardInput $synapseDump
            if ($proc.ExitCode -ne 0) {
                throw "Synapse pg_restore drill failed with exit code $($proc.ExitCode)"
            }
            $userCount = docker compose @composeArgs exec -T matrix-postgres psql -U $synapseDbUser -d $synapseDrillDb -tAc "SELECT count(*) FROM users;"
            if ($LASTEXITCODE -ne 0 -or -not $userCount) {
                throw "Restored Synapse database missing readable users table"
            }
            Write-Host "[PASS] Disposable Synapse restore drill succeeded (users=$($userCount.Trim()))"
        } finally {
            docker compose @composeArgs exec -T matrix-postgres psql -U $synapseDbUser -d postgres -c "DROP DATABASE IF EXISTS $synapseDrillDb;" | Out-Null
        }
    } else {
        Write-Warning "synapse.pgdump not found in $BackupDir; skipping Synapse restore drill."
    }

    if (-not $Prod) {
        $dumpPath = Join-Path $BackupDir "sa_chat.pgdump"
        if (Test-Path $dumpPath) {
            $drillDb = "sa_chat_restore_drill"
            Write-Host "Running disposable legacy sa_chat PostgreSQL restore drill into $drillDb ..."
            docker compose @composeArgs exec -T postgres psql -U sa_chat -d postgres -c "DROP DATABASE IF EXISTS $drillDb;" | Out-Null
            docker compose @composeArgs exec -T postgres psql -U sa_chat -d postgres -c "CREATE DATABASE $drillDb;" | Out-Null
            try {
                $proc = Start-Process -FilePath "docker" -ArgumentList (@("compose") + $composeArgs + @("exec", "-T", "postgres", "pg_restore", "-U", "sa_chat", "-d", $drillDb, "--no-owner", "--no-acl")) -NoNewWindow -Wait -PassThru -RedirectStandardInput $dumpPath
                if ($proc.ExitCode -ne 0) {
                    throw "sa_chat pg_restore drill failed with exit code $($proc.ExitCode)"
                }
                $ver = docker compose @composeArgs exec -T postgres psql -U sa_chat -d $drillDb -tAc "SELECT version_num FROM alembic_version;"
                if (-not $ver) {
                    throw "Restored database missing alembic_version"
                }
                Write-Host "[PASS] Disposable legacy sa_chat restore drill succeeded (alembic_version=$($ver.Trim()))"
            } finally {
                docker compose @composeArgs exec -T postgres psql -U sa_chat -d postgres -c "DROP DATABASE IF EXISTS $drillDb;" | Out-Null
            }
        }
    }
}
