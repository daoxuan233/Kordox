[CmdletBinding()]
param(
    [string]$Exe,
    [ValidateSet('v0', 'v1', 'v2', 'v3')]
    [string[]]$Variants = @('v0', 'v1', 'v2', 'v3'),
    [ValidateRange(1, 100)]
    [int]$Rounds = 5,
    [string]$OutputDir,
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
$times = @(15, 30, 45, 60, 90, 120)
$limit = 150000000
$variants = @($Variants | ForEach-Object { $_.ToLowerInvariant() } | Select-Object -Unique)
if (!$variants.Count -or $variants.Count -ne $Variants.Count) {
    throw 'Select one or more distinct variants.'
}
if (!$Exe) { $Exe = Join-Path $PSScriptRoot '../target/release/arrangement-studio.exe' }
if (!$OutputDir) {
    $OutputDir = Join-Path ([IO.Path]::GetTempPath()) ("arr-webview-idle-" + [Guid]::NewGuid().ToString('N'))
}
if (!$DryRun) { $Exe = (Resolve-Path -LiteralPath $Exe).Path }
$exeName = [IO.Path]::GetFileNameWithoutExtension($Exe)

function Assert-NoInstance {
    if (Get-Process -Name $exeName -ErrorAction SilentlyContinue) {
        throw "Close all $exeName processes before measuring."
    }
}

function Get-IdleSample($appId, $started, $processes, $counters, $targetSec, $elapsedSec) {
    $tree = [Collections.Generic.HashSet[long]]::new()
    [void]$tree.Add($appId)
    do {
        $changed = $false
        foreach ($process in $processes) {
            if ($process.CreationDate -ge $started.AddSeconds(-1) -and
                $tree.Contains($process.ParentProcessId) -and $tree.Add($process.ProcessId)) {
                $changed = $true
            }
        }
    } while ($changed)

    $selected = @($processes | Where-Object {
        $_.ProcessId -eq $appId -or
        ($_.Name -eq 'msedgewebview2.exe' -and $tree.Contains($_.ProcessId))
    } | Sort-Object ProcessId)
    if ($selected.Count -lt 2 -or $appId -notin $selected.ProcessId) {
        throw 'No related WebView2 tree; cannot measure D-08.'
    }

    $byRole = [ordered]@{ main = 0L; browser = 0L; 'gpu-process' = 0L; renderer = 0L; utility = 0L }
    $rows = @(foreach ($process in $selected) {
        $id = $process.ProcessId
        $role = if ($id -eq $appId) { 'main' }
            elseif ($process.CommandLine -match '(?:^|\s)"?--type="?([a-zA-Z0-9_-]+)') { $Matches[1] }
            elseif ($process.CommandLine) { 'browser' }
            else { throw "Missing WebView2 command line for PID $id." }
        $row = @($counters | Where-Object IDProcess -eq $id)
        if ($row.Count -ne 1 -or $row[0].WorkingSetPrivate -le 0) {
            throw "Missing private working set for PID $id."
        }
        $byRole[$role] += [long]$row[0].WorkingSetPrivate
        [pscustomobject]@{
            pid = $id
            parentPid = $process.ParentProcessId
            role = $role
            workingSetPrivate = [long]$row[0].WorkingSetPrivate
            privateBytes = [long]$row[0].PrivateBytes
        }
    })
    [pscustomobject]@{
        targetSec = $targetSec
        elapsedSec = $elapsedSec
        workingSetPrivate = [long]($rows | Measure-Object -Property workingSetPrivate -Sum).Sum
        privateBytes = [long]($rows | Measure-Object -Property privateBytes -Sum).Sum
        roles = $byRole
        processes = $rows
    }
}

function Invoke-DryRound {
    $now = Get-Date
    $processes = @(
        [pscustomobject]@{ ProcessId = 10; ParentProcessId = 1; Name = "$exeName.exe"; CreationDate = $now }
        [pscustomobject]@{ ProcessId = 11; ParentProcessId = 10; Name = 'msedgewebview2.exe'; CreationDate = $now; CommandLine = 'msedgewebview2.exe' }
        [pscustomobject]@{ ProcessId = 12; ParentProcessId = 11; Name = 'msedgewebview2.exe'; CreationDate = $now; CommandLine = 'msedgewebview2.exe --type=gpu-process' }
        [pscustomobject]@{ ProcessId = 13; ParentProcessId = 11; Name = 'msedgewebview2.exe'; CreationDate = $now; CommandLine = 'msedgewebview2.exe --type="renderer"' }
        [pscustomobject]@{ ProcessId = 14; ParentProcessId = 11; Name = 'msedgewebview2.exe'; CreationDate = $now; CommandLine = 'msedgewebview2.exe --type=utility' }
        [pscustomobject]@{ ProcessId = 15; ParentProcessId = 1; Name = 'msedgewebview2.exe'; CreationDate = $now; CommandLine = 'msedgewebview2.exe --type=renderer' }
    )
    $counters = @(10..15 | ForEach-Object {
        [pscustomobject]@{ IDProcess = $_; WorkingSetPrivate = $_ * 1000000; PrivateBytes = $_ * 2000000 }
    })
    foreach ($sec in $times) { Get-IdleSample 10 $now $processes $counters $sec $sec }
}

function Invoke-LiveRound($variant) {
    Assert-NoInstance
    $previous = [Environment]::GetEnvironmentVariable('ARR_WEBVIEW_PROFILE', 'Process')
    try {
        $env:ARR_WEBVIEW_PROFILE = $variant
        $app = Start-Process -FilePath $Exe -WindowStyle Hidden -PassThru
    } finally {
        [Environment]::SetEnvironmentVariable('ARR_WEBVIEW_PROFILE', $previous, 'Process')
    }
    try {
        $started = $app.StartTime
        $clock = [Diagnostics.Stopwatch]::StartNew()
        foreach ($sec in $times) {
            $remaining = $sec - $clock.Elapsed.TotalSeconds
            if ($remaining -gt 0) { Start-Sleep -Milliseconds ([int]($remaining * 1000)) }
            if ($app.HasExited) { throw "Application exited before the ${sec}s sample ($variant)." }
            $elapsed = $clock.Elapsed.TotalSeconds
            $processes = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate,CommandLine)
            $counters = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess,WorkingSetPrivate,PrivateBytes)
            if ($app.HasExited) { throw "Application exited during the ${sec}s sample ($variant)." }
            Get-IdleSample $app.Id $started $processes $counters $sec $elapsed
        }
    } finally {
        if (!$app.HasExited) { $app.Kill(); $app.WaitForExit() }
        $app.Dispose()
    }
}

