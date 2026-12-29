param(
    [switch]$NoPause,
    [switch]$ValidateOnly
)

$ErrorActionPreference = 'Stop'

# The Arena checkout already has its local Mongo/Auth values in .env. Import
# only the verified evaluator settings from the ignored deployment profile so
# the standalone process uses the existing Ubuntu worker instead of a local
# Windows Docker worker.
$arenaRoot = Split-Path -Parent $PSScriptRoot
$workspaceRoot = Split-Path -Parent $arenaRoot
$deploymentRoot = Join-Path $workspaceRoot 'devcraft\deployment'
$profilePath = Join-Path $deploymentRoot 'env\arena.container.env'
$secretPath = Join-Path $deploymentRoot 'secrets\evaluator-worker-shared-secret.txt'

if (-not (Test-Path -LiteralPath $profilePath -PathType Leaf)) {
    throw "Verified Arena deployment profile is missing: $profilePath"
}
if (-not (Test-Path -LiteralPath $secretPath -PathType Leaf)) {
    throw "Existing evaluator worker shared-secret file is missing: $secretPath"
}
$sharedSecret = (Get-Content -LiteralPath $secretPath -Raw -ErrorAction Stop).Trim()
if ($sharedSecret.Length -lt 32 -or $sharedSecret.Length -gt 512) {
    throw 'The existing evaluator worker shared-secret file must contain 32-512 characters.'
}

$settings = @{}
foreach ($line in Get-Content -LiteralPath $profilePath) {
    if ([string]::IsNullOrWhiteSpace($line) -or $line.TrimStart().StartsWith('#')) { continue }
    $pair = $line -split '=', 2
    if ($pair.Count -eq 2) {
        $key = $pair[0].Trim()
        $value = $pair[1].Trim()
        if ($value.Length -ge 2 -and (($value.StartsWith("'") -and $value.EndsWith("'")) -or ($value.StartsWith('"') -and $value.EndsWith('"')))) {
            $value = $value.Substring(1, $value.Length - 2)
        }
        $settings[$key] = $value
    }
}

$runtimeDigest = [string]$settings['EVALUATOR_RUNTIME_DIGEST']
$workerUrl = [string]$settings['EVALUATOR_WORKER_URL']
if ($runtimeDigest -cnotmatch '^sha256:[0-9a-f]{64}$') {
    throw 'The existing evaluator runtime pin is missing or malformed.'
}
try { $parsedWorkerUrl = [Uri]$workerUrl } catch { throw 'The existing evaluator worker URL is malformed.' }
if ($parsedWorkerUrl.Scheme -ne 'https' -or $parsedWorkerUrl.UserInfo -or $parsedWorkerUrl.Query -or
    $parsedWorkerUrl.Fragment -or $parsedWorkerUrl.AbsolutePath -cne '/evaluate') {
    throw 'The existing evaluator worker URL must be HTTPS and end in /evaluate.'
}

$env:NODE_ENV = 'development'
$env:EVALUATOR_MODE = 'docker'
$env:EVALUATOR_RUNTIME_DIGEST = $runtimeDigest
$env:EVALUATOR_WORKER_URL = $workerUrl
$env:EVALUATOR_WORKER_SHARED_SECRET_FILE = $secretPath

Write-Host 'Starting Debug Arena with the existing Ubuntu rootless evaluator worker.' -ForegroundColor Cyan
Write-Host 'Evaluator runtime pin, worker URL and shared-secret path were loaded from the ignored deployment profile.' -ForegroundColor DarkGray

if ($ValidateOnly) {
    Write-Host 'Arena evaluator configuration is valid.' -ForegroundColor Green
    exit 0
}

Push-Location $arenaRoot
try {
    & npm.cmd run dev
    $exitCode = $LASTEXITCODE
} finally {
    Pop-Location
}

if (-not $NoPause) {
    Read-Host 'Press Enter to close'
}
exit $exitCode
