[CmdletBinding()]
param(
    [string]$DbPath,
    [string]$ConfigPath,
    [string]$ProjectRoot,
    [string]$ProjectStampPath,
    [switch]$SkipBuild,
    [switch]$RunReleaseChecks,
    [switch]$RunLiveCanary
)

$ErrorActionPreference = 'Stop'
$PSNativeCommandUseErrorActionPreference = $false
$root = Split-Path -Parent $PSScriptRoot
$logs = Join-Path $root 'docs/V1.0/verify-logs/M3-VER'
$null = New-Item -ItemType Directory -Force -Path $logs
$runId = [guid]::NewGuid()
$failures = [Collections.Generic.List[string]]::new()
$skipped = [Collections.Generic.List[string]]::new()
$artifacts = @{ Db = $DbPath; Exe = $null; Sha = $null }
$customConfig = $PSBoundParameters.ContainsKey('ConfigPath')
if (!$ConfigPath) { $ConfigPath = Join-Path $root 'config/model-aliases.json' }
if ($DbPath) { $artifacts.Db = (Resolve-Path -LiteralPath $DbPath).Path }
$ConfigPath = (Resolve-Path -LiteralPath $ConfigPath).Path
if ($ProjectRoot) { $ProjectRoot = (Resolve-Path -LiteralPath $ProjectRoot).Path }
if ($ProjectStampPath) { $ProjectStampPath = (Resolve-Path -LiteralPath $ProjectStampPath).Path }

foreach ($directory in 'node_modules', 'dist') {
    $item = Get-Item -LiteralPath (Join-Path $root $directory) -ErrorAction SilentlyContinue
    if ($item -and ($item.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw "$directory is a reparse point. Use an isolated dependency/build directory; shared caches are not safe for M3 verification."
    }
}

function Gate([string]$Name, [scriptblock]$Command, [switch]$Skip) {
    if ($Skip) {
        $skipped.Add($Name)
        Write-Host "GATE SKIP $Name"
        return
    }
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Write-Host ">>> $Name"
    try {
        $global:LASTEXITCODE = 0
        $ErrorActionPreference = 'Continue'
        & $Command 2>&1 | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord]) { $_.ToString() } else { $_ } } | Out-Host
        $code = $LASTEXITCODE
    } catch {
        Write-Host $_
        $code = 1
    }
    Write-Host "GATE exit=$code seconds=$([math]::Round($timer.Elapsed.TotalSeconds,1)) $Name"
    if ($code -ne 0) { $failures.Add($Name) }
}

