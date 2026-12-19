#Requires -Version 5.1
<#
.SYNOPSIS
Build, extract and run the Windows B14-P3 acceptance package on the host.
.DESCRIPTION
NSIS extraction uses 7-Zip. MSI uses an administrative image. Neither changes an existing install.
Use -BundleOnly to check the unmodified release overlay without staging or running the WebView scenario.
#>
[CmdletBinding()]
param(
    [ValidateSet('nsis', 'msi')][string]$Bundle = 'nsis',
    [switch]$BundleOnly
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Run this script on a Windows desktop host.' }

function Assert-NativeSuccess([string]$Step) {
    if ($LASTEXITCODE -ne 0) { throw "$Step failed (exit $LASTEXITCODE)" }
}

function Remove-OwnedTree([string]$Path, [string]$Parent) {
    if (!(Test-Path -LiteralPath $Path)) { return }
    $item = Get-Item -LiteralPath $Path -Force
    $resolved = (Resolve-Path -LiteralPath $Path).ProviderPath.TrimEnd('\', '/')
    $parentPath = (Resolve-Path -LiteralPath $Parent).ProviderPath.TrimEnd('\', '/')
    if (!$item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
        (Split-Path -Parent $resolved).TrimEnd('\', '/') -ne $parentPath) {
        throw "Refusing to remove unexpected directory: $resolved"
    }
    Remove-Item -LiteralPath $resolved -Recurse -Force
    if (Test-Path -LiteralPath $resolved) { throw "Directory still exists: $resolved" }
}

function Get-RunProcesses {
    $prefix = $root.TrimEnd('\') + '\'
    $filter = "Name='Kordox.exe' OR Name='arrangement-studio.exe' OR Name='job-launcher.exe' OR " +
              "Name='fake-cli.exe' OR Name='kordox-ctx-mcp.exe' OR Name='msedgewebview2.exe'"
    Get-CimInstance Win32_Process -Filter $filter | Where-Object {
        ($_.ExecutablePath -and $_.ExecutablePath.StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase)) -or
        ($_.Name -eq 'msedgewebview2.exe' -and $_.CommandLine -and
            $_.CommandLine.IndexOf($localData, [StringComparison]::OrdinalIgnoreCase) -ge 0)
    }
}

function Wait-RunProcesses {
    $clock = [Diagnostics.Stopwatch]::StartNew()
    do {
        $left = @(Get-RunProcesses)
        if ($left.Count -eq 0) { return }
        Start-Sleep -Milliseconds 250
    } while ($clock.Elapsed.TotalSeconds -lt 10)
    $left
}

function Assert-NoZombies {
    $left = @(Wait-RunProcesses)
    if ($left.Count -eq 0) { return }
    Write-Host "ZOMBIES=$($left.Count) PIDS=$($left.ProcessId -join ',') (before forced cleanup)"
    foreach ($row in $left) {
        $process = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
        if ($process -and !$process.HasExited -and $process.Path -eq $row.ExecutablePath -and
            [Math]::Abs(($process.StartTime.ToUniversalTime() - $row.CreationDate.ToUniversalTime()).TotalMilliseconds) -lt 1) {
            $process.Kill()
            $null = $process.WaitForExit(3000)
        }
    }
    $remaining = @(Wait-RunProcesses)
    throw "Owned processes did not exit on their own; remaining after cleanup: $($remaining.Count)"
}

$repo = Split-Path -Parent $PSScriptRoot
$cli = Join-Path $repo 'node_modules/@tauri-apps/cli/tauri.js'
if (!(Test-Path -LiteralPath $cli -PathType Leaf)) { throw 'Run npm ci before this script.' }
if ($Bundle -eq 'nsis') {
    $sevenZip = (Get-Command 7z.exe -CommandType Application -ErrorAction SilentlyContinue).Source
    if (!$sevenZip) { $sevenZip = Join-Path $env:ProgramFiles '7-Zip/7z.exe' }
    if (!(Test-Path -LiteralPath $sevenZip -PathType Leaf)) {
        throw 'NSIS extraction requires 7-Zip (7z.exe). Alternatively, use -Bundle msi.'
    }
}

$runId = [guid]::NewGuid().ToString('N')
$name = "b14-p3-$runId"
$identifier = "com.arrangement.b14p3.r$runId"
$temp = [IO.Path]::GetTempPath()
$root = Join-Path $temp $name
$targetRoot = Join-Path $repo 'target'
$stage = Join-Path $targetRoot $name
$binaries = Join-Path $repo 'src-tauri/binaries'
$roaming = [Environment]::GetFolderPath('ApplicationData')
$local = [Environment]::GetFolderPath('LocalApplicationData')
if (!$roaming -or !$local) { throw 'Could not determine Windows application data folders.' }
$data = Join-Path $roaming $identifier
$localData = Join-Path $local $identifier
$releaseConfig = Join-Path $repo 'src-tauri/tauri.release.conf.json'
$keys = 'CARGO_TARGET_DIR', 'TAURI_CONFIG', 'ARR_B14_P3_ROOT', 'ARR_B14_P3_DATA', 'ARR_B14_P3_LOGS', 'ARR_B14_P3_APP'
$saved = @{}
foreach ($key in $keys) { $saved[$key] = [Environment]::GetEnvironmentVariable($key) }
$rootOwned = $false
$stageOwned = $false
$binariesOwned = $false
$staged = $null
$appAttempted = $false

Push-Location $repo
try {
    foreach ($dir in $root, $stage, $data, $localData) {
        if (Test-Path -LiteralPath $dir) { throw "Refusing to reuse $dir" }
    }
    $null = New-Item -ItemType Directory -Path $root
    $rootOwned = $true
    $null = [IO.Directory]::CreateDirectory($targetRoot)
    if ((Get-Item -LiteralPath $targetRoot -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) {
        throw 'Acceptance staging requires a plain workspace target directory.'
    }
    $null = [IO.Directory]::CreateDirectory($stage)
    $stageOwned = $true
    Remove-Item Env:TAURI_CONFIG -ErrorAction SilentlyContinue

    $rust = @(rustc -vV)
    Assert-NativeSuccess 'rustc -vV'
    $hostLine = [regex]::Match(($rust -join "`n"), '(?m)^host: ([a-z0-9_]+-pc-windows-[a-z0-9_]+)\r?$')
    if (!$hostLine.Success) { throw 'Expected a Windows Rust host target triple.' }
    $triple = $hostLine.Groups[1].Value
    $metadata = cargo metadata --locked --no-deps --format-version 1
    Assert-NativeSuccess 'cargo metadata'
    $cargoTarget = ($metadata | ConvertFrom-Json).target_directory
    cargo build --release --locked -p kordox-ctx-mcp --target $triple
    Assert-NativeSuccess 'build context MCP sidecar'

    if (!(Test-Path -LiteralPath $binaries)) {
        $null = New-Item -ItemType Directory -Path $binaries
        $binariesOwned = $true
    }
    $binDir = Get-Item -LiteralPath $binaries -Force
    if (!$binDir.PSIsContainer -or ($binDir.Attributes -band [IO.FileAttributes]::ReparsePoint)) {
        throw 'Sidecar staging requires a plain src-tauri/binaries directory.'
    }
    $source = Join-Path $cargoTarget "$triple/release/kordox-ctx-mcp.exe"
    $destination = Join-Path $binaries "kordox-ctx-mcp-$triple.exe"
    [IO.File]::Copy($source, $destination, $false)
    $staged = $destination

    $configPath = $releaseConfig
    $features = @()
    if (!$BundleOnly) {
        $env:ARR_B14_P3_ROOT = $root
        $env:ARR_B14_P3_DATA = $data
        $env:ARR_B14_P3_LOGS = Join-Path $localData 'logs'
        foreach ($dir in 'control', 'temp') {
            $null = New-Item -ItemType Directory -Path (Join-Path $root $dir)
        }
        cargo build --release --locked -p fake-cli --target $triple
        Assert-NativeSuccess 'build fake CLI'
        Copy-Item -LiteralPath (Join-Path $cargoTarget "$triple/release/fake-cli.exe") -Destination $root
        Copy-Item -LiteralPath 'config/model-aliases.e2e.json' -Destination (Join-Path $root 'aliases.json')
        npm.cmd run build
        Assert-NativeSuccess 'build the frontend'
        Copy-Item -LiteralPath 'dist' -Destination (Join-Path $root 'dist') -Recurse
        cargo test --locked -p arrangement-studio --features e2e-hooks --lib -- --ignored --exact e2e::stage_packaged_mcp_driver
        Assert-NativeSuccess 'stage the WebView scenario'
        $dist = Join-Path $root 'dist'
        if (!(Test-Path -LiteralPath (Join-Path $dist 'b14-p3.js'))) { throw 'Missing staged WebView driver.' }
        Copy-Item -LiteralPath $dist -Destination (Join-Path $stage 'dist') -Recurse

        # A Windows absolute frontendDist parses as a URL. Keep it relative
        # to src-tauri and leave the regular beforeBuildCommand untouched.
        $overlay = Get-Content -LiteralPath $releaseConfig -Raw -Encoding UTF8 | ConvertFrom-Json
        $overlay | Add-Member -NotePropertyName identifier -NotePropertyValue $identifier
        $overlay | Add-Member -NotePropertyName build -NotePropertyValue @{ frontendDist = "../target/$name/dist" }
        $configPath = Join-Path $root 'overlay.json'
        [IO.File]::WriteAllText($configPath, ($overlay | ConvertTo-Json -Depth 10))
        $features = @('--features', 'custom-protocol,e2e-hooks')
    }

    # A fresh target keeps stale installers and the instrumented binary out of the evidence.
    $env:CARGO_TARGET_DIR = Join-Path $stage 'cargo'
    node $cli build --target $triple --bundles $Bundle --config $configPath @features -- --locked
    Assert-NativeSuccess "build $Bundle installer"
    $bundleDir = Join-Path $env:CARGO_TARGET_DIR "$triple/release/bundle/$Bundle"
    [Environment]::SetEnvironmentVariable('CARGO_TARGET_DIR', $saved['CARGO_TARGET_DIR'])
    $ext = if ($Bundle -eq 'nsis') { 'exe' } else { 'msi' }
    $installers = @(Get-ChildItem -LiteralPath $bundleDir -File -Filter "*.$ext")
    if ($installers.Count -ne 1) { throw "Expected exactly one fresh $Bundle installer." }
    $installer = $installers[0].FullName
    Write-Host "INSTALLER=$installer SHA256=$((Get-FileHash -LiteralPath $installer).Hash)"

    $unpack = Join-Path $root 'install'
    if ($Bundle -eq 'nsis') {
        # NSIS keys by product name, so even a new identifier is not enough to
        # safely run the installer next to an existing Kordox installation.
        & $sevenZip x -y "-o$unpack" $installer | Out-Host
        Assert-NativeSuccess 'extract NSIS payload'
    } else {
        $extract = Start-Process -FilePath 'msiexec.exe' -ArgumentList @(
            '/a', "`"$installer`"", '/qn', '/norestart', "TARGETDIR=`"$unpack`""
        ) -Wait -PassThru -WindowStyle Hidden
        if ($extract.ExitCode -ne 0) { throw "Extract MSI payload failed (exit $($extract.ExitCode))" }
    }
    $apps = @(Get-ChildItem -LiteralPath $unpack -Recurse -File | Where-Object {
        $_.Name -in 'Kordox.exe', 'arrangement-studio.exe'
    })
    if ($apps.Count -ne 1) { throw 'Expected exactly one main executable in the extracted installer.' }
    $sidecar = Join-Path $apps[0].DirectoryName 'kordox-ctx-mcp.exe'
    if (!(Test-Path -LiteralPath $sidecar -PathType Leaf)) { throw 'Missing bundled sibling sidecar.' }
    $hash = (Get-FileHash -LiteralPath $sidecar).Hash
    if ($hash -ne (Get-FileHash -LiteralPath $staged).Hash) { throw 'Bundled and staged sidecar hashes differ.' }
    Write-Host "INSTALL_DIR=$($apps[0].DirectoryName) SIDECAR_SHA256=$hash"

    if (!$BundleOnly) {
        $env:ARR_B14_P3_APP = $apps[0].FullName
        $appAttempted = $true
        cargo test --locked -p arrangement-studio --features e2e-hooks --test e2e_packaged_mcp -- --ignored --exact packaged_mcp_probe --nocapture
        Assert-NativeSuccess 'installed desktop MCP probe'
    }
} finally {
    $cleanupErrors = @()
    if ($appAttempted) {
        try { Assert-NoZombies } catch { $cleanupErrors += $_.Exception.Message }
        try { Remove-OwnedTree $data $roaming } catch { $cleanupErrors += $_.Exception.Message }
        try { Remove-OwnedTree $localData $local } catch { $cleanupErrors += $_.Exception.Message }
    }
    try {
        if ($staged) { Remove-Item -LiteralPath $staged -Force }
        if ($binariesOwned -and !(Get-ChildItem -LiteralPath $binaries -Force)) { [IO.Directory]::Delete($binaries) }
    } catch { $cleanupErrors += $_.Exception.Message }
    if ($stageOwned) {
        try { Remove-OwnedTree $stage $targetRoot } catch { $cleanupErrors += $_.Exception.Message }
    }
    if ($rootOwned) {
        try { Remove-OwnedTree $root $temp } catch { $cleanupErrors += $_.Exception.Message }
    }
    foreach ($key in $keys) { [Environment]::SetEnvironmentVariable($key, $saved[$key]) }
    Pop-Location
    if ($cleanupErrors.Count) { throw ($cleanupErrors -join "`n") }
}
if ($BundleOnly) {
    Write-Host 'BUNDLE_ONLY=1 (no runtime proof)'
} else {
    Write-Host "BUNDLE=$Bundle ZOMBIES=0 (extracted image, staged sidecar and isolated app data removed)"
}
