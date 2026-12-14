$ErrorActionPreference = 'Stop'
$updater = Add-Type -Path @((Join-Path $PSScriptRoot 'CodexUpdater.cs'), (Join-Path $PSScriptRoot 'WindowsInstall.cs')) -PassThru |
  Where-Object Name -eq 'CodexUpdater'
$method = $updater.GetMethod('IsInstalledCodexPath', [System.Reflection.BindingFlags]'NonPublic, Static')
$root = Join-Path $env:LOCALAPPDATA 'Codex'
$cases = @(
  @{ Path = (Join-Path $root 'ChatGPT.exe'); Expected = $true },
  @{ Path = (Join-Path $root 'app-26.917.51856\resources\codex.exe'); Expected = $true },
  @{ Path = (Join-Path $root 'app-26.917.51856\resources\cua_node\bin\node_repl.exe'); Expected = $true },
  @{ Path = (Join-Path $root 'Update.exe'); Expected = $false },
  @{ Path = (Join-Path $env:LOCALAPPDATA 'nvm\node_modules\@openai\codex\codex.exe'); Expected = $false },
  @{ Path = (Join-Path $env:USERPROFILE '.vscode\extensions\openai.chatgpt\codex.exe'); Expected = $false }
)
foreach ($case in $cases) {
  $actual = $method.Invoke($null, [object[]]@("$root", "$($case.Path)"))
  if ($actual -ne $case.Expected) { throw "Wrong process scope: $($case.Path)" }
}

$parseSizes = $updater.GetMethod('ParsePackageSizes', [System.Reflection.BindingFlags]'NonPublic, Static')
$sizes = $parseSizes.Invoke($null, [object[]]@("ABC Codex-1-delta.nupkg 2527973`nDEF Codex-1.nupkg 812534448`n"))
if ($sizes['Codex-1-delta.nupkg'] -ne 2527973 -or $sizes['Codex-1.nupkg'] -ne 812534448) {
  throw 'Wrong RELEASES package sizes'
}
$latestFull = $updater.GetMethod('LatestFullPackage', [System.Reflection.BindingFlags]'NonPublic, Static')
$package = $latestFull.Invoke($null, [object[]]@("AAA Codex-1-delta.nupkg 25`n0123456789abcdef0123456789abcdef01234567 Codex-2-full.nupkg 256`n"))
if ($package.Name -ne 'Codex-2-full.nupkg' -or $package.Size -ne 256) { throw 'Wrong full package selected' }
$compare = $updater.GetMethod('CompareVersions', [System.Reflection.BindingFlags]'NonPublic, Static')
foreach ($case in @(
  @('26.1209.41428-rebuild0001', '26.1209.41427', 1),
  @('26.1209.41428-rebuild0001', '26.1209.41427-r1', 0),
  @('26.1209.41427-r1', '26.1209.41427-r2', -1),
  @('26.1209.22210', '26.1201.41126', 1)
)) {
  $actual = [Math]::Sign([int]$compare.Invoke($null, [object[]]@($case[0], $case[1])))
  if ($actual -ne $case[2]) { throw "Wrong version order: $($case[0]) vs $($case[1])" }
}

