$ErrorActionPreference = 'Stop'
# End-to-end: a real Squirrel install at 1.0.0 is upgraded to 2.0.0 by the recovery updater
# through the delta package only; the full 2.0.0 package must never be downloaded.
$testId = [guid]::NewGuid().ToString('N').Substring(0, 12)
# Squirrel reads the version from the trailing digits of a package file name, so the id must end in a letter.
$packageName = "CodexDelta${testId}Fixture"
$temporary = Join-Path ([IO.Path]::GetTempPath()) "codex-delta-tests-$testId"
$compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$vendor = Join-Path $PSScriptRoot '..\node_modules\electron-winstaller\vendor'
$root = Join-Path $env:LOCALAPPDATA $packageName
$registryPath = "Software\Microsoft\Windows\CurrentVersion\Uninstall\$packageName"
$updater = Add-Type -Path @((Join-Path $PSScriptRoot 'CodexUpdater.cs'), (Join-Path $PSScriptRoot 'WindowsInstall.cs')) -PassThru |
  Where-Object Name -eq 'CodexUpdater'
$flags = [System.Reflection.BindingFlags]'NonPublic, Static'
New-Item -ItemType Directory -Path $temporary | Out-Null
$server = $null
try {
  $app = Join-Path $temporary 'app'
  $feed = Join-Path $temporary 'feed'
  New-Item -ItemType Directory -Path $app, $feed | Out-Null
  $stubSource = Join-Path $temporary 'stub.cs'
  'public class Stub { public static int Main(string[] args) { return 0; } }' | Set-Content -LiteralPath $stubSource
  & $compiler /nologo /target:winexe "/out:$(Join-Path $app "$packageName.exe")" $stubSource
  if ($LASTEXITCODE -ne 0) { throw 'Stub compilation failed' }
  # A large, mostly unchanged payload makes the delta much smaller than the full package.
  $random = [Random]::new(7)
  $payload = [byte[]]::new(4MB)
  $random.NextBytes($payload)
  foreach ($version in @('1.0.0', '2.0.0')) {
    [IO.File]::WriteAllBytes((Join-Path $app 'payload.bin'), $payload)
    [IO.File]::WriteAllText((Join-Path $app 'version.txt'), $version)
    $nuspec = Join-Path $temporary "$packageName.nuspec"
    [IO.File]::WriteAllText($nuspec, "<package><metadata><id>$packageName</id><version>$version</version><authors>Codex tests</authors><description>Delta fixture</description></metadata><files><file src=`"$app\**`" target=`"lib\net45`"/></files></package>")
    & (Join-Path $vendor 'nuget.exe') pack $nuspec -OutputDirectory $temporary -NoDefaultExcludes | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Fixture package $version failed" }
    & (Join-Path $vendor 'Squirrel.exe') --releasify (Join-Path $temporary "$packageName.$version.nupkg") --releaseDir $feed --no-msi | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Fixture release $version failed" }
    if ($version -eq '1.0.0') {
      $install = Start-Process -FilePath (Join-Path $feed 'Setup.exe') -ArgumentList '--silent' -Wait -PassThru
      if ($install.ExitCode -ne 0) { throw "Fixture install returned $($install.ExitCode)" }
      $deadline = [DateTime]::UtcNow.AddSeconds(60)
      while (-not (Test-Path (Join-Path $root 'app-1.0.0\version.txt')) -and [DateTime]::UtcNow -lt $deadline) { Start-Sleep -Milliseconds 200 }
      if (-not (Test-Path (Join-Path $root 'app-1.0.0\version.txt'))) { throw 'Fixture 1.0.0 was not installed' }
    }
  }
  $releases = [IO.File]::ReadAllText((Join-Path $feed 'RELEASES'))
  # The recovery updater only understands "Codex-" package names, like the real feed.
  foreach ($file in Get-ChildItem $feed -Filter "$packageName-*.nupkg") {
    Rename-Item -LiteralPath $file.FullName -NewName ($file.Name -replace "^$packageName-", 'Codex-')
  }
  $releases = $releases.Replace("$packageName-", 'Codex-')
  [IO.File]::WriteAllText((Join-Path $feed 'RELEASES'), $releases)
  $localReleases = Join-Path $root 'packages\RELEASES'
  [IO.File]::WriteAllText($localReleases, [IO.File]::ReadAllText($localReleases).Replace("$packageName-", 'Codex-'))
  foreach ($file in Get-ChildItem (Join-Path $root 'packages') -Filter "$packageName-*.nupkg") {
    Rename-Item -LiteralPath $file.FullName -NewName ($file.Name -replace "^$packageName-", 'Codex-')
  }
  $entries = @{}
  foreach ($line in $releases -split "`n") {
    $parts = $line.Trim().TrimStart([char]0xFEFF) -split ' '
    if ($parts.Count -eq 3) { $entries[$parts[1]] = @{ sha1 = $parts[0]; size = [long]$parts[2] } }
  }
  $full = $entries['Codex-2.0.0-full.nupkg']; $delta = $entries['Codex-2.0.0-delta.nupkg']
  if (-not $full -or -not $delta) { throw "Squirrel did not produce full and delta 2.0.0 packages: $($entries.Keys -join ', ')" }
  if ($delta.size -ge $full.size) { throw 'Fixture delta is not smaller than the full package' }
  @"
{ "schemaVersion": 1, "latestVersion": "2.0.0",
  "full": { "fileName": "Codex-2.0.0-full.nupkg", "sha1": "$($full.sha1)", "size": $($full.size), "version": "2.0.0" },
  "deltas": [ { "fileName": "Codex-2.0.0-delta.nupkg", "fromVersion": "1.0.0", "sha1": "$($delta.sha1)", "size": $($delta.size), "toVersion": "2.0.0" } ] }
"@ | Set-Content -LiteralPath (Join-Path $feed 'delta-chain.json') -Encoding utf8NoBOM

  $socket = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $socket.Start(); $port = ([Net.IPEndPoint]$socket.LocalEndpoint).Port; $socket.Stop()
  $requestLog = Join-Path $temporary 'requests.txt'
  # Out-of-process server: an in-process thread job blocked in GetContext() stalls the Update.exe launch.
  $server = Start-Job -ArgumentList $port, $feed, $requestLog -ScriptBlock {
    param($port, $feed, $requestLog)
    $listener = [Net.HttpListener]::new()
    $listener.Prefixes.Add("http://127.0.0.1:$port/")
    $listener.Start()
    try {
      while ($true) {
        $context = $listener.GetContext()
        $name = [Uri]::UnescapeDataString($context.Request.Url.AbsolutePath.TrimStart('/'))
        Add-Content -LiteralPath $requestLog -Value $name
        $path = Join-Path $feed $name
        if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { $context.Response.StatusCode = 404; $context.Response.Close(); continue }
        $bytes = [IO.File]::ReadAllBytes($path)
        $context.Response.ContentLength64 = $bytes.Length
        $context.Response.OutputStream.Write($bytes, 0, $bytes.Length)
        $context.Response.Close()
      }
    } finally { $listener.Stop() }
  }
  $feedUrl = "http://127.0.0.1:$port"
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  while (-not (Test-Path -LiteralPath $requestLog)) {
    try { Invoke-WebRequest "$feedUrl/RELEASES" -UseBasicParsing | Out-Null } catch { }
    if ([DateTime]::UtcNow -gt $deadline) { throw 'Fixture feed server did not start' }
    Start-Sleep -Milliseconds 300
  }
  # Leftovers from earlier in-app and recovery runs: only the not-yet-installed 3.0.0 cache may survive.
  $cache = Join-Path $root 'update-cache'
  New-Item -ItemType Directory -Path $cache, (Join-Path $root 'recovery-download') -Force | Out-Null
  foreach ($name in 'Codex-0.9.0-delta.nupkg.partial', 'Codex-1.0.0-full.nupkg.partial', 'Codex-3.0.0-delta.nupkg.partial', 'notes.txt') {
    [IO.File]::WriteAllText((Join-Path $cache $name), 'x')
  }
  [IO.File]::WriteAllText((Join-Path $root 'recovery-download\Codex-0.5.0-full.nupkg'), 'stale recovery download')
  $remote = $updater.GetMethod('ReadReleaseFeed', $flags).Invoke($null, @($feedUrl))
  $local = $updater.GetMethod('PrepareLocalFeed', $flags).Invoke($null, @("$root", $feedUrl, $remote, $true))
  if (Test-Path (Join-Path $root 'recovery-download\Codex-0.5.0-full.nupkg')) { throw 'Stale recovery download was kept in the local feed' }
  if (Test-Path (Join-Path $cache 'Codex-2.0.0-delta.nupkg.partial')) { throw 'Verified delta was left in update-cache' }
  if (-not $local.Delta) { throw 'Recovery updater did not choose the delta package' }
  $sizes = $updater.GetMethod('ParsePackageSizes', $flags).Invoke($null, @($remote))
  $requested = Get-Content -LiteralPath $requestLog
  Stop-Job $server; Remove-Job $server -Force; $server = $null
  $updateError = $updater.GetMethod('RunUpdate', $flags).Invoke($null, @([string](Join-Path $root "Update.exe"), [string]$local.Directory, [string]$root, $sizes,
    [string](Join-Path $root "Squirrel-Update.log"), $null))
  if ($null -ne $updateError) { throw "Delta update failed: $updateError" }
  if ([IO.File]::ReadAllText((Join-Path $root 'app-2.0.0\version.txt')) -ne '2.0.0') { throw 'Delta update did not install 2.0.0' }
  if ([IO.File]::ReadAllBytes((Join-Path $root 'app-2.0.0\payload.bin')).Length -ne $payload.Length) { throw 'Delta update produced a wrong payload' }
  if ($requested -contains 'Codex-2.0.0-full.nupkg') { throw 'The full package was downloaded although the delta chain applied' }
  if ($requested -notcontains 'Codex-2.0.0-delta.nupkg') { throw 'The delta package was not downloaded' }
  $updater.GetMethod('FinishRecoveryCleanup', $flags).Invoke($null, @([string]$root)) | Out-Null
  if (Test-Path (Join-Path $root 'recovery-download')) { throw 'recovery-download was not removed after the update' }
  $kept = (Get-ChildItem $cache | ForEach-Object Name | Sort-Object) -join ','
  if ($kept -ne 'Codex-3.0.0-delta.nupkg.partial,notes.txt') { throw "Wrong update-cache cleanup: $kept" }
  Write-Output ("Recovery delta update passed: 1.0.0 -> 2.0.0 with {0:N0} delta bytes instead of {1:N0} full bytes" -f $delta.size, $full.size)
} finally {
  if ($server) { Stop-Job $server -ErrorAction SilentlyContinue; Remove-Job $server -Force -ErrorAction SilentlyContinue }
  if (Test-Path (Join-Path $root 'Update.exe')) {
    Start-Process -FilePath (Join-Path $root 'Update.exe') -ArgumentList '--uninstall' -Wait -WindowStyle Hidden -ErrorAction SilentlyContinue
  }
  [Microsoft.Win32.Registry]::CurrentUser.DeleteSubKeyTree($registryPath, $false)
  foreach ($path in @($root, $temporary)) {
    $resolved = [IO.Path]::GetFullPath($path)
    if ($resolved -notlike "*$testId*") { throw "Unexpected cleanup path: $resolved" }
    Remove-Item -LiteralPath $resolved -Recurse -Force -ErrorAction SilentlyContinue
  }
}
