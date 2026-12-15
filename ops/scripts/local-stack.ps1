[CmdletBinding()]
param(
    [ValidateSet("dev", "staging")]
    [string]$Mode = "dev",

    [ValidateSet("up", "stop", "restart", "status", "health", "logs", "backup", "trust-ca")]
    [string]$Action = "status",

    [int]$TailLines = 100
)

$ErrorActionPreference = "Stop"
$RepoRoot = (Resolve-Path (Join-Path $PSScriptRoot "..\..")).Path
Set-Location $RepoRoot

if ($Mode -eq "staging") {
    $ProjectName = "sachat-staging"
    $EnvFile = ".env.staging"
    $ComposeArgs = @("-p", $ProjectName, "--env-file", $EnvFile, "-f", "docker-compose.yml", "-f", "docker-compose.staging.yml")
    $HttpsUrl = "https://localhost:9443"
} else {
    $ProjectName = "sachat"
    $EnvFile = ".env"
    $ComposeArgs = @("-p", $ProjectName, "--env-file", $EnvFile, "-f", "docker-compose.yml", "-f", "docker-compose.dev.yml")
    $HttpsUrl = "https://localhost:8443"
}

if (-not (Test-Path $EnvFile)) {
    throw "Missing '$EnvFile' in $RepoRoot. Copy from the corresponding .example file and configure local secrets first."
}

function Invoke-Dc {
    param([string[]]$ExtraArgs)
    & docker compose @ComposeArgs @ExtraArgs
    if ($LASTEXITCODE -ne 0) {
        throw "docker compose $($ExtraArgs -join ' ') failed with exit code $LASTEXITCODE"
    }
}

function Test-LocalDiagnostics {
    Write-Host "=== [$Mode] Container Status ===" -ForegroundColor Cyan
    Invoke-Dc @("ps")

    Write-Host "`n=== [$Mode] Internal API Health & Readiness ===" -ForegroundColor Cyan
    Invoke-Dc @("exec", "-T", "api", "python", "-c", "import urllib.request; print('HEALTH=' + urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=5).read().decode()); print('READY=' + urllib.request.urlopen('http://127.0.0.1:8000/health/ready', timeout=5).read().decode())")

    Write-Host "`n=== [$Mode] Matrix Synapse Versions ===" -ForegroundColor Cyan
    Invoke-Dc @("exec", "-T", "synapse", "curl", "-fSs", "http://localhost:8008/_matrix/client/versions")
    Write-Host ""

    Write-Host "`n=== [$Mode] Caddy HTTPS Edge ($HttpsUrl) ===" -ForegroundColor Cyan
    $edgeCode = & curl.exe -sk -o NUL -w "%{http_code}" "$HttpsUrl/"
    $mxCode = & curl.exe -sk -o NUL -w "%{http_code}" "$HttpsUrl/_matrix/client/versions"
    Write-Host "EDGE_STATUS=$edgeCode MATRIX_PROXY_STATUS=$mxCode"
}

switch ($Action) {
    "up" {
        Write-Host "[$Mode] Validating Compose configuration..." -ForegroundColor Cyan
        Invoke-Dc @("config", "-q")
        Write-Host "[$Mode] Starting PostgreSQL and Redis..." -ForegroundColor Cyan
        Invoke-Dc @("up", "-d", "postgres", "matrix-postgres", "redis")
        Write-Host "[$Mode] Running Alembic migrations..." -ForegroundColor Cyan
        Invoke-Dc @("run", "--rm", "migrate")
        Write-Host "[$Mode] Starting full stack..." -ForegroundColor Cyan
        Invoke-Dc @("up", "-d")
        Test-LocalDiagnostics
        Write-Host "`n[$Mode] Ready at $HttpsUrl" -ForegroundColor Green
    }
    "stop" {
        Write-Host "[$Mode] Stopping containers (volumes preserved; never running down -v)..." -ForegroundColor Yellow
        Invoke-Dc @("stop")
    }
    "restart" {
        Write-Host "[$Mode] Safely restarting application services..." -ForegroundColor Cyan
        Invoke-Dc @("restart", "api", "web", "synapse", "caddy")
        for ($i = 0; $i -lt 15; $i++) {
            & docker compose @ComposeArgs exec -T api python -c "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8000/health/ready', timeout=3)" 2>$null
            if ($LASTEXITCODE -eq 0) { break }
            Start-Sleep -Seconds 2
        }
        Test-LocalDiagnostics
    }
    "status" {
        Invoke-Dc @("ps")
    }
    "health" {
        Test-LocalDiagnostics
    }
    "logs" {
        Invoke-Dc @("logs", "--tail=$TailLines", "api", "synapse", "caddy", "web")
    }
    "backup" {
        if ($Mode -eq "dev") {
            & powershell -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot "backup-sachat.ps1") -BackupRoot ".\backups"
        } else {
            Write-Host "[$Mode] Running staging PostgreSQL dump & isolated restore drill..." -ForegroundColor Cyan
            Invoke-Dc @("exec", "-T", "postgres", "pg_dump", "-U", "sa_chat", "-d", "sa_chat", "-Fc", "-f", "/tmp/staging_sa_chat.dump")
            Invoke-Dc @("exec", "-T", "postgres", "psql", "-U", "sa_chat", "-d", "postgres", "-c", "DROP DATABASE IF EXISTS sa_chat_restore_drill;")
            Invoke-Dc @("exec", "-T", "postgres", "psql", "-U", "sa_chat", "-d", "postgres", "-c", "CREATE DATABASE sa_chat_restore_drill;")
            Invoke-Dc @("exec", "-T", "postgres", "pg_restore", "-U", "sa_chat", "-d", "sa_chat_restore_drill", "--no-owner", "/tmp/staging_sa_chat.dump")
            Invoke-Dc @("exec", "-T", "postgres", "psql", "-U", "sa_chat", "-d", "sa_chat_restore_drill", "-t", "-A", "-c", "SELECT version_num FROM alembic_version;")
            Invoke-Dc @("exec", "-T", "postgres", "rm", "-f", "/tmp/staging_sa_chat.dump")
            Invoke-Dc @("exec", "-T", "postgres", "psql", "-U", "sa_chat", "-d", "postgres", "-c", "DROP DATABASE sa_chat_restore_drill;")
        }
    }
    "trust-ca" {
        $certOut = Join-Path $RepoRoot "ops\caddy\sa-chat-local-root.crt"
        Invoke-Dc @("cp", "caddy:/data/caddy/pki/authorities/local/root.crt", $certOut)
        Write-Host "Exported Caddy local root CA to $certOut" -ForegroundColor Green
        Write-Host "To trust in Windows CurrentUser Root store, run:"
        Write-Host "  Import-Certificate -FilePath `"$certOut`" -CertStoreLocation Cert:\CurrentUser\Root"
    }
}