$sha = { param($c) ($c * 40) }
$feedReleases = @(
  "$(& $sha 'a') Codex-26.1209.32027-delta.nupkg 35729993",
  "$(& $sha 'b') Codex-26.1209.41427-delta.nupkg 47054360",
  "$(& $sha 'c') Codex-26.1209.41428-rebuild0001-delta.nupkg 1963750",
  "$(& $sha 'd') Codex-26.1209.41428-rebuild0001-full.nupkg 745270140"
) -join "`n"
$manifest = @"
{
  "schemaVersion": 1,
  "latestVersion": "26.1209.41428-rebuild0001",
  "full": { "fileName": "Codex-26.1209.41428-rebuild0001-full.nupkg", "sha1": "$(& $sha 'd')", "size": 745270140, "version": "26.1209.41428-rebuild0001" },
  "deltas": [
    { "fileName": "Codex-26.1209.32027-delta.nupkg", "fromVersion": "26.1209.22210", "sha1": "$(& $sha 'a')", "size": 35729993, "toVersion": "26.1209.32027" },
    { "fileName": "Codex-26.1209.41427-delta.nupkg", "fromVersion": "26.1209.32027", "sha1": "$(& $sha 'b')", "size": 47054360, "toVersion": "26.1209.41427" },
    { "fileName": "Codex-26.1209.41428-rebuild0001-delta.nupkg", "fromVersion": "26.1209.41427", "sha1": "$(& $sha 'c')", "size": 1963750, "toVersion": "26.1209.41428-rebuild0001" }
  ]
}
"@
$plan = $updater.GetMethod('PlanDeltaChain', [System.Reflection.BindingFlags]'NonPublic, Static')
$chain = $plan.Invoke($null, [object[]]@($feedReleases, $manifest, '26.1209.41427'))
if (@($chain).Count -ne 1 -or $chain[0].Name -ne 'Codex-26.1209.41428-rebuild0001-delta.nupkg') { throw 'Wrong single-step delta chain' }
$chain = $plan.Invoke($null, [object[]]@($feedReleases, $manifest, '26.1209.22210'))
if ((@($chain) | ForEach-Object Name) -join ',' -ne 'Codex-26.1209.32027-delta.nupkg,Codex-26.1209.41427-delta.nupkg,Codex-26.1209.41428-rebuild0001-delta.nupkg') {
  throw 'Wrong multi-step delta chain'
}
if ($null -ne $plan.Invoke($null, [object[]]@($feedReleases, $manifest, '26.1201.41126'))) { throw 'A missing delta edge must fall back to the full package' }
if ($null -ne $plan.Invoke($null, [object[]]@($feedReleases, $manifest.Replace('"latestVersion": "26.1209.41428-rebuild0001"', '"latestVersion": "26.1209.41427"'), '26.1209.41427'))) {
  throw 'A stale delta manifest must fall back to the full package'
}
if ($null -ne $plan.Invoke($null, [object[]]@($feedReleases.Replace('745270140', '1000'), $manifest.Replace('745270140', '1000'), '26.1209.22210'))) {
  throw 'A delta chain larger than the full package must not be used'
}
if ($null -ne $plan.Invoke($null, [object[]]@($feedReleases, 'not json', '26.1209.41427'))) { throw 'Invalid manifest must fall back to the full package' }

