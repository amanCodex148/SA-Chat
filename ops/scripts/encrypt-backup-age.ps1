<#
.SYNOPSIS
  Encrypts a verified SA Chat production backup generation using asymmetric `age` encryption
  and copies ONLY encrypted (.age) artifacts + SHA-256 manifest to the target directory.
  NEVER stores or accepts private age identity keys. NEVER overwrites an existing completed generation.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)]
    [string]$SourceBackupDir,
    [Parameter(Mandatory = $true)]
    [string]$AgeRecipient,
    [string]$TargetRoot = "I:\Server Storage\SA-Chat-Backups\sachat-prod"
)

$ErrorActionPreference = "Stop"

if ($AgeRecipient -notmatch '^age1(?:[0-9a-z]{58}|pq1[0-9a-z]{100,})$') {
    throw "Invalid age public recipient key format. Provide ONLY the public recipient string starting with 'age1' or 'age1pq1' (never a private AGE-SECRET-KEY)."
}
if (-not (Get-Command age -ErrorAction SilentlyContinue)) {
    throw "'age' CLI is not installed or not in PATH."
}
$manifestPath = Join-Path $SourceBackupDir "manifest.json"
if (-not (Test-Path $manifestPath)) {
    throw "Missing manifest.json in $SourceBackupDir"
}
$manifest = Get-Content $manifestPath -Raw | ConvertFrom-Json
if ($manifest.status -ne "complete") {
    throw "Source backup $($manifest.backup_id) is not marked complete (status=$($manifest.status))."
}

$backupId = [string]$manifest.backup_id
if ([string]::IsNullOrWhiteSpace($backupId)) {
    throw "manifest.json is missing backup_id."
}
if (-not (Test-Path $TargetRoot)) {
    New-Item -ItemType Directory -Path $TargetRoot -Force | Out-Null
}
$destDir = Join-Path $TargetRoot $backupId
if (Test-Path $destDir) {
    throw "Destination generation $destDir already exists. Refusing to overwrite an existing encrypted backup."
}

$stageDir = Join-Path $TargetRoot (".staging-$backupId-" + [Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null
$encryptedArtifacts = @()

try {
    foreach ($art in $manifest.artifacts) {
        $srcFile = Join-Path $SourceBackupDir $art.name
        if (-not (Test-Path $srcFile)) {
            throw "Missing source artifact $($art.name)"
        }
        $actualSrcHash = (Get-FileHash -Path $srcFile -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualSrcHash -ne $art.sha256) {
            throw "Source SHA-256 mismatch for $($art.name); refusing to encrypt corrupted artifact."
        }
        $encName = "$($art.name).age"
        $encPath = Join-Path $stageDir $encName
        & age -r $AgeRecipient -o $encPath $srcFile
        if ($LASTEXITCODE -ne 0 -or -not (Test-Path $encPath) -or (Get-Item $encPath).Length -le 0) {
            throw "age encryption failed for $($art.name) (exit $LASTEXITCODE)"
        }
        $encItem = Get-Item $encPath
        $encHash = (Get-FileHash -Path $encPath -Algorithm SHA256).Hash.ToLowerInvariant()
        $encryptedArtifacts += [ordered]@{
            name = $encName
            plaintext_name = $art.name
            plaintext_size_bytes = [int64]$art.size_bytes
            plaintext_sha256 = $art.sha256
            encrypted_size_bytes = [int64]$encItem.Length
            encrypted_sha256 = $encHash
        }
    }

    # Also encrypt manifest.json itself (no plaintext metadata left alongside encrypted artifacts).
    $encManifestPath = Join-Path $stageDir "manifest.json.age"
    & age -r $AgeRecipient -o $encManifestPath $manifestPath
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path $encManifestPath)) {
        throw "age encryption failed for manifest.json (exit $LASTEXITCODE)"
    }
    $emItem = Get-Item $encManifestPath
    $encryptedArtifacts += [ordered]@{
        name = "manifest.json.age"
        plaintext_name = "manifest.json"
        plaintext_size_bytes = [int64](Get-Item $manifestPath).Length
        plaintext_sha256 = (Get-FileHash -Path $manifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
        encrypted_size_bytes = [int64]$emItem.Length
        encrypted_sha256 = (Get-FileHash -Path $encManifestPath -Algorithm SHA256).Hash.ToLowerInvariant()
    }

    $encManifest = [ordered]@{
        backup_id = $backupId
        project_name = $manifest.project_name
        environment = $manifest.environment
        encrypted_at_utc = (Get-Date).ToUniversalTime().ToString("o")
        encryption = "age-v1-asymmetric"
        status = "complete"
        artifacts = $encryptedArtifacts
    }
    $encManifestOut = Join-Path $stageDir "encrypted_manifest.json"
    ($encManifest | ConvertTo-Json -Depth 5) | Set-Content -Path $encManifestOut -Encoding UTF8

    # Re-verify every encrypted file size & SHA-256 before atomic rename into final generation dir.
    foreach ($ea in $encryptedArtifacts) {
        $p = Join-Path $stageDir $ea.name
        if ((Get-Item $p).Length -ne [int64]$ea.encrypted_size_bytes) {
            throw "Encrypted size verification failed for $($ea.name)"
        }
        $h = (Get-FileHash -Path $p -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($h -ne $ea.encrypted_sha256) {
            throw "Encrypted SHA-256 verification failed for $($ea.name)"
        }
    }

    Rename-Item -Path $stageDir -NewName $backupId
    Write-Host "[PASS] Encrypted backup generation $backupId written and verified at $destDir ($($encryptedArtifacts.Count) .age files)"
} catch {
    Write-Error "Encrypted backup replication FAILED for ${backupId}: $($_.Exception.Message)"
    if (Test-Path $stageDir) {
        "INCOMPLETE at $((Get-Date).ToUniversalTime().ToString('o')): $($_.Exception.Message)" | Set-Content -Path (Join-Path $stageDir "INCOMPLETE.txt") -Encoding UTF8
    }
    throw
}