function Get-Statistics([long[]]$values) {
    $sorted = @($values | Sort-Object)
    $n = $values.Count
    $mid = [int][Math]::Floor($n / 2)
    $median = if ($n % 2) { $sorted[$mid] } else { ($sorted[$mid - 1] + $sorted[$mid]) / 2 }
    $mean = ($values | Measure-Object -Average).Average
    $variance = ($values | ForEach-Object { [Math]::Pow($_ - $mean, 2) } | Measure-Object -Sum).Sum / $n
    [pscustomobject]@{ median = $median; max = $sorted[-1]; stddev = [Math]::Round([Math]::Sqrt($variance), 2) }
}

if (!$DryRun) { Assert-NoInstance }
$schedule = @(foreach ($variant in $variants) { for ($i = 1; $i -le $Rounds; $i++) {
    [pscustomobject]@{ variant = $variant; round = $i }
} })
$schedule = @($schedule | Get-Random -Count $schedule.Count)
$results = @(for ($i = 0; $i -lt $schedule.Count; $i++) {
    $run = $schedule[$i]
    if ($i -gt 0 -and !$DryRun) { Start-Sleep -Seconds 30 }
    $samples = if ($DryRun) { @(Invoke-DryRound) } else { @(Invoke-LiveRound $run.variant) }
    [pscustomobject]@{ variant = $run.variant; round = $run.round; samples = $samples }
})

$summary = @(foreach ($variant in $variants) {
    $at60 = @($results | Where-Object variant -eq $variant | ForEach-Object {
        $_.samples | Where-Object targetSec -eq 60
    })
    $byRole = [ordered]@{}
    $roles = @($at60 | ForEach-Object { $_.roles.Keys } | Sort-Object -Unique)
    foreach ($role in $roles) { $byRole[$role] = Get-Statistics @($at60 | ForEach-Object { [long]$_.roles[$role] }) }
    [pscustomobject]@{
        variant = $variant
        withinLimit = @($at60 | Where-Object workingSetPrivate -lt $limit).Count
        rounds = $at60.Count
        total = Get-Statistics $at60.workingSetPrivate
        roles = $byRole
    }
})

[void][IO.Directory]::CreateDirectory($OutputDir)
$jsonPath = Join-Path $OutputDir 'idle-matrix.json'
$mdPath = Join-Path $OutputDir 'idle-matrix.md'
[pscustomobject]@{
    generatedAtUtc = [DateTime]::UtcNow.ToString('o')
    mock = [bool]$DryRun
    exe = $Exe
    exeSha256 = if (!$DryRun) { (Get-FileHash -LiteralPath $Exe -Algorithm SHA256).Hash.ToLowerInvariant() } else { $null }
    thresholdBytes = $limit
    results = $results
    summary60s = $summary
} | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $jsonPath -Encoding UTF8
$hash = (Get-FileHash -LiteralPath $jsonPath -Algorithm SHA256).Hash.ToLowerInvariant()
$markdown = @(
    '# WebView2 idle matrix'
    ''
    "60 s private working set (bytes); limit: strictly below $limit. Population standard deviation."
    "JSON SHA-256: $hash"
    ''
    '| Variant | Role | Median | Max | Stddev | Rounds below limit |'
    '| --- | --- | ---: | ---: | ---: | ---: |'
)
if ($DryRun) { $markdown[0] += ' (mock data, not an acceptance measurement)' }
foreach ($row in $summary) {
    $markdown += "| $($row.variant) | total | $($row.total.median) | $($row.total.max) | $($row.total.stddev) | $($row.withinLimit)/$($row.rounds) |"
    foreach ($role in $row.roles.Keys) {
        $s = $row.roles[$role]
        $markdown += "| $($row.variant) | $role | $($s.median) | $($s.max) | $($s.stddev) | |"
    }
}
$markdown | Set-Content -LiteralPath $mdPath -Encoding UTF8
"$hash  idle-matrix.json" | Set-Content -LiteralPath (Join-Path $OutputDir 'idle-matrix.sha256') -Encoding ASCII
"JSON: $jsonPath"
"Markdown: $mdPath"
"SHA-256: $hash"
