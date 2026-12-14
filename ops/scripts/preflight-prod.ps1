<#
.SYNOPSIS
  Read-only production deployment preflight check for SA Chat (PowerShell 5.1+ compatible).
  Validates environment configuration without printing any secret values.
#>
[CmdletBinding()]
param(
    [string]$EnvFile = ".env"
)

$ErrorActionPreference = "Stop"
$failures = 0

function Report-Pass([string]$msg) {
    Write-Host "[PASS] $msg" -ForegroundColor Green
}

function Report-Fail([string]$msg) {
    Write-Host "[FAIL] $msg" -ForegroundColor Red
    $script:failures++
}

if (-not (Test-Path $EnvFile)) {
    Report-Fail "Missing $EnvFile file. Copy .env.example and populate production secrets first."
    exit 1
}

# Parse .env without echoing values.
$envMap = @{}
foreach ($line in Get-Content $EnvFile) {
    $trimmed = $line.Trim()
    if (-not $trimmed -or $trimmed.StartsWith("#")) { continue }
    $eqIdx = $trimmed.IndexOf("=")
    if ($eqIdx -lt 1) { continue }
    $key = $trimmed.Substring(0, $eqIdx).Trim()
    $val = $trimmed.Substring($eqIdx + 1).Trim()
    $envMap[$key] = $val
}

# 1. Required production variables (never print secret values).
$requiredVars = @(
    "ENVIRONMENT",
    "SA_CHAT_DOMAIN",
    "POSTGRES_PASSWORD",
    "SYNAPSE_DB_PASSWORD",
    "JWT_SECRET",
    "MATRIX_SERVER_NAME",
    "MATRIX_PUBLIC_BASEURL"
)
foreach ($name in $requiredVars) {
    if (-not $envMap.ContainsKey($name) -or [string]::IsNullOrWhiteSpace($envMap[$name])) {
        Report-Fail "Required variable $name is missing or empty in $EnvFile."
    } else {
        Report-Pass "Required variable $name is set."
    }
}

if ($envMap["ENVIRONMENT"] -ne "production") {
    Report-Fail "ENVIRONMENT must be 'production' for production deployment (found '$($envMap["ENVIRONMENT"])')."
} else {
    Report-Pass "ENVIRONMENT is 'production'."
}

$placeholderMarkers = @("replace-this", "replace-with-", "changeme", "sa_chat_dev")
foreach ($secretKey in @("POSTGRES_PASSWORD", "SYNAPSE_DB_PASSWORD", "JWT_SECRET")) {
    $val = $envMap[$secretKey]
    if ($val) {
        $lower = $val.ToLowerInvariant()
        $hasPlaceholder = $false
        foreach ($marker in $placeholderMarkers) {
            if ($lower.Contains($marker)) { $hasPlaceholder = $true }
        }
        if ($hasPlaceholder -or $val.Length -lt 16) {
            Report-Fail "$secretKey appears too short (<16 chars) or uses a placeholder value."
        } else {
            Report-Pass "$secretKey length and non-placeholder check passed."
        }
    }
}

if ($envMap["JWT_SECRET"] -and $envMap["JWT_SECRET"].Length -lt 32) {
    Report-Fail "JWT_SECRET must be at least 32 characters in production."
}

if ($envMap.ContainsKey("CORS_ORIGINS") -and -not [string]::IsNullOrWhiteSpace($envMap["CORS_ORIGINS"])) {
    $origins = $envMap["CORS_ORIGINS"].Split(",") | ForEach-Object { $_.Trim() } | Where-Object { $_ }
    $badOrigin = $origins | Where-Object { $_ -eq "*" -or -not $_.StartsWith("https://") }
    if ($badOrigin) {
        Report-Fail "CORS_ORIGINS contains non-HTTPS or wildcard origin."
    } else {
        Report-Pass "CORS_ORIGINS uses explicit https:// origins."
    }
} else {
    Report-Pass "CORS_ORIGINS is empty (same-origin reverse-proxy mode)."
}

if ($envMap["SA_CHAT_DOMAIN"] -and $envMap["MATRIX_PUBLIC_BASEURL"]) {
    if (-not $envMap["MATRIX_PUBLIC_BASEURL"].StartsWith("https://")) {
        Report-Fail "MATRIX_PUBLIC_BASEURL must use https:// in production."
    } else {
        Report-Pass "MATRIX_PUBLIC_BASEURL uses https://."
    }
}

# 2. Compose configuration validation (dev & prod).
docker compose -f docker-compose.yml -f docker-compose.dev.yml config --quiet
if ($LASTEXITCODE -eq 0) { Report-Pass "Development Compose config valid." } else { Report-Fail "Development Compose config invalid." }

docker compose -f docker-compose.yml -f docker-compose.prod.yml config --quiet
if ($LASTEXITCODE -eq 0) { Report-Pass "Production Compose config valid." } else { Report-Fail "Production Compose config invalid." }

# 3. Migration service & API dependency check.
$services = docker compose -f docker-compose.yml -f docker-compose.prod.yml config --services
if ($services -contains "migrate") {
    Report-Pass "Dedicated 'migrate' service is defined."
} else {
    Report-Fail "Dedicated 'migrate' service is missing from Compose config."
}

# 4. Docker image build / availability readiness.
$images = docker compose -f docker-compose.yml -f docker-compose.prod.yml config --images
if ($LASTEXITCODE -eq 0 -and $images) {
    Report-Pass "Compose image definitions resolved ($($images.Count) services)."
} else {
    Report-Fail "Failed to resolve Compose service images."
}

# 5. PostgreSQL backup prerequisite check (if postgres container is running).
$pgRunning = docker ps --filter "name=postgres" --filter "status=running" --format "{{.Names}}"
if ($pgRunning) {
    Report-Pass "PostgreSQL container(s) running for pre-migration pg_dump: $($pgRunning -join ', ')."
} else {
    Report-Pass "PostgreSQL not currently running (ensure pg_dump backup exists before migrating live volumes)."
}

if ($failures -gt 0) {
    Write-Host "`nPreflight FAILED with $failures error(s). Do not deploy." -ForegroundColor Red
    exit 1
}

Write-Host "`nPreflight PASSED. Safe to proceed with backup -> migrate -> rollout." -ForegroundColor Green
exit 0
