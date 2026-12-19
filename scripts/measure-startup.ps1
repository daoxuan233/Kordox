[CmdletBinding()]
param(
    [string]$Exe,
    [string]$LogDir = "$env:LOCALAPPDATA/com.arrangement.studio/logs",
    [string]$DbPath = "$env:APPDATA/com.arrangement.studio/arrangement.db",
    [string]$TransportId = "ssh"
)
$ErrorActionPreference = 'Stop'
if (!$Exe) { $Exe = Join-Path $PSScriptRoot '../target/debug/arrangement-studio.exe' }
$exePath = (Resolve-Path -LiteralPath $Exe).Path
$samples = @()
for ($round = 1; $round -le 5; $round++) {
    if (Get-Process -Name arrangement-studio -ErrorAction SilentlyContinue) {
        throw 'Close the existing Arrangement Studio instance before measuring.'
    }
    $offset = @{}
    Get-ChildItem -LiteralPath $LogDir -Filter 'arrangement-studio*.log' -ErrorAction SilentlyContinue |
        ForEach-Object { $offset[$_.FullName] = $_.Length }
    $app = Start-Process -FilePath $exePath -PassThru -WindowStyle Hidden
    try {
        $deadline = [datetime]::UtcNow.AddSeconds(30)
        do {
            if ($app.HasExited) { throw "App exited before ready: $($app.ExitCode)" }
            $ready = $null
            foreach ($log in (Get-ChildItem -LiteralPath $LogDir -Filter 'arrangement-studio*.log' -ErrorAction SilentlyContinue)) {
                $f = [IO.File]::Open($log.FullName, 'Open', 'Read', 'ReadWrite')
                try {
                    $f.Position = [long]$offset[$log.FullName]
                    $reader = [IO.StreamReader]::new($f)
                    if ($reader.ReadToEnd() -match 'app_mark_ready\s+ready_ms=(\d+)\b') {
                        $ready = [long]$Matches[1]
                        break
                    }
                } finally { $f.Dispose() }
            }
            if ($null -ne $ready) { break }
            Start-Sleep -Milliseconds 100
        } while ([datetime]::UtcNow -lt $deadline)
        if ($null -eq $ready) { throw 'No new app_mark_ready log entry within 30s' }
        $samples += $ready
        $epoch = ([DateTimeOffset]$app.StartTime).ToUnixTimeMilliseconds()
        # Compare only this launch's passive probe. Offline probes also produce
        # a row: the performance gate does not require a reachable remote node.
        $probe = @'
const { DatabaseSync } = require('node:sqlite');
const [file, epoch, transport] = process.argv.slice(2);
const db = new DatabaseSync(file, {readOnly:true, timeout:1000});
const q = db.prepare("SELECT probed_at FROM cli_probes WHERE executable=? AND live=0 AND probed_at>=? ORDER BY probed_at LIMIT 1");
const stop=Date.now()+35000;
let row;
while (!(row=q.get(transport, Number(epoch))) && Date.now()<stop) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,100);
db.close();
if (!row) process.exit(2);
console.log(row.probed_at-Number(epoch));
'@ | node - $DbPath $epoch $TransportId
        if ($LASTEXITCODE -ne 0 -or [long]$probe -lt 2000 -or [long]$probe -le $ready) {
            throw "Cannot establish delayed probe after ready: ready=$ready probe=$probe"
        }
        "round=$round pid=$($app.Id) ready_ms=$ready passive_probe_recorded_ms=$probe"
    } finally {
        if (!$app.HasExited) { $app.Kill(); $app.WaitForExit() }
        $app.Dispose()
        Start-Sleep -Seconds 1
    }
}
$sorted = @($samples | Sort-Object)
"p50_ms=$($sorted[2]) p95_ms=$($sorted[4]) (nearest-rank; fresh processes, OS cache not flushed)"
if ($sorted[2] -ge 2000) { exit 1 }
