<#
.SYNOPSIS
  Edge headless screenshot matrix for Arrangement Studio (FE-01 / FA-04 / FA-05 / FE-10).

.DESCRIPTION
  For every combination of Stage x Theme x Width (x Sidebar x Drawer) this script:
    1. polls the page with `--dump-dom` (fresh temporary profile, --virtual-time-budget) until the
       app marks `data-screen-ready="true"` (boot finished + app_mark_ready reported + bundled fonts
       probed). The budget doubles on every retry (up to -MaxAttempts);
    2. captures `--screenshot` with the same budget into -OutDir;
    3. records url, viewport, readiness, <html data-theme> seen in the DOM, the app's diagnostic
       attributes (data-first-paint / data-first-paint-via / data-fonts), PNG size and SHA-256
       in <OutDir>/manifest.json.

  Readiness under --virtual-time-budget: virtual time fast-forwards whenever the page is idle (it only
  pauses while network fetches are pending), but requestAnimationFrame waits for a real vsync. A page
  that gates readiness on rAF alone can therefore run out of budget before its first frame, and a
  bigger budget does not help (FE-01 VER-FE: 4/8 pages stuck at data-first-paint="pending"). The app
  schedules a setTimeout fallback next to rAF (data-first-paint-via = raf | timeout) and bounds the
  font probe with a timeout (data-fonts = timeout instead of hanging), so the marker always settles.
  A probe that settled with data-fonts="timeout" is retried like a page that is not ready, and
  -Strict additionally requires data-fonts="loaded" (bundled IBM Plex fonts, FA-05) whenever the page
  exposes that attribute.
  -FirstFrame additionally captures each theme once WITHOUT a virtual time budget (as early as Edge
  allows) to show that the inline boot script in index.html applied the theme before React mounted
  (FA-04: first frame theme == persisted / requested theme).

  Every Edge run uses a brand-new temporary --user-data-dir, so localStorage is empty and the theme
  comes only from the `?theme=` query parameter (or the default).

  Start the dev server with the IPC mock first (strict port 1420):   npm run dev:mock

  This file is ASCII-only on purpose: Windows PowerShell 5.1 reads BOM-less scripts using the ANSI
  code page.

.PARAMETER BaseUrl
  Page to capture. Default http://localhost:1420/ (Vite dev server, `npm run dev:mock`).
.PARAMETER OutDir
  Output directory (created if missing). Relative paths are resolved against the current directory.
.PARAMETER Edge
  Path to msedge.exe.
.PARAMETER Widths
  Viewport widths. Accepts `-Widths 1100,1440` and also a single comma separated string.
  Heights: 1100->760, 1440->900, 1920->1080, 2560->1440, otherwise width*10/16 (or -Height).
.PARAMETER Themes
  dark | light | system (comma separated).
.PARAMETER Stages
  Mock stages (?stage=), e.g. chat,empty,running,failed,board,canvas,remote-running,remote-unknown,u01-locked.
  M2 stages (M2-FE-01 fixtures, m2-plan section 3.8): orch-planning, orch-d4-off, orch-r2-returned, orch-r3-fuse,
  orch-done, board-timeline, board-table, board-only-wait, canvas-live, canvas-gates-off, empty-illustrations.
  Unknown stage names are rejected (exit 2) unless -AllowUnknownStage is given.
.PARAMETER Matrix
  Optional preset (M2-FE-06). Empty (default) keeps the M1 behaviour driven by -Stages.
    m1  = chat,running,remote-running,remote-unknown,board,canvas,u01-locked x themes x widths + -FirstFrame
          (defaults: 7 x 2 x 4 + 2 = 58 captures, the FE-09 regression set)
    m2  = the 11 M2 stages x themes x widths (defaults: 11 x 2 x 4 = 88 captures)
    all = m1 + m2 (defaults: 58 + 88 = 146 captures)
  An explicit -Stages overrides the preset stage list; -Themes / -Widths / -Sidebars / -Drawers still apply.
  After all captures are written, every PNG is hashed again with Get-FileHash (independent pass) and the result is
  stored per capture as sha256Verified; a mismatch counts as a failed capture.
.PARAMETER AllowUnknownStage
  Accept stage names that are not in the known M1 / M2 stage lists (passed to the mock as-is).
.PARAMETER Sidebars
  open | collapsed (?sidebar=).
.PARAMETER Drawers
  closed | artifact | files (?drawer=).
.PARAMETER RequireDomMarker
  Optional <attribute>=<value> (M2-F01), e.g. data-companion-capsule=visible. Without it nothing changes
  (dump-dom readiness probe + --screenshot, same exit codes). With it, every matrix capture runs in ONE new Edge
  instance with ONE fresh temporary profile and ONE tab driven over the DevTools protocol (loopback, random
  port): the viewport is set to the capture size, the URL is loaded once, and the same page is polled (bounded by
  -TimeoutSec) until it is ready (-ReadyMarker) AND an element whose attribute equals the value is really
  visible in that viewport; only then is Page.captureScreenshot taken from that same page, and the probe is
  repeated right after the screenshot. Get-Dom / Wait-PageReady are not used as evidence in this mode.
  Visibility: start from the element's getBoundingClientRect() intersected with the viewport, then walk
  parentElement and intersect, per axis, with the clip box (padding box, scrollbars excluded) of every ancestor
  whose overflow-x / overflow-y is hidden, clip, scroll or auto. display:none, visibility:hidden|collapse or
  opacity:0 on the element or on any ancestor means invisible. The final clipWidth and clipHeight must both be
  > 0, and elementFromPoint at the centre of the intersection or at one of the spread sample points must
  return the element itself or one of its descendants (hitting an ancestor does not count).
  Missing / hidden / zero intersection / all samples covered / timeout: no PNG is kept, the capture counts as
  failed (exit 1, with or without -Strict). Intersection size, clip boxes, samples and the verdict are recorded
  per capture in manifest.json (marker.*).

.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fe-screens.ps1 -FirstFrame
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fe-screens.ps1 -OutDir docs\V1.0\verify-logs\FE-01 -Widths 1100,1440,1920,2560 -Themes dark,light -Strict
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fe-screens.ps1 -Stages chat,u01-locked -Sidebars open,collapsed -Drawers closed,artifact
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fe-screens.ps1 -Matrix all -OutDir docs\V1.0\verify-logs\M2-FE-06 -Strict
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fe-screens.ps1 -Matrix m2 -Stages empty-illustrations -Widths 1100
.EXAMPLE
  powershell -NoProfile -ExecutionPolicy Bypass -File scripts\fe-screens.ps1 -Stages chat,board -Themes dark,light -Widths 1100,1440 -ExtraQuery companion=online -RequireDomMarker data-companion-capsule=visible -Strict

