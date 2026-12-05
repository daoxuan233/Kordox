[CmdletBinding()]
param(
    [ValidateRange(1,1000)][int]$Iterations = 20,
    [ValidateRange(1,1000)][int]$Kills = 10,
    [guid]$RunId = [guid]::NewGuid()
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSEdition -eq 'Core') {
    $modules = $env:PSModulePath
    try {
        Remove-Item Env:PSModulePath -ErrorAction SilentlyContinue
        & "$env:SystemRoot/System32/WindowsPowerShell/v1.0/powershell.exe" -NoProfile -ExecutionPolicy Bypass -File $PSCommandPath -Iterations $Iterations -Kills $Kills -RunId $RunId
        $exitCode = $LASTEXITCODE
    } finally { $env:PSModulePath = $modules }
    exit $exitCode
}
$repo = Split-Path -Parent $PSScriptRoot
$root = Join-Path ([IO.Path]::GetTempPath()) "be09-$RunId"
$identifier = "com.arrangement.be09.$($RunId.ToString('N'))"
$utf8 = New-Object Text.UTF8Encoding($false)
function Check([string]$Step) { if ($LASTEXITCODE -ne 0) { throw "$Step exit=$LASTEXITCODE" } }
$keys = 'ARR_BE09_ROOT','ARR_BE09_IDENTIFIER','ARR_BE09_KILLS','ARR_BE09_CANCELS'
$saved = @{}
foreach ($k in $keys) { $saved[$k] = [Environment]::GetEnvironmentVariable($k) }
$owned = $false
$completed = $false
Push-Location $repo
try {
    if (Test-Path -LiteralPath $root) { throw "Refusing to reuse $root" }
    foreach ($dir in $root,"$root/control","$root/one","$root/two") { $null = New-Item -ItemType Directory -Path $dir }
    $owned = $true
    $env:ARR_BE09_ROOT = $root
    $env:ARR_BE09_IDENTIFIER = $identifier
    $env:ARR_BE09_KILLS = "$Kills"
    $env:ARR_BE09_CANCELS = "$Iterations"
    $target = (cargo metadata --no-deps --format-version 1 | ConvertFrom-Json).target_directory
    Check 'cargo metadata'
    cargo build --locked -p fake-cli
    Check 'build fake-cli'
    Copy-Item -LiteralPath "$target/debug/fake-cli.exe" -Destination $root
    foreach ($name in 'one','two') {
        Copy-Item -LiteralPath 'src-tauri/tests/fixtures/streams/agy/1.5.16/reply.stdout.jsonl' -Destination "$root/$name/reply.jsonl"
    }
    git -C "$root/one" init --quiet -b fixture
    Check 'git init'
    git -C "$root/one" -c user.name=Fixture -c user.email=be09@example.invalid -c commit.gpgsign=false commit --quiet --allow-empty -m fixture
    Check 'git commit'
    [IO.File]::WriteAllText("$root/control/go.txt",'wait',$utf8)
    $cfg = Get-Content config/model-aliases.e2e.json -Raw -Encoding UTF8 | ConvertFrom-Json
    $cfg.executables.agy.command = "$root\fake-cli.exe"
    $cfg.runners.'mac-bridge'.command = "$root\fake-cli.exe"
    $cfg.runners.'mac-bridge'.scriptPath = "$root\bridge"
    $cfg.runners.'mac-bridge'.timeoutSec = 30
    [IO.File]::WriteAllText("$root/aliases.json",($cfg | ConvertTo-Json -Depth 30),$utf8)
    if (!(Test-Path -LiteralPath dist/index.html)) {
        npm.cmd run build
        Check 'frontend build'
    }
    Copy-Item -LiteralPath dist -Destination "$root/dist" -Recurse
    cargo test --locked -p arrangement-studio --features e2e-hooks --lib -- --ignored --exact e2e::stage_driver
    Check 'stage WebView driver'
    if (!(Test-Path -LiteralPath "$root/dist/be09.js")) { throw 'No staged WebView driver' }
    # FrontendDist tries URL before Directory: "C:\..." is a URL with
    # scheme "c", NOT an embedded asset directory. Use a relative build path.
    $stage = Join-Path $repo "target/be09-stage-$RunId"
    Copy-Item -LiteralPath "$root/dist" -Destination $stage -Recurse
    $overlay = @{identifier=$identifier; build=@{frontendDist="../target/be09-stage-$RunId";beforeBuildCommand=''}}
    [IO.File]::WriteAllText("$root/overlay.json",($overlay | ConvertTo-Json),$utf8)
    # Explicit target keeps the instrumented package out of the normal debug output.
    $triple = 'x86_64-pc-windows-msvc'
    npm.cmd run tauri build -- --debug --target $triple --features custom-protocol,e2e-hooks --no-bundle --config "$root/overlay.json"
    Check 'isolated desktop build'
    Copy-Item -LiteralPath "$target/$triple/debug/arrangement-studio.exe" -Destination $root
    "EVIDENCE_ROOT=$root"
    cargo test --locked -p arrangement-studio --features e2e-hooks --test e2e_desktop -- --ignored --exact desktop::packaged_app --nocapture
    Check 'packaged desktop acceptance'
    $db = "$env:APPDATA/$identifier/arrangement.db"
    if (!(Test-Path -LiteralPath $db)) { throw 'Packaged test produced no database' }
    $completed = $true
    & "$PSScriptRoot/audit-u01.ps1" -DbPath $db
    Check 'populated desktop U-01 audit'
} finally {
    foreach ($k in $keys) { [Environment]::SetEnvironmentVariable($k,$saved[$k]) }
    Pop-Location
    if ($owned) {
        $left = @(Get-CimInstance Win32_Process -Filter "Name='fake-cli.exe' OR Name='arrangement-studio.exe'" |
            Where-Object { $_.ExecutablePath -and (Split-Path -Parent $_.ExecutablePath) -eq $root })
        if ($left.Count) {
            # Record the failure BEFORE cleanup; never terminate a process by name alone.
            foreach ($row in $left) {
                $p = Get-Process -Id $row.ProcessId -ErrorAction SilentlyContinue
                if ($p -and $p.Path -eq $row.ExecutablePath) { $p.Kill(); $p.WaitForExit() }
            }
            throw "ZOMBIES=$($left.Count) pids=$($left.ProcessId -join ',') (pre-cleanup)"
        }
        if ($completed) { "kills=$Kills cancels=$Iterations ZOMBIES=0" }
    }
}
