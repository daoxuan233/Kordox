[CmdletBinding()]
param([string]$Exe)
$ErrorActionPreference = 'Stop'
if (!$Exe) { $Exe = Join-Path $PSScriptRoot '../target/debug/arrangement-studio.exe' }
if (Get-Process -Name arrangement-studio -ErrorAction SilentlyContinue) {
    throw 'Close the existing Arrangement Studio instance before measuring.'
}
$app = Start-Process -FilePath (Resolve-Path -LiteralPath $Exe).Path -WindowStyle Hidden -PassThru
try {
    Start-Sleep -Seconds 60
    if ($app.HasExited) { throw 'Application did not survive the idle interval' }
    $procs = @(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate)
    $tree = @([long]$app.Id)
    do {
        $new = @($procs | Where-Object {
            $_.ParentProcessId -in $tree -and $_.ProcessId -notin $tree -and
            $_.CreationDate -ge $app.StartTime.AddSeconds(-1)
        } | Select-Object -ExpandProperty ProcessId)
        $tree += $new
    } while ($new.Count)
    $web = @($procs | Where-Object { $_.ProcessId -in $tree -and $_.Name -eq 'msedgewebview2.exe' })
    if (!$web.Count) { throw 'No related WebView2 processes; cannot measure D-08' }
    $counters = @(Get-CimInstance Win32_PerfRawData_PerfProc_Process -Property IDProcess,WorkingSetPrivate)
    [long]$total = 0
    foreach ($id in (@($app.Id) + @($web.ProcessId))) {
        $row = @($counters | Where-Object IDProcess -eq $id)
        if ($row.Count -ne 1 -or $row[0].WorkingSetPrivate -le 0) { throw "Missing private working set for PID $id" }
        [long]$bytes = $row[0].WorkingSetPrivate
        if ($id -eq $app.Id) { $main = $bytes }
        $total += $bytes
        "pid=$id private_ws_bytes=$bytes"
    }
    "main_bytes=$main main_MB=$($main / 1e6) main_MiB=$($main / 1MB)"
    "tree_bytes=$total tree_MB=$($total / 1e6) tree_MiB=$($total / 1MB) webview_count=$($web.Count)"
    if ($total -ge 150000000) { exit 1 }
} finally {
    if (!$app.HasExited) { $app.Kill(); $app.WaitForExit() }
    $app.Dispose()
}