$localRoot = Join-Path ([IO.Path]::GetTempPath()) ('codex-updater-local-' + [guid]::NewGuid().ToString('N'))
try {
  New-Item -ItemType Directory -Path (Join-Path $localRoot 'packages') | Out-Null
  [IO.File]::WriteAllText((Join-Path $localRoot 'packages\RELEASES'),
    [char]0xFEFF + "$(& $sha 'e') Codex-26.1209.32027.nupkg 10`n$(& $sha 'f') Codex-26.1209.41427.nupkg 11`n$(& $sha 'c') Codex-26.1209.41428-rebuild0001-delta.nupkg 12")
  $latestLocal = $updater.GetMethod('LatestLocalPackage', [System.Reflection.BindingFlags]'NonPublic, Static').Invoke($null, [object[]]@("$localRoot"))
  if ($latestLocal.Version -ne '26.1209.41427' -or $latestLocal.Name -ne 'Codex-26.1209.41427.nupkg') { throw "Wrong installed base package: $($latestLocal.Name)" }

  $downloads = Join-Path $localRoot 'recovery-download'
  New-Item -ItemType Directory -Path $downloads | Out-Null
  foreach ($name in 'Codex-old-full.nupkg', 'Codex-keep-delta.nupkg', 'Codex-keep-delta.nupkg.partial', 'Codex-other.nupkg.partial', 'RELEASES') {
    [IO.File]::WriteAllText((Join-Path $downloads $name), 'x')
  }
  $updater.GetMethod('ClearStaleDownloads', [System.Reflection.BindingFlags]'NonPublic, Static').Invoke($null, [object[]]@("$downloads", [string[]]@('Codex-keep-delta.nupkg'))) | Out-Null
  $left = (Get-ChildItem $downloads | ForEach-Object Name | Sort-Object) -join ','
  if ($left -ne 'Codex-keep-delta.nupkg,Codex-keep-delta.nupkg.partial,RELEASES') { throw "Wrong stale download cleanup: $left" }

  # A package the in-app updater already finished in update-cache is reused without touching the network.
  $content = [Text.Encoding]::ASCII.GetBytes('cached delta package')
  $cachedSha = [BitConverter]::ToString([Security.Cryptography.SHA1]::Create().ComputeHash($content)).Replace('-', '')
  $cachedLine = "$cachedSha Codex-26.1209.41428-rebuild0001-delta.nupkg $($content.Length)"
  $cached = $updater.GetMethod('ParseReleaseLine', [System.Reflection.BindingFlags]'NonPublic, Static').Invoke($null, @($cachedLine))
  New-Item -ItemType Directory -Path (Join-Path $localRoot 'update-cache') | Out-Null
  [IO.File]::WriteAllBytes((Join-Path $localRoot 'update-cache\Codex-26.1209.41428-rebuild0001-delta.nupkg.partial'), $content)
  $download = $updater.GetMethod('DownloadVerified', [System.Reflection.BindingFlags]'NonPublic, Static')
  $download.Invoke($null, @('http://127.0.0.1:9/unreachable', "$localRoot", "$downloads", $cached)) | Out-Null
  if (-not (Test-Path (Join-Path $downloads 'Codex-26.1209.41428-rebuild0001-delta.nupkg')) -or
      (Test-Path (Join-Path $localRoot 'update-cache\Codex-26.1209.41428-rebuild0001-delta.nupkg.partial'))) {
    throw 'Completed update-cache package was not reused'
  }

  # A partial left by an older recovery updater moves into the shared cache instead of restarting.
  Remove-Item (Join-Path $downloads 'Codex-26.1209.41428-rebuild0001-delta.nupkg')
  [IO.File]::WriteAllBytes((Join-Path $downloads 'Codex-26.1209.41428-rebuild0001-delta.nupkg.partial'), $content)
  $download.Invoke($null, @('http://127.0.0.1:9/unreachable', "$localRoot", "$downloads", $cached)) | Out-Null
  if (-not (Test-Path (Join-Path $downloads 'Codex-26.1209.41428-rebuild0001-delta.nupkg')) -or
      (Test-Path (Join-Path $downloads 'Codex-26.1209.41428-rebuild0001-delta.nupkg.partial'))) {
    throw 'Legacy recovery partial was not reused'
  }
} finally {
  Remove-Item -LiteralPath $localRoot -Recurse -Force -ErrorAction SilentlyContinue
}

$packageUrls = $updater.GetMethod('PackageUrls', [System.Reflection.BindingFlags]'NonPublic, Static')
$savedPrefixes = $env:CODEX_REBUILD_UPDATE_PROXY_PREFIXES
$savedFirst = $env:CODEX_REBUILD_UPDATE_PROXY_FIRST
try {
  Remove-Item Env:CODEX_REBUILD_UPDATE_PROXY_PREFIXES, Env:CODEX_REBUILD_UPDATE_PROXY_FIRST -ErrorAction SilentlyContinue
  $urls = @($packageUrls.Invoke($null, @('https://example.test/feed/', 'Codex-1-delta.nupkg')))
  if (($urls -join ' ') -ne 'https://example.test/feed/Codex-1-delta.nupkg https://ghfast.top/https://example.test/feed/Codex-1-delta.nupkg https://gh-proxy.com/https://example.test/feed/Codex-1-delta.nupkg https://ghproxy.net/https://example.test/feed/Codex-1-delta.nupkg') {
    throw "Wrong default package URLs: $urls"
  }
  $env:CODEX_REBUILD_UPDATE_PROXY_PREFIXES = 'https://mirror.test/{url}?x=1;ftp://bad/'
  $env:CODEX_REBUILD_UPDATE_PROXY_FIRST = '1'
  $urls = @($packageUrls.Invoke($null, @('https://example.test/feed', 'Codex-1-delta.nupkg')))
  if (($urls -join ' ') -ne 'https://mirror.test/https://example.test/feed/Codex-1-delta.nupkg?x=1 https://example.test/feed/Codex-1-delta.nupkg') {
    throw "Wrong custom package URLs: $urls"
  }
  $env:CODEX_REBUILD_UPDATE_PROXY_PREFIXES = ''
  Remove-Item Env:CODEX_REBUILD_UPDATE_PROXY_FIRST
  $urls = @($packageUrls.Invoke($null, @('https://example.test/feed', 'Codex-1-delta.nupkg')))
  if ($urls.Count -ne 1) { throw "An empty proxy setting must disable proxies: $urls" }
} finally {
  $env:CODEX_REBUILD_UPDATE_PROXY_PREFIXES = $savedPrefixes
  $env:CODEX_REBUILD_UPDATE_PROXY_FIRST = $savedFirst
}