.NOTES
  Exit codes: 0 = all captures written (and, with -Strict, all ready with the expected theme and,
                  where the page reports it, data-fonts="loaded");
              1 = a capture failed, or -Strict and some page was not ready / showed another theme /
                  reported bundled fonts as missing or timed out, or (-RequireDomMarker) the marker element
                  was missing / hidden / clipped away / covered / not visible before the timeout;
              2 = preflight error (Edge missing, BaseUrl unreachable, bad arguments).
#>
[CmdletBinding()]
param(
  [string]$BaseUrl = 'http://localhost:1420/',
  [string]$OutDir = 'docs/V1.0/verify-logs/FE-01',
  [string]$Edge = 'C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe',
  [string[]]$Widths = @('1100', '1440', '1920', '2560'),
  [int]$Height = 0,
  [string[]]$Themes = @('dark', 'light'),
  [string[]]$Stages = @('chat'),
  [string[]]$Sidebars = @('open'),
  [string[]]$Drawers = @('closed'),
  [string]$ExtraQuery = '',
  [int]$BudgetMs = 5000,
  [int]$MaxAttempts = 3,
  [int]$TimeoutSec = 120,
  [string]$ReadyMarker = 'data-screen-ready="true"',
  [string]$Matrix = '',
  [string]$RequireDomMarker = '',
  [switch]$FirstFrame,
  [switch]$SkipReadyCheck,
  [switch]$HideScrollbars,
  [switch]$AllowUnknownStage,
  [switch]$Strict
)

Set-StrictMode -Version 3.0
$ErrorActionPreference = 'Stop'

function Write-Info([string]$Message) {
  Write-Host "[fe-screens] $Message"
}

# Emits one item per list element (callers wrap the call in @(...)).
function Split-List([string[]]$Values) {
  foreach ($value in $Values) {
    foreach ($part in ($value -split '[,;\s]+')) {
      if ($part) { Write-Output $part.Trim() }
    }
  }
}

function Get-ViewportHeight([int]$Width) {
  if ($Height -gt 0) { return $Height }
  switch ($Width) {
    1100 { return 760 }
    1440 { return 900 }
    1920 { return 1080 }
    2560 { return 1440 }
    default { return [int][Math]::Round($Width * 10 / 16) }
  }
}

# Windows command line quoting (CommandLineToArgvW rules).
function ConvertTo-CommandLineArg([string]$Value) {
  if ($Value -eq '') { return '""' }
  if ($Value -notmatch '[\s"]') { return $Value }
  $escaped = [regex]::Replace($Value, '(\\*)"', { param($m) ($m.Groups[1].Value * 2) + '\"' })
  $escaped = [regex]::Replace($escaped, '(\\+)$', { param($m) $m.Groups[1].Value * 2 })
  return '"' + $escaped + '"'
}

