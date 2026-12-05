[CmdletBinding()]
param([string]$DbPath)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$oldModules = $env:PSModulePath
if ($PSVersionTable.PSEdition -eq 'Core') {
    try {
        Remove-Item Env:PSModulePath -ErrorAction SilentlyContinue
        $arguments = @()
        if ($DbPath) { $arguments = @('-DbPath',$DbPath) }
        & "$env:SystemRoot/System32/WindowsPowerShell/v1.0/powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath @arguments
        $code = $LASTEXITCODE
    } finally { $env:PSModulePath = $oldModules }
    exit $code
}
$runId = [guid]::NewGuid()
$failed = [Collections.Generic.List[string]]::new()
function Gate([string]$Name,[scriptblock]$Command) {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    Write-Host ">>> $Name"
    try {
        $global:LASTEXITCODE = 0
        # Route native stdout through the host so Start-Transcript actually
        # archives the test summaries and tauri info, not just gate exit codes.
        & $Command | Out-Host
        $code = $LASTEXITCODE
    } catch {
        Write-Host $_
        $code = 1
    }
    Write-Host "GATE exit=$code seconds=$([math]::Round($timer.Elapsed.TotalSeconds,1)) $Name"
    if ($code -ne 0) { $failed.Add($Name) }
}
function TestWorkers {
    Get-CimInstance Win32_Process | Where-Object {
        $_.Name -in 'fake-cli.exe','arrangement-studio.exe' -or
        ($_.ExecutablePath -and $_.ExecutablePath.StartsWith("$root\target\",[StringComparison]::OrdinalIgnoreCase)) -or
        ($_.Name -eq 'node.exe' -and $_.CommandLine -like "*$root*" -and $_.CommandLine -match 'vitest|tinypool|vite\\bin')
    } | ForEach-Object { "$($_.ProcessId):$($_.CreationDate.Ticks):$($_.Name)" }
}
$log = Join-Path ([IO.Path]::GetTempPath()) "be09-verify-$([guid]::NewGuid()).log"
Push-Location $root
Start-Transcript -Path $log | Out-Null
try {
    $before = @(TestWorkers)
    if (!(Test-Path -LiteralPath 'node_modules/.bin/tauri.cmd')) {
        Gate 'npm ci' { npm.cmd ci }
    }
    Gate 'cargo fmt --all -- --check' { cargo fmt --all -- --check }
    Gate 'cargo clippy --locked --workspace --all-targets -- -D warnings' { cargo clippy --locked --workspace --all-targets -- -D warnings }
    Gate 'cargo test --locked --workspace' { cargo test --locked --workspace }
    Gate 'npm run typecheck' { npm.cmd run typecheck }
    Gate 'npm run lint' { npm.cmd run lint }
    Gate 'npx vitest run' { npx.cmd vitest run }
    Gate 'node scripts/fe-lint-tokens.mjs' { node scripts/fe-lint-tokens.mjs }
    Gate 'npm run build' { npm.cmd run build }
    Gate 'npm run assert:no-mock' { npm.cmd run assert:no-mock }
    Gate 'feature desktop E2E + independent zombie & populated DB audit' {
        powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot/zombie-check.ps1" -RunId $runId
    }
    Gate 'npm run tauri build -- --debug' { npm.cmd run tauri build -- --debug }
    Gate 'audit-u01.ps1' {
        if (!$DbPath) {
            $DbPath = "$env:APPDATA/com.arrangement.studio/arrangement.db"
            if (!(Test-Path -LiteralPath $DbPath)) {
                $DbPath = "$env:APPDATA/com.arrangement.be09.$($runId.ToString('N'))/arrangement.db"
            }
        }
        powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$PSScriptRoot/audit-u01.ps1" -DbPath $DbPath
    }
    Gate 'npm run tauri info' { npm.cmd run tauri info }
    Gate 'no listener on 1420 or new test workers' {
        $listeners = [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners()
        if (@($listeners | Where-Object Port -eq 1420).Count) { throw '1420 is listening; not terminating unrelated processes' }
        $left = @(TestWorkers | Where-Object { $_ -notin $before })
        if ($left.Count) { throw "Surviving processes: $left" }
        Write-Host 'LISTEN_1420=0 NEW_TEST_WORKERS=0'
    }
    "VERIFY_LOG=$log"
    if ($failed.Count) { "FAILED=$($failed -join '; ')"; exit 1 }
    'M1_VERIFY_EXIT=0'
    exit 0
} finally {
    $env:PSModulePath = $oldModules
    Stop-Transcript | Out-Null
    Pop-Location
}