$isCopy = $updater.GetMethod('IsRecoveryCopy', [System.Reflection.BindingFlags]'NonPublic, Static')
$copyName = 'CodexUpdater-recovery-' + [guid]::NewGuid().ToString('N') + '.exe'
if (-not $isCopy.Invoke($null, @([string](Join-Path ([IO.Path]::GetTempPath()) $copyName))) -or
    $isCopy.Invoke($null, @([string](Join-Path ([IO.Path]::GetTempPath()) 'CodexUpdater-recovery-x.exe'))) -or
    $isCopy.Invoke($null, @([string](Join-Path $env:LOCALAPPDATA "Programs\Codex\$copyName")))) {
  throw 'Wrong recovery copy detection'
}
$stale = Join-Path ([IO.Path]::GetTempPath()) $copyName
$other = Join-Path ([IO.Path]::GetTempPath()) ('CodexUpdater-recovery-keep-' + [guid]::NewGuid().ToString('N') + '.exe')
[IO.File]::WriteAllText($stale, 'x'); [IO.File]::WriteAllText($other, 'x')
try {
  $updater.GetMethod('RemoveStaleRecoveryCopies', [System.Reflection.BindingFlags]'NonPublic, Static').Invoke($null, @()) | Out-Null
  if ((Test-Path $stale) -or -not (Test-Path $other)) { throw 'Wrong stale recovery copy cleanup' }
} finally { Remove-Item -LiteralPath $stale, $other -ErrorAction SilentlyContinue }