function Invoke-Edge([string[]]$Arguments) {
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Edge
  $psi.Arguments = (($Arguments | ForEach-Object { ConvertTo-CommandLineArg $_ }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $proc = [System.Diagnostics.Process]::Start($psi)
  $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
  $stderrTask = $proc.StandardError.ReadToEndAsync()
  if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
    try {
      $kill = New-Object System.Diagnostics.ProcessStartInfo
      $kill.FileName = 'taskkill.exe'
      $kill.Arguments = "/PID $($proc.Id) /T /F"
      $kill.UseShellExecute = $false
      $kill.CreateNoWindow = $true
      [void][System.Diagnostics.Process]::Start($kill).WaitForExit(10000)
    } catch {
      try { $proc.Kill() } catch { }
    }
    throw "Edge did not exit within $TimeoutSec s (killed process tree $($proc.Id))"
  }
  $proc.WaitForExit()
  # Child processes may keep the pipes open for a moment after the browser process exits.
  $stdout = ''
  $stderr = ''
  if ($stdoutTask.Wait(15000)) { $stdout = $stdoutTask.Result }
  if ($stderrTask.Wait(2000)) { $stderr = $stderrTask.Result }
  return [pscustomobject]@{ ExitCode = $proc.ExitCode; Stdout = $stdout; Stderr = $stderr }
}

function New-TempProfile {
  $dir = Join-Path ([System.IO.Path]::GetTempPath()) ('arr-fe-screens-' + [guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  return $dir
}

function Remove-TempProfile([string]$Dir) {
  for ($i = 0; $i -lt 6; $i++) {
    try {
      Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction Stop
      return
    } catch {
      Start-Sleep -Milliseconds 500
    }
  }
  Write-Warning "could not remove temporary Edge profile $Dir"
}

function Get-EdgeArgs([string]$ProfileDir, [int]$Width, [int]$ViewHeight, [int]$Budget) {
  $list = @(
    '--headless=new',
    '--disable-gpu',
    '--mute-audio',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-extensions',
    '--disable-sync',
    '--disable-background-networking',
    '--disable-component-update',
    '--force-device-scale-factor=1',
    '--run-all-compositor-stages-before-draw',
    "--user-data-dir=$ProfileDir",
    "--window-size=$Width,$ViewHeight"
  )
  if ($HideScrollbars) { $list += '--hide-scrollbars' }
  if ($Budget -gt 0) { $list += "--virtual-time-budget=$Budget" }
  return , $list
}

# ---- M2-F01 (-RequireDomMarker): one Edge instance / one profile / one tab driven over DevTools ----

function Stop-EdgeTree($Proc) {
  if ($null -eq $Proc) { return }
  try {
    if (-not $Proc.HasExited) {
      $kill = New-Object System.Diagnostics.ProcessStartInfo
      $kill.FileName = 'taskkill.exe'
      $kill.Arguments = "/PID $($Proc.Id) /T /F"
      $kill.UseShellExecute = $false
      $kill.CreateNoWindow = $true
      $kill.RedirectStandardOutput = $true
      $kill.RedirectStandardError = $true
      [void][System.Diagnostics.Process]::Start($kill).WaitForExit(10000)
    }
  } catch {
    try { $Proc.Kill() } catch { }
  }
  try { [void]$Proc.WaitForExit(10000) } catch { }
}

# Starts headless Edge on about:blank with a fresh profile and a random loopback DevTools port, then returns the
# browser process, the profile directory and the WebSocket URL of its only page target.
function Start-EdgeDevTools([string]$ProfileDir, [int]$Width, [int]$ViewHeight) {
  $edgeArgs = (Get-EdgeArgs $ProfileDir $Width $ViewHeight 0) + @('--remote-debugging-port=0', 'about:blank')
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $Edge
  $psi.Arguments = (($edgeArgs | ForEach-Object { ConvertTo-CommandLineArg $_ }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $proc = [System.Diagnostics.Process]::Start($psi)
  # Drain the pipes so the browser never blocks on a full buffer (results are not needed).
  [void]$proc.StandardOutput.ReadToEndAsync()
  [void]$proc.StandardError.ReadToEndAsync()
  $portFile = Join-Path $ProfileDir 'DevToolsActivePort'
  $deadline = [DateTime]::UtcNow.AddSeconds([Math]::Min($TimeoutSec, 60))
  $port = 0
  while ($port -le 0) {
    if ($proc.HasExited) { throw "Edge exited with $($proc.ExitCode) before opening the DevTools port" }
    if ([DateTime]::UtcNow -gt $deadline) {
      Stop-EdgeTree $proc
      throw 'Edge did not open a DevTools port in time'
    }
    if (Test-Path -LiteralPath $portFile) {
      try {
        $first = @(Get-Content -LiteralPath $portFile -ErrorAction Stop)[0]
        if ($first -match '^\d+$') { $port = [int]$first }
      } catch { }
    }
    if ($port -le 0) { Start-Sleep -Milliseconds 100 }
  }
  $wsUrl = $null
  while (-not $wsUrl) {
    if ([DateTime]::UtcNow -gt $deadline) {
      Stop-EdgeTree $proc
      throw 'Edge DevTools did not list a page target in time'
    }
    try {
      $client = New-Object System.Net.WebClient
      $client.Proxy = $null
      $targets = $client.DownloadString("http://127.0.0.1:$port/json/list") | ConvertFrom-Json
      $page = @($targets | Where-Object { $_.type -eq 'page' -and $_.webSocketDebuggerUrl })[0]
      if ($null -ne $page) { $wsUrl = [string]$page.webSocketDebuggerUrl }
    } catch { }
    if (-not $wsUrl) { Start-Sleep -Milliseconds 100 }
  }
  return [pscustomobject]@{ Process = $proc; Port = $port; WsUrl = $wsUrl }
}

function Connect-DevTools([string]$WsUrl) {
  $socket = New-Object System.Net.WebSockets.ClientWebSocket
  $cts = New-Object System.Threading.CancellationTokenSource (15000)
  # [void]: on PowerShell 5.1 GetResult() of these tasks emits a VoidTaskResult object into the pipeline.
  [void]$socket.ConnectAsync([Uri]$WsUrl, $cts.Token).GetAwaiter().GetResult()
  return [pscustomobject]@{ Socket = $socket; NextId = 0 }
}

function Close-DevTools($Session) {
  if ($null -eq $Session) { return }
  try {
    $cts = New-Object System.Threading.CancellationTokenSource (3000)
    [void]$Session.Socket.CloseAsync([System.Net.WebSockets.WebSocketCloseStatus]::NormalClosure, 'done', $cts.Token).GetAwaiter().GetResult()
  } catch { }
  try { $Session.Socket.Dispose() } catch { }
}

function Receive-DevToolsMessage($Session, [DateTime]$Deadline) {
  $buffer = New-Object byte[] 65536
  $stream = New-Object System.IO.MemoryStream
  try {
    do {
      $remaining = [int][Math]::Ceiling(($Deadline - [DateTime]::UtcNow).TotalMilliseconds)
      if ($remaining -le 0) { throw 'DevTools response timed out' }
      $cts = New-Object System.Threading.CancellationTokenSource ($remaining)
      $segment = New-Object System.ArraySegment[byte] -ArgumentList @(, $buffer)
      $result = $Session.Socket.ReceiveAsync($segment, $cts.Token).GetAwaiter().GetResult()
      if ($result.MessageType -eq [System.Net.WebSockets.WebSocketMessageType]::Close) { throw 'DevTools socket closed' }
      $stream.Write($buffer, 0, $result.Count)
    } while (-not $result.EndOfMessage)
    return [System.Text.Encoding]::UTF8.GetString($stream.ToArray())
  } finally {
    $stream.Dispose()
  }
}

# Sends one DevTools command and returns the raw JSON text of its response. No domain is enabled, so the page
# target does not stream events; any message that is not the response to this id is skipped.
function Invoke-DevTools($Session, [string]$Method, [hashtable]$Params, [int]$TimeoutMs = 30000) {
  $Session.NextId = $Session.NextId + 1
  $id = $Session.NextId
  $payload = [ordered]@{ id = $id; method = $Method; params = $Params } | ConvertTo-Json -Depth 8 -Compress
  $bytes = [System.Text.Encoding]::UTF8.GetBytes($payload)
  $segment = New-Object System.ArraySegment[byte] -ArgumentList @(, $bytes)
  $cts = New-Object System.Threading.CancellationTokenSource (15000)
  [void]$Session.Socket.SendAsync($segment, [System.Net.WebSockets.WebSocketMessageType]::Text, $true, $cts.Token).GetAwaiter().GetResult()
  $deadline = [DateTime]::UtcNow.AddMilliseconds($TimeoutMs)
  while ($true) {
    $text = Receive-DevToolsMessage $Session $deadline
    if ($text -notmatch ('^\{"id":' + $id + '[,}]')) { continue }
    if ($text -match '^\{"id":\d+,"error":') { throw "DevTools $Method failed: $text" }
    return $text
  }
}

# Evaluates a JS expression that returns a JSON string and returns the parsed object.
function Invoke-DevToolsJson($Session, [string]$Expression) {
  $raw = Invoke-DevTools $Session 'Runtime.evaluate' @{ expression = $Expression; returnByValue = $true } 15000
  $outer = $raw | ConvertFrom-Json
  if ($outer.result.PSObject.Properties['exceptionDetails'] -and $outer.result.exceptionDetails) {
    throw "page probe threw: $($outer.result.exceptionDetails.text)"
  }
  $value = $outer.result.result.value
  if ($null -eq $value) { return $null }
  return ([string]$value | ConvertFrom-Json)
}

function Get-DomInfo([string]$Dom) {
  $htmlTheme = $null
  $htmlPref = $null
  $appState = $null
  $m = [regex]::Match($Dom, '<html\b[^>]*?\sdata-theme="([^"]*)"')
  if ($m.Success) { $htmlTheme = $m.Groups[1].Value }
  $m = [regex]::Match($Dom, '<html\b[^>]*?\sdata-theme-pref="([^"]*)"')
  if ($m.Success) { $htmlPref = $m.Groups[1].Value }
  $m = [regex]::Match($Dom, 'data-app-state="([^"]*)"')
  if ($m.Success) { $appState = $m.Groups[1].Value }
  # Diagnostic attributes on the app root (absent on pages that do not expose them -> $null).
  # 'data-first-paint="' cannot match 'data-first-paint-via="' (the next char is '-', not '=').
  $firstPaint = $null
  $firstPaintVia = $null
  $fonts = $null
  $m = [regex]::Match($Dom, '\sdata-first-paint="([^"]*)"')
  if ($m.Success) { $firstPaint = $m.Groups[1].Value }
  $m = [regex]::Match($Dom, '\sdata-first-paint-via="([^"]*)"')
  if ($m.Success) { $firstPaintVia = $m.Groups[1].Value }
  $m = [regex]::Match($Dom, '\sdata-fonts="([^"]*)"')
  if ($m.Success) { $fonts = $m.Groups[1].Value }
  return [pscustomobject]@{
    HtmlTheme     = $htmlTheme
    HtmlPref      = $htmlPref
    AppState      = $appState
    FirstPaint    = $firstPaint
    FirstPaintVia = $firstPaintVia
    Fonts         = $fonts
    Ready         = $Dom.Contains($ReadyMarker)
    Bytes         = $Dom.Length
  }
}

function Format-State($Value) {
  if ($null -eq $Value -or $Value -eq '') { return '-' }
  return [string]$Value
}

function Get-Dom([string]$Url, [int]$Width, [int]$ViewHeight, [int]$Budget) {
  $dir = New-TempProfile
  try {
    $result = Invoke-Edge ((Get-EdgeArgs $dir $Width $ViewHeight $Budget) + @('--dump-dom', $Url))
  } finally {
    Remove-TempProfile $dir
  }
  return [string]$result.Stdout
}

function Wait-PageReady([string]$Url, [int]$Width, [int]$ViewHeight) {
  $budget = $BudgetMs
  $info = $null
  for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    $info = Get-DomInfo (Get-Dom $Url $Width $ViewHeight $budget)
    # A font probe that settled by timing out is retried like a page that is not ready yet.
    if ($info.Ready -and $info.Fonts -ne 'timeout') {
      return [pscustomobject]@{ Ready = $true; Budget = $budget; Attempts = $attempt; Dom = $info }
    }
    Write-Info ("  not ready (attempt {0}/{1}, budget {2} ms, app-state={3}, first-paint={4} via {5}, fonts={6}, dom {7} chars)" -f `
        $attempt, $MaxAttempts, $budget, (Format-State $info.AppState), (Format-State $info.FirstPaint), `
        (Format-State $info.FirstPaintVia), (Format-State $info.Fonts), $info.Bytes)
    if ($attempt -lt $MaxAttempts) { $budget = $budget * 2 }
  }
  return [pscustomobject]@{ Ready = $false; Budget = $budget; Attempts = $MaxAttempts; Dom = $info }
}

function Save-Screenshot([string]$Url, [int]$Width, [int]$ViewHeight, [int]$Budget, [string]$Png) {
  if (Test-Path -LiteralPath $Png) { Remove-Item -LiteralPath $Png -Force }
  $dir = New-TempProfile
  try {
    $result = Invoke-Edge ((Get-EdgeArgs $dir $Width $ViewHeight $Budget) + @("--screenshot=$Png", $Url))
  } finally {
    Remove-TempProfile $dir
  }
  if (-not (Test-Path -LiteralPath $Png)) {
    $tail = ([string]$result.Stderr).Trim()
    if ($tail.Length -gt 400) { $tail = $tail.Substring($tail.Length - 400) }
    throw "Edge exited with $($result.ExitCode) but did not write $Png. stderr: $tail"
  }
}

# M2-F01 same-page visibility probe (runs inside the page that is screenshotted). Arguments: attribute name,
# attribute value, ready marker string. Returns a JSON string: readiness / theme / font diagnostics plus the
# marker element's rect, the per-ancestor clip boxes, the final intersection, the elementFromPoint samples and
# the verdict. Clip box = padding box without scrollbars (clientLeft/Top + clientWidth/Height).
$MarkerProbeJs = @'
function (attr, value, readyMarker) {
  var doc = document, root = doc.documentElement;
  var out = { ready: root.outerHTML.indexOf(readyMarker) !== -1, htmlTheme: root.getAttribute('data-theme'),
    htmlPref: root.getAttribute('data-theme-pref'), appState: null, firstPaint: null, firstPaintVia: null,
    fonts: null, viewport: { width: window.innerWidth, height: window.innerHeight }, found: false,
    hidden: null, rect: null, clips: [], clipX: 0, clipY: 0, clipWidth: 0, clipHeight: 0, samples: [],
    hits: 0, visible: false };
  var pick = function (name) { var el = doc.querySelector('[' + name + ']'); return el ? el.getAttribute(name) : null; };
  out.appState = pick('data-app-state');
  out.firstPaint = pick('data-first-paint');
  out.firstPaintVia = pick('data-first-paint-via');
  out.fonts = pick('data-fonts');
  var nodes = doc.querySelectorAll('[' + attr + ']'), target = null;
  for (var i = 0; i < nodes.length; i++) { if (nodes[i].getAttribute(attr) === value) { target = nodes[i]; break; } }
  if (!target) return JSON.stringify(out);
  out.found = true;
  var r = target.getBoundingClientRect();
  out.rect = { x: r.left, y: r.top, width: r.width, height: r.height };
  var left = Math.max(r.left, 0), top = Math.max(r.top, 0);
  var right = Math.min(r.right, out.viewport.width), bottom = Math.min(r.bottom, out.viewport.height);
  var clipping = /^(hidden|clip|scroll|auto)$/;
  for (var el = target; el && el.nodeType === 1; el = el.parentElement) {
    var cs = window.getComputedStyle(el);
    if (cs.display === 'none') { out.hidden = 'display:none'; break; }
    if (cs.visibility === 'hidden' || cs.visibility === 'collapse') { out.hidden = 'visibility:' + cs.visibility; break; }
    if (parseFloat(cs.opacity) === 0) { out.hidden = 'opacity:0'; break; }
    if (el === target) continue;
    var cx = clipping.test(cs.overflowX), cy = clipping.test(cs.overflowY);
    if (!cx && !cy) continue;
    var b = el.getBoundingClientRect();
    var bl = b.left + el.clientLeft, bt = b.top + el.clientTop;
    var br = bl + el.clientWidth, bb = bt + el.clientHeight;
    if (cx) { left = Math.max(left, bl); right = Math.min(right, br); }
    if (cy) { top = Math.max(top, bt); bottom = Math.min(bottom, bb); }
    out.clips.push({ tag: el.tagName.toLowerCase(), cls: String(el.className || '').slice(0, 60),
      overflowX: cs.overflowX, overflowY: cs.overflowY, x: bl, y: bt, width: br - bl, height: bb - bt });
  }
  out.clipX = left; out.clipY = top;
  out.clipWidth = Math.max(0, right - left); out.clipHeight = Math.max(0, bottom - top);
  if (out.hidden === null && out.clipWidth > 0 && out.clipHeight > 0) {
    var fx = [0.5, 0.15, 0.85, 0.15, 0.85, 0.5, 0.5, 0.15, 0.85], fy = [0.5, 0.2, 0.2, 0.8, 0.8, 0.2, 0.8, 0.5, 0.5];
    for (var k = 0; k < fx.length; k++) {
      var px = left + out.clipWidth * fx[k], py = top + out.clipHeight * fy[k];
      var hit = doc.elementFromPoint(px, py);
      var ok = !!hit && (hit === target || target.contains(hit));
      if (ok) out.hits++;
      out.samples.push({ x: Math.round(px * 10) / 10, y: Math.round(py * 10) / 10, hit: ok,
        at: hit ? hit.tagName.toLowerCase() : null });
    }
  }
  out.visible = out.hidden === null && out.clipWidth > 0 && out.clipHeight > 0 && out.hits > 0;
  return JSON.stringify(out);
}
'@

function Get-MarkerVerdict($Probe) {
  if ($null -eq $Probe) { return 'no probe result' }
  if (-not $Probe.ready) { return 'page not ready' }
  if (-not $Probe.found) { return 'marker element missing' }
  if ($Probe.hidden) { return "hidden ($($Probe.hidden))" }
  if ($Probe.clipWidth -le 0 -or $Probe.clipHeight -le 0) { return 'zero clip intersection' }
  if ($Probe.hits -le 0) { return 'all samples covered' }
  return 'visible'
}

# Navigates once, waits (bounded by -TimeoutSec) until the page is ready and the marker is visible in the
# screenshot viewport, captures with Page.captureScreenshot from the same page and re-probes afterwards.
# Returns the visibility record; a PNG is kept only when both probes say visible.
function Save-MarkedScreenshot([string]$Url, [int]$Width, [int]$ViewHeight, [string]$Png) {
  if (Test-Path -LiteralPath $Png) { Remove-Item -LiteralPath $Png -Force }
  $record = [ordered]@{
    required    = $RequireDomMarker
    sameSession = $true
    devtools    = 'Runtime.evaluate + Page.captureScreenshot (one Edge, one profile, one tab)'
    visible     = $false
    reason      = $null
    waitedMs    = 0
    polls       = 0
    probe       = $null
    postProbe   = $null
    captured    = $false
  }
  $expression = '(' + $MarkerProbeJs + ')(' + (ConvertTo-Json $markerAttr) + ',' + (ConvertTo-Json $markerValue) + ',' +
    (ConvertTo-Json $ReadyMarker) + ')'
  $dir = New-TempProfile
  # Not $edge: PowerShell names are case-insensitive and a local $edge would hide the script's $Edge path.
  $browser = $null
  $session = $null
  $started = [DateTime]::UtcNow
  try {
    $browser = Start-EdgeDevTools $dir $Width $ViewHeight
    $session = Connect-DevTools $browser.WsUrl
    [void](Invoke-DevTools $session 'Emulation.setDeviceMetricsOverride' @{
        width = $Width; height = $ViewHeight; deviceScaleFactor = 1; mobile = $false
      })
    [void](Invoke-DevTools $session 'Page.navigate' @{ url = $Url })
    $deadline = $started.AddSeconds($TimeoutSec)
    $probe = $null
    while ($true) {
      $record.polls = $record.polls + 1
      try { $probe = Invoke-DevToolsJson $session $expression } catch { $probe = $null }
      if ($null -ne $probe -and $probe.ready -and $probe.visible -and $probe.fonts -ne 'timeout') { break }
      if ([DateTime]::UtcNow -gt $deadline) { break }
      Start-Sleep -Milliseconds 250
    }
    $record.waitedMs = [int]([DateTime]::UtcNow - $started).TotalMilliseconds
    $record.probe = $probe
    $verdict = Get-MarkerVerdict $probe
    if ($verdict -ne 'visible') {
      $record.reason = "$verdict (after $($record.waitedMs) ms)"
      return [pscustomobject]$record
    }
    $shot = Invoke-DevTools $session 'Page.captureScreenshot' @{ format = 'png'; captureBeyondViewport = $false } 60000
    $m = [regex]::Match($shot, '"data":"([A-Za-z0-9+/=]+)"')
    if (-not $m.Success) { throw 'Page.captureScreenshot returned no image data' }
    [System.IO.File]::WriteAllBytes($Png, [Convert]::FromBase64String($m.Groups[1].Value))
    $post = $null
    try { $post = Invoke-DevToolsJson $session $expression } catch { $post = $null }
    $record.postProbe = $post
    $postVerdict = Get-MarkerVerdict $post
    if ($postVerdict -ne 'visible') {
      Remove-Item -LiteralPath $Png -Force -ErrorAction SilentlyContinue
      $record.reason = "post-capture probe: $postVerdict"
      return [pscustomobject]$record
    }
    $record.visible = $true
    $record.captured = $true
    $record.reason = 'visible'
    return [pscustomobject]$record
  } finally {
    Close-DevTools $session
    if ($null -ne $browser) { Stop-EdgeTree $browser.Process }
    Remove-TempProfile $dir
  }
}

function Get-PngSize([string]$Path) {
  $stream = [System.IO.File]::OpenRead($Path)
  try {
    $buf = New-Object byte[] 24
    if ($stream.Read($buf, 0, 24) -lt 24) { return $null }
    $w = ([int]$buf[16] -shl 24) -bor ([int]$buf[17] -shl 16) -bor ([int]$buf[18] -shl 8) -bor [int]$buf[19]
    $h = ([int]$buf[20] -shl 24) -bor ([int]$buf[21] -shl 16) -bor ([int]$buf[22] -shl 8) -bor [int]$buf[23]
    return [pscustomobject]@{ Width = $w; Height = $h }
  } finally {
    $stream.Dispose()
  }
}

function Get-Sha256Hex([string]$FilePath) {
  $getFileHash = Get-Command Get-FileHash -ErrorAction SilentlyContinue
  if ($getFileHash) {
    return (& $getFileHash -Algorithm SHA256 -LiteralPath $FilePath).Hash.ToLowerInvariant()
  }

  $stream = [System.IO.File]::OpenRead($FilePath)
  try {
    $sha256 = [System.Security.Cryptography.SHA256]::Create()
    try {
      return [System.BitConverter]::ToString($sha256.ComputeHash($stream)).Replace('-', '').ToLowerInvariant()
    } finally {
      $sha256.Dispose()
    }
  } finally {
    $stream.Dispose()
  }
}

function Build-Url([string]$Stage, [string]$Theme, [string]$Sidebar, [string]$Drawer) {
  $pairs = @("stage=$Stage", "theme=$Theme", "sidebar=$Sidebar", "drawer=$Drawer")
  $extra = $ExtraQuery.TrimStart([char[]]'?&')
  if ($extra) { $pairs += $extra }
  $sep = '?'
  if ($BaseUrl.Contains('?')) { $sep = '&' }
  return $BaseUrl + $sep + ($pairs -join '&')
}

# ---------------------------------------------------------------- preflight

$widthList = @()
try {
  $widthList = @(Split-List $Widths | ForEach-Object { [int]$_ })
} catch {
  Write-Info "invalid -Widths: $($Widths -join ',')"
  exit 2
}
$themeList = @(Split-List $Themes)
$stageList = @(Split-List $Stages)
$sidebarList = @(Split-List $Sidebars)
$drawerList = @(Split-List $Drawers)
foreach ($t in $themeList) {
  if (@('dark', 'light', 'system') -notcontains $t) {
    Write-Info "invalid theme '$t' (expected dark | light | system)"
    exit 2
  }
}

# M2-FE-06: stage presets (-Matrix) and stage name validation. Without -Matrix the M1 behaviour is unchanged.
$m1Stages = @('chat', 'running', 'remote-running', 'remote-unknown', 'board', 'canvas', 'u01-locked')
$m2Stages = @(
  'orch-planning', 'orch-d4-off', 'orch-r2-returned', 'orch-r3-fuse', 'orch-done',
  'board-timeline', 'board-table', 'board-only-wait', 'canvas-live', 'canvas-gates-off', 'empty-illustrations'
)
$knownStages = @(
  'chat', 'session', 'empty', 'running', 'failed', 'board', 'canvas', 'remote-running', 'remote-unknown', 'u01-locked'
) + $m2Stages

function Get-StageMatrix([string]$Stage) {
  $value = $Stage.ToLowerInvariant()
  if ($m2Stages -contains $value) { return 'm2' }
  if ($m1Stages -contains $value) { return 'm1' }
  return 'extra'
}

$matrixName = ''
if ($Matrix) { $matrixName = $Matrix.Trim().ToLowerInvariant() }
if ($matrixName -and @('m1', 'm2', 'all') -notcontains $matrixName) {
  Write-Info "invalid -Matrix '$Matrix' (expected m1 | m2 | all)"
  exit 2
}
if ($matrixName -and -not $PSBoundParameters.ContainsKey('Stages')) {
  switch ($matrixName) {
    'm1' { $stageList = @($m1Stages) }
    'm2' { $stageList = @($m2Stages) }
    'all' { $stageList = @($m1Stages + $m2Stages) }
  }
}
if (($matrixName -eq 'm1' -or $matrixName -eq 'all') -and -not $PSBoundParameters.ContainsKey('FirstFrame')) {
  $FirstFrame = [switch]$true
}
foreach ($s in $stageList) {
  if (-not $AllowUnknownStage -and $knownStages -notcontains $s) {
    Write-Info "unknown stage '$s' (known: $($knownStages -join ', ')); use -AllowUnknownStage to pass it through"
    exit 2
  }
}
if ($widthList.Count -eq 0 -or $themeList.Count -eq 0 -or $stageList.Count -eq 0 -or
  $sidebarList.Count -eq 0 -or $drawerList.Count -eq 0) {
  Write-Info 'empty -Widths / -Themes / -Stages / -Sidebars / -Drawers'
  exit 2
}
if ($MaxAttempts -lt 1) { $MaxAttempts = 1 }

if (-not (Test-Path -LiteralPath $Edge)) {
  Write-Info "Edge not found: $Edge (use -Edge <path to msedge.exe>)"
  exit 2
}
$edgeVersion = (Get-Item -LiteralPath $Edge).VersionInfo.ProductVersion

try {
  $null = Invoke-WebRequest -Uri $BaseUrl -UseBasicParsing -TimeoutSec 10
} catch {
  Write-Info "BaseUrl not reachable: $BaseUrl -- start the dev server first: npm run dev:mock"
  exit 2
}

if ([System.IO.Path]::IsPathRooted($OutDir)) {
  $outDirFull = $OutDir
} else {
  $outDirFull = Join-Path (Get-Location).Path $OutDir
}
$outDirFull = [System.IO.Path]::GetFullPath($outDirFull)
New-Item -ItemType Directory -Path $outDirFull -Force | Out-Null

Write-Info "Edge $edgeVersion"
Write-Info "base $BaseUrl -> $outDirFull"

# ---------------------------------------------------------------- captures

$captures = New-Object System.Collections.Generic.List[object]
$failed = 0
$notReady = 0
$mismatch = 0
$fontIssues = 0
# M2-F01: -RequireDomMarker <attribute>=<value> -> same-page visibility gate before every matrix screenshot.
$markerFailed = 0
$markerAttr = ''
$markerValue = ''
if ($RequireDomMarker) {
  $markerSpec = $RequireDomMarker.Trim()
  $eq = $markerSpec.IndexOf('=')
  if ($eq -gt 0) {
    $markerAttr = $markerSpec.Substring(0, $eq).Trim()
    $markerValue = $markerSpec.Substring($eq + 1).Trim().Trim([char[]]@([char]34, [char]39))
  }
  if ($markerAttr -notmatch '^[A-Za-z_][A-Za-z0-9_.:-]*$') {
    Write-Info "invalid -RequireDomMarker '$RequireDomMarker' (expected <attribute>=<value>, e.g. data-companion-capsule=visible)"
    exit 2
  }
  Write-Info "require visible [$markerAttr=`"$markerValue`"] in the screenshotted page (DevTools, one tab per capture)"
}

function Add-Capture([System.Collections.IDictionary]$Entry) {
  $captures.Add((New-Object -TypeName PSObject -Property $Entry))
}

foreach ($stage in $stageList) {
  foreach ($theme in $themeList) {
    foreach ($width in $widthList) {
      foreach ($sidebar in $sidebarList) {
        foreach ($drawer in $drawerList) {
          $viewHeight = Get-ViewportHeight $width
          $url = Build-Url $stage $theme $sidebar $drawer
          $name = '{0}-{1}-{2}' -f $stage, $theme, $width
          if ($sidebar -ne 'open') { $name += "-sidebar-$sidebar" }
          if ($drawer -ne 'closed') { $name += "-drawer-$drawer" }
          $png = Join-Path $outDirFull ($name + '.png')
          Write-Info ('{0}  {1}x{2}  {3}' -f $name, $width, $viewHeight, $url)

          $entry = [ordered]@{
            kind      = 'matrix'
            matrix    = (Get-StageMatrix $stage)
            name      = $name
            url       = $url
            stage     = $stage
            theme     = $theme
            sidebar   = $sidebar
            drawer    = $drawer
            width     = $width
            height    = $viewHeight
            ready     = $null
            attempts  = 0
            budgetMs  = $BudgetMs
            htmlTheme = $null
            htmlPref  = $null
            appState  = $null
            firstPaint    = $null
            firstPaintVia = $null
            fonts     = $null
            file      = $null
            pngWidth  = $null
            pngHeight = $null
            sha256    = $null
            sha256Verified = $null
            error     = $null
          }
          try {
            $budget = $BudgetMs
            if (-not $SkipReadyCheck -and -not $RequireDomMarker) {
              $probe = Wait-PageReady $url $width $viewHeight
              $budget = $probe.Budget
              $entry.ready = $probe.Ready
              $entry.attempts = $probe.Attempts
              $entry.budgetMs = $budget
              if ($null -ne $probe.Dom) {
                $entry.htmlTheme = $probe.Dom.HtmlTheme
                $entry.htmlPref = $probe.Dom.HtmlPref
                $entry.appState = $probe.Dom.AppState
                $entry.firstPaint = $probe.Dom.FirstPaint
                $entry.firstPaintVia = $probe.Dom.FirstPaintVia
                $entry.fonts = $probe.Dom.Fonts
              }
              if (-not $probe.Ready) {
                $notReady++
                Write-Warning "$name was not ready after $($probe.Attempts) attempt(s); capturing anyway"
              }
              if ($entry.fonts -and $entry.fonts -ne 'loaded') {
                $fontIssues++
                Write-Warning "$name reported data-fonts=$($entry.fonts) (bundled IBM Plex fonts not confirmed)"
              }
              if ($theme -ne 'system' -and $entry.htmlTheme -and $entry.htmlTheme -ne $theme) {
                $mismatch++
                Write-Warning "$name rendered data-theme=$($entry.htmlTheme), expected $theme"
              }
            }
            if ($RequireDomMarker) {
              # Readiness, theme, fonts and marker visibility all come from the screenshotted page itself.
              $mark = Save-MarkedScreenshot $url $width $viewHeight $png
              $entry['marker'] = $mark
              $entry.attempts = $mark.polls
              $entry.budgetMs = $mark.waitedMs
              if ($null -ne $mark.probe) {
                $entry.ready = [bool]$mark.probe.ready
                $entry.htmlTheme = $mark.probe.htmlTheme
                $entry.htmlPref = $mark.probe.htmlPref
                $entry.appState = $mark.probe.appState
                $entry.firstPaint = $mark.probe.firstPaint
                $entry.firstPaintVia = $mark.probe.firstPaintVia
                $entry.fonts = $mark.probe.fonts
              }
              if (-not $SkipReadyCheck) {
                if (-not $entry.ready) {
                  $notReady++
                  Write-Warning "$name was not ready in the screenshotted page after $($mark.waitedMs) ms"
                }
                if ($entry.fonts -and $entry.fonts -ne 'loaded') {
                  $fontIssues++
                  Write-Warning "$name reported data-fonts=$($entry.fonts) (bundled IBM Plex fonts not confirmed)"
                }
                if ($theme -ne 'system' -and $entry.htmlTheme -and $entry.htmlTheme -ne $theme) {
                  $mismatch++
                  Write-Warning "$name rendered data-theme=$($entry.htmlTheme), expected $theme"
                }
              }
              if (-not $mark.captured) {
                $markerFailed++
                throw "-RequireDomMarker $RequireDomMarker not visible in the screenshotted page: $($mark.reason)"
              }
              $p = $mark.probe
              Write-Info ('  marker visible: clip {0:0.#}x{1:0.#} at ({2:0.#},{3:0.#}), {4}/{5} samples hit, {6} clip box(es), {7} ms' -f `
                  $p.clipWidth, $p.clipHeight, $p.clipX, $p.clipY, $p.hits, @($p.samples).Count, @($p.clips).Count, $mark.waitedMs)
            } else {
              Save-Screenshot $url $width $viewHeight $budget $png
            }
            $size = Get-PngSize $png
            $entry.file = [System.IO.Path]::GetFileName($png)
            if ($null -ne $size) {
              $entry.pngWidth = $size.Width
              $entry.pngHeight = $size.Height
              if ($size.Width -ne $width -or $size.Height -ne $viewHeight) {
                Write-Warning ("{0}: PNG is {1}x{2}, viewport was {3}x{4}" -f `
                    $name, $size.Width, $size.Height, $width, $viewHeight)
              }
            }
            $entry.sha256 = Get-Sha256Hex $png
          } catch {
            $failed++
            $entry.error = $_.Exception.Message
            Write-Warning "$name failed: $($_.Exception.Message)"
          }
          Add-Capture $entry
        }
      }
    }
  }
}

if ($FirstFrame) {
  $ffWidth = 1440
  $ffHeight = Get-ViewportHeight $ffWidth
  foreach ($theme in $themeList) {
    $url = Build-Url $stageList[0] $theme 'open' 'closed'
    $name = 'firstframe-{0}' -f $theme
    $png = Join-Path $outDirFull ($name + '.png')
    Write-Info ('{0}  {1}x{2}  {3}  (no virtual time budget)' -f $name, $ffWidth, $ffHeight, $url)
    $entry = [ordered]@{
      kind      = 'first-frame'
      matrix    = (Get-StageMatrix $stageList[0])
      name      = $name
      url       = $url
      stage     = $stageList[0]
      theme     = $theme
      width     = $ffWidth
      height    = $ffHeight
      htmlTheme = $null
      htmlPref  = $null
      appState  = $null
      firstPaint = $null
      fonts     = $null
      file      = $null
      sha256    = $null
      sha256Verified = $null
      error     = $null
    }
    try {
      # Informational only: the first frame is expected to be mid-boot (no readiness / font gate).
      $dom = Get-DomInfo (Get-Dom $url $ffWidth $ffHeight 0)
      $entry.htmlTheme = $dom.HtmlTheme
      $entry.htmlPref = $dom.HtmlPref
      $entry.appState = $dom.AppState
      $entry.firstPaint = $dom.FirstPaint
      $entry.fonts = $dom.Fonts
      if ($theme -ne 'system' -and $dom.HtmlTheme -ne $theme) {
        $mismatch++
        Write-Warning "$name : first DOM snapshot has data-theme=$($dom.HtmlTheme), expected $theme"
      }
      Save-Screenshot $url $ffWidth $ffHeight 0 $png
      $entry.file = [System.IO.Path]::GetFileName($png)
      $entry.sha256 = Get-Sha256Hex $png
    } catch {
      $failed++
      $entry.error = $_.Exception.Message
      Write-Warning "$name failed: $($_.Exception.Message)"
    }
    Add-Capture $entry
  }
}

# ---------------------------------------------------------------- independent hash verification
# M2-FE-06: every PNG is hashed again after all captures are written (a second, independent pass with
# Get-FileHash; .NET SHA256 only when the cmdlet is unavailable). sha256Verified = $true only when both match.

$hashTool = 'Get-FileHash'
$getFileHashCmd = Get-Command Get-FileHash -ErrorAction SilentlyContinue
if (-not $getFileHashCmd) { $hashTool = 'dotnet-sha256 (Get-FileHash unavailable)' }
$hashMismatch = 0
foreach ($capture in $captures) {
  if (-not $capture.file) { continue }
  $pngPath = Join-Path $outDirFull $capture.file
  $verified = $null
  try {
    if ($getFileHashCmd) {
      $verified = (& $getFileHashCmd -Algorithm SHA256 -LiteralPath $pngPath).Hash.ToLowerInvariant()
    } else {
      $verified = Get-Sha256Hex $pngPath
    }
  } catch {
    $verified = $null
  }
  $capture.sha256Verified = ($null -ne $verified -and $verified -eq $capture.sha256)
  if (-not $capture.sha256Verified) {
    $hashMismatch++
    $failed++
    Write-Warning ("{0}: independent SHA-256 {1} does not match recorded {2}" -f `
        $capture.name, (Format-State $verified), (Format-State $capture.sha256))
  }
}

# ---------------------------------------------------------------- manifest + summary

$expectedTotal = $stageList.Count * $themeList.Count * $widthList.Count * $sidebarList.Count * $drawerList.Count
if ($FirstFrame) { $expectedTotal += $themeList.Count }
$matrixLabel = 'custom'
if ($matrixName) { $matrixLabel = $matrixName }
$counts = [ordered]@{
  total        = $captures.Count
  expected     = $expectedTotal
  m1           = @($captures | Where-Object { $_.matrix -eq 'm1' }).Count
  m2           = @($captures | Where-Object { $_.matrix -eq 'm2' }).Count
  extra        = @($captures | Where-Object { $_.matrix -eq 'extra' }).Count
  firstFrame   = @($captures | Where-Object { $_.kind -eq 'first-frame' }).Count
  failed       = $failed
  hashMismatch = $hashMismatch
}
if ($RequireDomMarker) { $counts['markerFailed'] = $markerFailed }

$manifest = [ordered]@{
  generatedAt = (Get-Date).ToString('o')
  baseUrl     = $BaseUrl
  edge        = $Edge
  edgeVersion = $edgeVersion
  budgetMs    = $BudgetMs
  readyMarker = $ReadyMarker
  strict      = [bool]$Strict
  matrix      = $matrixLabel
  stages      = $stageList
  hashTool    = $hashTool
  counts      = $counts
  captures    = $captures
}
if ($RequireDomMarker) { $manifest['requireDomMarker'] = $RequireDomMarker }
$manifestPath = Join-Path $outDirFull 'manifest.json'
$manifest | ConvertTo-Json -Depth 10 | Set-Content -LiteralPath $manifestPath -Encoding UTF8

$total = $captures.Count
Write-Info ('done: {0} capture(s) of {1} expected (matrix {2}: m1 {3}, m2 {4}, extra {5}), failed {6}, not ready {7}, theme mismatch {8}, fonts not loaded {9}, hash mismatch {10}' -f `
    $total, $expectedTotal, $matrixLabel, $counts.m1, $counts.m2, $counts.extra, $failed, $notReady, $mismatch, $fontIssues, $hashMismatch)
Write-Info "manifest: $manifestPath"
if ($getFileHashCmd) {
  Write-Info ('manifest sha256: {0}' -f (& $getFileHashCmd -Algorithm SHA256 -LiteralPath $manifestPath).Hash.ToLowerInvariant())
}

if ($RequireDomMarker) {
  Write-Info ('marker [{0}]: {1} capture(s) not visible in the screenshotted page' -f $RequireDomMarker, $markerFailed)
}

if ($failed -gt 0) { exit 1 }
# M2-F01: a capture whose marker is missing / hidden / clipped / covered / timed out keeps no PNG and is a failure.
if ($RequireDomMarker -and $markerFailed -gt 0) { exit 1 }
if ($Strict -and ($notReady -gt 0 -or $mismatch -gt 0 -or $fontIssues -gt 0)) { exit 1 }
exit 0