function Assert-Quiescent {
    $workers = @(Get-CimInstance Win32_Process -Property Name,ProcessId,CommandLine -ErrorAction Stop | Where-Object {
        $_.Name -in 'arrangement-studio.exe','fake-cli.exe','vitest.exe' -or
        ($_.Name -eq 'node.exe' -and $_.CommandLine -match '(?i)[\\/](vitest(?:\.mjs|\.cjs|[\\/])|tinypool[\\/]|vite[\\/]bin[\\/])')
    })
    $listeners = @([Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() |
        Where-Object Port -eq 1420)
    Write-Host "LISTEN_1420=$($listeners.Count) WORKERS=$($workers.Count)"
    if ($workers.Count -or $listeners.Count) {
        $workers | Select-Object ProcessId,Name | Format-Table | Out-Host
        throw 'Close existing desktop/test instances before proceeding. No unrelated processes were terminated.'
    }
}

function Get-AuditDb {
    if ($artifacts.Db) { return $artifacts.Db }
    $packaged = "$env:APPDATA/com.arrangement.be09.$($runId.ToString('N'))/arrangement.db"
    if (Test-Path -LiteralPath $packaged) { return $packaged }
    throw 'No fresh desktop database. Supply -DbPath explicitly when using -SkipBuild.'
}

function Get-AuditConfig {
    if (!$customConfig -and !$artifacts.Db) {
        $fixture = Join-Path $root 'config/model-aliases.e2e.json'
        if (Test-Path -LiteralPath $fixture) { return $fixture }
    }
    $ConfigPath
}

function Get-TargetDir {
    $meta = cargo metadata --locked --no-deps --format-version 1 | ConvertFrom-Json
    if ($LASTEXITCODE -or !$meta.target_directory) { throw 'Could not resolve cargo target_directory.' }
    $meta.target_directory
}

function Assert-ReleaseExe {
    if (!$artifacts.Exe -or !$artifacts.Sha) { throw 'No verified Release build.' }
    if ((Get-FileHash -LiteralPath $artifacts.Exe -Algorithm SHA256).Hash -ne $artifacts.Sha) {
        throw 'Release executable changed after build.'
    }
    if ($env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS) {
        throw 'Unset WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS before measuring the packaged profile.'
    }
}

function Invoke-ReleaseChecks {
    Gate 'Release build: npm run tauri build -- --no-bundle' {
        if (!$SkipBuild) {
            npm.cmd run tauri build -- --no-bundle
            if ($LASTEXITCODE) { return }
        } else {
            Write-Host 'BUILD_REUSED=1 (provenance must be established separately)'
        }
        $artifacts.Exe = (Resolve-Path -ErrorAction Stop -LiteralPath "$(Get-TargetDir)/release/arrangement-studio.exe").Path
        $artifacts.Sha = (Get-FileHash -LiteralPath $artifacts.Exe -Algorithm SHA256).Hash
        Write-Host "RELEASE_EXE=$($artifacts.Exe) SHA256=$($artifacts.Sha)"
    }
    Gate 'Release V2: five 60s private-working-set samples < 150000000 B' {
        Assert-ReleaseExe
        Assert-Quiescent
        $dir = Join-Path $logs 'final-idle-v2'
        $started = [DateTime]::UtcNow
        & "$PSScriptRoot/measure-idle-matrix.ps1" -Exe $artifacts.Exe -Variants v2 -Rounds 5 -OutputDir $dir
        $data = Get-Content -LiteralPath (Join-Path $dir 'idle-matrix.json') -Raw | ConvertFrom-Json
        $rounds = @($data.results)
        $at60 = @($rounds | ForEach-Object { $_.samples | Where-Object targetSec -eq 60 })
        if ($data.mock -ne $false -or ([DateTime]$data.generatedAtUtc).ToUniversalTime() -lt $started -or
            $data.exeSha256 -ne $artifacts.Sha -or $data.thresholdBytes -ne 150000000 -or
            $rounds.Count -ne 5 -or @($rounds | Where-Object variant -ne 'v2').Count -or
            @($rounds.round | Select-Object -Unique).Count -ne 5 -or $at60.Count -ne 5 -or
            @($rounds | Where-Object { @($_.samples | Where-Object targetSec -eq 60).Count -ne 1 }).Count) {
            throw 'Invalid Release memory evidence.'
        }
        $passing = @($at60 | Where-Object { $_.workingSetPrivate -gt 0 -and $_.workingSetPrivate -lt 150000000 }).Count
        Write-Host "IDLE_60S_BYTES=$($at60.workingSetPrivate -join ',') WITHIN_LIMIT=$passing/5"
        if ($passing -ne 5) { throw 'Release memory budget exceeded.' }
    }
    Gate 'Release production profile: five cold starts, p50 < 2000 ms' {
        Assert-ReleaseExe
        Assert-Quiescent
        $previous = $env:ARR_WEBVIEW_PROFILE
        try {
            Remove-Item Env:ARR_WEBVIEW_PROFILE -ErrorAction SilentlyContinue
            $startupLog = Join-Path $logs 'startup.log'
            & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot/measure-startup.ps1" -Exe $artifacts.Exe 2>&1 |
                ForEach-Object ToString | Tee-Object -FilePath $startupLog
            if ($LASTEXITCODE) { return }
            $rows = @(Select-String -LiteralPath $startupLog -Pattern '^round=([1-5]) pid=\d+ ready_ms=(\d+) passive_bridge_recorded_ms=\d+$')
            $roundIds = @($rows | ForEach-Object { $_.Matches[0].Groups[1].Value } | Select-Object -Unique)
            if ($rows.Count -ne 5 -or $roundIds.Count -ne 5) { throw 'Expected five measured cold starts.' }
            $ready = @($rows | ForEach-Object { [long]$_.Matches[0].Groups[2].Value } | Sort-Object)
            if ($ready[2] -ge 2000) { throw "Cold-start budget exceeded: p50=$($ready[2])" }
        } finally {
            [Environment]::SetEnvironmentVariable('ARR_WEBVIEW_PROFILE', $previous)
        }
    }
}

Push-Location $root
Start-Transcript -Path (Join-Path $logs 'm3-verify.log') | Out-Null
try {
    Write-Host "RUN_ID=$runId SKIP_BUILD=$SkipBuild RUN_RELEASE_CHECKS=$RunReleaseChecks RUN_LIVE_CANARY=$RunLiveCanary"
    git rev-parse HEAD
    Assert-Quiescent
    if (!(Test-Path -LiteralPath 'node_modules/.bin/tauri.cmd')) {
        Gate 'npm ci' { npm.cmd ci }
    }
    Gate 'cargo fmt --all -- --check' { cargo fmt --all -- --check }
    Gate 'cargo clippy --locked --workspace --all-targets -- -D warnings' { cargo clippy --locked --workspace --all-targets -- -D warnings }
    Gate 'cargo test --locked --workspace' {
        $prev = $env:RUST_TEST_THREADS
        $env:RUST_TEST_THREADS = '2'
        try { cargo test --locked --workspace }
        finally { [Environment]::SetEnvironmentVariable('RUST_TEST_THREADS', $prev) }
    }
    Gate 'npm run typecheck' { npm.cmd run typecheck }
    Gate 'npm run lint' { npm.cmd run lint }
    Gate 'npx vitest run' { npx.cmd vitest run }
    Gate 'node scripts/fe-lint-tokens.mjs' { node scripts/fe-lint-tokens.mjs }
    Gate 'npm run build' -Skip:$SkipBuild { npm.cmd run build }
    Gate 'npm run assert:no-mock' { npm.cmd run assert:no-mock }
    Gate 'zombie-check.ps1 (packaged desktop, 20 cancels and 10 kills)' -Skip:$SkipBuild {
        Assert-Quiescent
        & powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot/zombie-check.ps1" -RunId $runId
    }
    Gate 'npm run tauri build -- --debug' -Skip:$SkipBuild { npm.cmd run tauri build -- --debug }
    Gate 'audit-u01.ps1' { & "$PSScriptRoot/audit-u01.ps1" -DbPath (Get-AuditDb) -ConfigPath (Get-AuditConfig) }
    Gate 'npm run tauri info' { npm.cmd run tauri info }
    Gate 'node scripts/fe-svg-lint.mjs' { node scripts/fe-svg-lint.mjs }
    Gate 'node scripts/fe-bundle-budget.mjs' {
        node scripts/fe-bundle-budget.mjs --json (Join-Path $logs 'bundle-budget.json')
    }
    Gate 'cargo test --locked -p arrangement-studio --test e2e_orch_suite (offline)' {
        cargo test --locked -p arrangement-studio --test e2e_orch_suite -- --nocapture
    }
    Gate 'cargo test --locked -p arrangement-studio --test telemetry_m2_tests' {
        cargo test --locked -p arrangement-studio --test telemetry_m2_tests -- --nocapture
    }
    Gate 'audit-m3.ps1' {
        $params = @{ DbPath = (Get-AuditDb); ConfigPath = (Get-AuditConfig) }
        if ($ProjectRoot) { $params.ProjectRoot = $ProjectRoot }
        if ($ProjectStampPath) { $params.ProjectStampPath = $ProjectStampPath }
        & "$PSScriptRoot/audit-m3.ps1" @params
    }
    if ($RunLiveCanary) {
        Gate 'live_codex_workspace_write_canary' {
            cargo test --locked --test live_codex_sandbox -- --ignored --nocapture
        }
    }
    if ($RunReleaseChecks) { Invoke-ReleaseChecks }
    Gate 'no listener on 1420 or surviving desktop/test workers' { Assert-Quiescent }
    Write-Host "SKIPPED=$($skipped.Count) FAILED=$($failures.Count) $($failures -join '; ')"
    if ($failures.Count) { Write-Host 'M3_VERIFY_EXIT=1'; exit 1 }
    if ($skipped.Count) { Write-Host 'M3_VERIFY_EXIT=0 (partial run; build gates skipped)'; exit 0 }
    Write-Host 'M3_VERIFY_EXIT=0'
    exit 0
} finally {
    Stop-Transcript | Out-Null
    Pop-Location
}