# A stamped build reports its release version, and a recovery copy deletes itself after exiting.
$probeExe = Join-Path ([IO.Path]::GetTempPath()) ('CodexUpdater-recovery-' + [guid]::NewGuid().ToString('N') + '.exe')
$probeDir = Join-Path ([IO.Path]::GetTempPath()) ('codex-updater-probe-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $probeDir | Out-Null
try {
  $versionSource = Join-Path $probeDir 'version.cs'
  [IO.File]::WriteAllText($versionSource, "[assembly: System.Reflection.AssemblyInformationalVersion(`"26.1209.41427-r2`")]`n[assembly: System.Reflection.AssemblyFileVersion(`"26.1209.41427.2`")]`n")
  $probeSource = Join-Path $probeDir 'probe.cs'
  [IO.File]::WriteAllText($probeSource, @'
using System.Reflection;
public static class SelfDeleteProbe
{
    public static int Main()
    {
        var updater = typeof(WindowsInstall).Assembly.GetType("CodexUpdater");
        string version = (string)updater.GetMethod("UpdaterVersion", BindingFlags.NonPublic | BindingFlags.Static).Invoke(null, null);
        updater.GetMethod("ScheduleSelfDelete", BindingFlags.NonPublic | BindingFlags.Static).Invoke(null, null);
        return version == "26.1209.41427-r2" ? 0 : 2;
    }
}
'@)
  $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  & $compiler /nologo /target:winexe /main:SelfDeleteProbe "/out:$probeExe" (Join-Path $PSScriptRoot 'CodexUpdater.cs') (Join-Path $PSScriptRoot 'WindowsInstall.cs') $versionSource $probeSource | Out-Null
  if ($LASTEXITCODE -ne 0) { throw 'Self-delete probe compilation failed' }
  $info = [Diagnostics.FileVersionInfo]::GetVersionInfo($probeExe)
  if ($info.ProductVersion -ne '26.1209.41427-r2' -or $info.FileVersion -ne '26.1209.41427.2') {
    throw "Recovery updater version stamp missing: $($info.ProductVersion) / $($info.FileVersion)"
  }
  $probe = Start-Process -FilePath $probeExe -Wait -PassThru
  if ($probe.ExitCode -ne 0) { throw "Recovery updater did not report its stamped version ($($probe.ExitCode))" }
  $deadline = [DateTime]::UtcNow.AddSeconds(20)
  while ((Test-Path -LiteralPath $probeExe) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 250 }
  if (Test-Path -LiteralPath $probeExe) { throw 'Recovery copy did not delete itself after exiting' }
} finally {
  Remove-Item -LiteralPath $probeExe -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $probeDir -Recurse -Force -ErrorAction SilentlyContinue
}

$isUpdater = $updater.GetMethod('IsInstalledUpdaterPath', [System.Reflection.BindingFlags]'NonPublic, Static')
$rootUpdate = Join-Path $root 'Update.exe'
$otherUpdate = Join-Path $env:WINDIR 'Update.exe'
if (-not $isUpdater.Invoke($null, [object[]]@("$root", "$rootUpdate")) -or
    $isUpdater.Invoke($null, [object[]]@("$root", "$otherUpdate"))) {
  throw 'Wrong updater process scope'
}
$createJob = $updater.GetMethod('CreateKillOnCloseJob', [System.Reflection.BindingFlags]'NonPublic, Static')
$assignJob = $updater.GetMethod('AssignProcessToJobObject', [System.Reflection.BindingFlags]'NonPublic, Static')
$closeJob = $updater.GetMethod('CloseHandle', [System.Reflection.BindingFlags]'NonPublic, Static')
$child = Start-Process -FilePath (Join-Path $env:WINDIR 'System32/ping.exe') -ArgumentList '127.0.0.1 -n 30' -WindowStyle Hidden -PassThru
try {
  $job = $createJob.Invoke($null, [object[]]@())
  try {
    if (-not $assignJob.Invoke($null, [object[]]@($job, $child.Handle))) { throw 'Could not assign test process to job' }
  } finally {
    $closeJob.Invoke($null, [object[]]@($job)) | Out-Null
  }
  if (-not $child.WaitForExit(5000)) { throw 'Closing the updater job left its child running' }
} finally {
  if (-not $child.HasExited) { $child.Kill() }
  $child.Dispose()
}
$format = $updater.GetMethod('FormatProgress', [System.Reflection.BindingFlags]'NonPublic, Static')
$bar = $format.Invoke($null, [object[]]@([long]1048576, [long]4194304))
if ($bar -notmatch '\[#{7}-{23}\] 25% \(1\.0/4\.0 MB\)') { throw "Wrong progress bar: $bar" }

$readLines = $updater.GetMethod('ReadNewLogLines', [System.Reflection.BindingFlags]'NonPublic, Static')
$logFile = Join-Path ([IO.Path]::GetTempPath()) ("codex-updater-test-" + [guid]::NewGuid().ToString('N') + '.log')
try {
  [IO.File]::WriteAllText($logFile, "Downloading file: pkg")
  $arguments = [object[]]@("$logFile", [long]0, [string]::Empty)
  if (@($readLines.Invoke($null, $arguments)).Count -ne 0) { throw 'Incomplete log line was consumed' }
  [IO.File]::AppendAllText($logFile, ".nupkg`nInstalling files`n")
  $lines = @($readLines.Invoke($null, $arguments))
  if ($lines.Count -ne 2 -or $lines[0] -ne 'Downloading file: pkg.nupkg' -or $lines[1] -ne 'Installing files') {
    throw 'Incremental log lines were read incorrectly'
  }
} finally {
  Remove-Item -LiteralPath $logFile -ErrorAction SilentlyContinue
}

$downloadAttempt = $updater.GetMethod('DownloadAttempt', [System.Reflection.BindingFlags]'NonPublic, Static')
$bytes = [byte[]](0..255)
$socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
$socket.Start()
$port = ([Net.IPEndPoint]$socket.LocalEndpoint).Port
$socket.Stop()
$server = Start-ThreadJob -ArgumentList $port, $bytes -ScriptBlock {
  param($port, $bytes)
  $listener = [Net.HttpListener]::new()
  $listener.Prefixes.Add("http://127.0.0.1:$port/")
  $listener.Start()
  try {
    for ($attempt = 0; $attempt -lt 2; $attempt++) {
      $context = $listener.GetContext()
      $response = $context.Response
      if ($attempt -eq 0) {
        $response.ContentLength64 = $bytes.Length
        $response.OutputStream.Write($bytes, 0, 100)
        $response.Abort()
      } else {
        if ($context.Request.Headers['Range'] -ne 'bytes=100-') { throw 'Resume request omitted byte range' }
        $response.StatusCode = 206
        $response.AddHeader('Content-Range', 'bytes 100-255/256')
        $response.ContentLength64 = 156
        $response.OutputStream.Write($bytes, 100, 156)
        $response.Close()
      }
    }
  } finally { $listener.Stop(); $listener.Close() }
}
$partial = Join-Path ([IO.Path]::GetTempPath()) ("codex-updater-test-" + [guid]::NewGuid().ToString('N') + '.partial')
try {
  Start-Sleep -Milliseconds 500
  try { $downloadAttempt.Invoke($null, [object[]]@("http://127.0.0.1:$port/package.nupkg", "$partial", [long]256)) | Out-Null } catch {}
  if ((Get-Item $partial).Length -ne 100) { throw 'Interrupted download did not retain partial data' }
  $downloadAttempt.Invoke($null, [object[]]@("http://127.0.0.1:$port/package.nupkg", "$partial", [long]256)) | Out-Null
  if ([Convert]::ToBase64String([IO.File]::ReadAllBytes($partial)) -ne [Convert]::ToBase64String($bytes)) {
    throw 'Resumed download content differs'
  }
  if (-not (Wait-Job $server -Timeout 5)) { throw 'Test HTTP server did not finish' }
  Receive-Job $server -ErrorAction Stop | Out-Null
} finally {
  Stop-Job $server -ErrorAction SilentlyContinue
  Remove-Job $server -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $partial -ErrorAction SilentlyContinue
}
$guiExe = Join-Path ([IO.Path]::GetTempPath()) ('codex-updater-gui-test-' + [guid]::NewGuid().ToString('N') + '.exe')
try {
  $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
  & $compiler /nologo /target:winexe "/out:$guiExe" (Join-Path $PSScriptRoot 'CodexUpdater.cs') (Join-Path $PSScriptRoot 'WindowsInstall.cs')
  if ($LASTEXITCODE -ne 0) { throw 'GUI updater compilation failed' }
  $pe = [IO.File]::ReadAllBytes($guiExe)
  $peOffset = [BitConverter]::ToInt32($pe, 0x3c)
  if ([BitConverter]::ToUInt16($pe, $peOffset + 24 + 68) -ne 2) { throw 'Maintenance executable still uses the console subsystem' }
  # Missing arguments must exit before recovery can allocate a console or access the installation.
  $child = Start-Process -FilePath $guiExe -ArgumentList '--maintenance-cleanup' -Wait -PassThru
  try { if ($child.ExitCode -ne 1) { throw 'GUI maintenance did not reject missing arguments' } } finally { $child.Dispose() }
} finally {
  Remove-Item -LiteralPath $guiExe -ErrorAction SilentlyContinue
}
Write-Output 'CodexUpdater process scope, feed parsing, delta planning, download cleanup, resumable download, log reading, and GUI maintenance entry passed'
