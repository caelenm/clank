<#
  clank for Windows: starts and stops the containers, and opens clank's window. It never sends the
  agent a prompt or changes a setting: that's what clank's own window is for.

    clank.ps1 [open]          Start Docker Desktop and clank if needed, then open clank's window
                              (the Start menu shortcut). The first time, also downloads clank.
    clank.ps1 stop            Stop clank (Docker Desktop keeps running)
    clank.ps1 status          What's running
    clank.ps1 logs [service]  The containers' logs
    clank.ps1 apply           Recreate what changed (after Settings -> Folders; run by the host helper)
    clank.ps1 signout-all     Sign every clank window out
    clank.ps1 uninstall [-RemoveData]
                              Remove clank's containers (and with -RemoveData, its volumes and settings)
    clank.ps1 shortcut        Add clank to the Start menu (when running from a clone, without the installer)
    clank.ps1 install-docker  (Administrator) Install WSL and Docker Desktop. Run by the installer.

  Your data: Docker volumes clank_* and %LOCALAPPDATA%\Clank (settings, shared folders, the .env with
  the server password and the host helper's token, readable only by you).
#>
param(
  [Parameter(Position = 0)][string]$Command = "open",
  [Parameter(Position = 1)][string]$Arg = "",
  [switch]$RemoveData,
  [string]$ForUser = ""
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version 3
. (Join-Path $PSScriptRoot "clank-common.ps1")

$DataDir = Join-Path $env:LOCALAPPDATA "Clank"
$EnvFile = Join-Path $DataDir ".env"
$FoldersFile = Join-Path $DataDir "folders.json"
$ComposeFile = Join-Path $PSScriptRoot "docker-compose.yml"
$Version = (Get-Content (Join-Path $PSScriptRoot "VERSION") -Raw).Trim()
$DockerDesktop = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"

# ---------------------------------------------------------------------------------------------
# A small "Starting clank..." window while Docker and the containers come up (the shortcut runs
# this script without a console).

Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$script:Splash = $null
function Show-Status([string]$text) {
  if (-not $script:Splash) {
    $f = New-Object System.Windows.Forms.Form -Property @{
      Text = "clank"; Width = 420; Height = 130; StartPosition = "CenterScreen"; FormBorderStyle = "FixedDialog"
      MaximizeBox = $false; MinimizeBox = $false; TopMost = $true; BackColor = [System.Drawing.Color]::FromArgb(31, 31, 31)
    }
    $icon = Join-Path $PSScriptRoot "clank.ico"
    if (Test-Path $icon) { $f.Icon = New-Object System.Drawing.Icon($icon) }
    $l = New-Object System.Windows.Forms.Label -Property @{
      Dock = "Fill"; TextAlign = "MiddleCenter"; ForeColor = [System.Drawing.Color]::Gainsboro; Font = New-Object System.Drawing.Font("Segoe UI", 10)
    }
    $f.Controls.Add($l)
    $f.Show()
    $script:Splash = @{ Form = $f; Label = $l }
  }
  $script:Splash.Label.Text = $text
  [System.Windows.Forms.Application]::DoEvents()
}
function Hide-Status { if ($script:Splash) { $script:Splash.Form.Close(); $script:Splash = $null } }
function Wait-Tick([int]$ms = 1000) {
  $end = [DateTime]::Now.AddMilliseconds($ms)
  while ([DateTime]::Now -lt $end) { [System.Windows.Forms.Application]::DoEvents(); Start-Sleep -Milliseconds 100 }
}
function Fail([string]$text) {
  Hide-Status
  [void][System.Windows.Forms.MessageBox]::Show($text, "clank", "OK", "Error")
  exit 1
}

# ---------------------------------------------------------------------------------------------
# Docker

function Find-Docker {
  $cmd = Get-Command docker.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $p = Join-Path $env:ProgramFiles "Docker\Docker\resources\bin\docker.exe"
  if (Test-Path $p) { return $p }
  return $null
}
$Docker = Find-Docker

function Invoke-Docker {
  # Native stderr must not become a terminating error under $ErrorActionPreference = Stop.
  $old = $ErrorActionPreference; $ErrorActionPreference = "Continue"
  try { $out = & $Docker @args 2>&1 | ForEach-Object { "$_" } } finally { $ErrorActionPreference = $old }
  return @{ Code = $LASTEXITCODE; Out = ($out -join "`n") }
}

function Test-DockerUp { if (-not $Docker) { return $false }; return (Invoke-Docker info --format "{{.ServerVersion}}").Code -eq 0 }

function Start-DockerDesktop {
  if (Test-DockerUp) { return }
  if (-not (Test-Path $DockerDesktop)) { Fail "Docker Desktop isn't installed. Run the clank installer again; it installs Docker Desktop for you." }
  Show-Status "Starting Docker Desktop..."
  Start-Process $DockerDesktop | Out-Null
  $deadline = [DateTime]::Now.AddMinutes(5)
  while ([DateTime]::Now -lt $deadline) {
    if (-not $script:Docker) { $script:Docker = Find-Docker }
    # Up for 15 seconds in a row: on its first start Docker Desktop answers, then restarts itself.
    if (Test-DockerUp) {
      $steady = $true
      for ($i = 0; $i -lt 5; $i++) { Wait-Tick 3000; if (-not (Test-DockerUp)) { $steady = $false; break } }
      if ($steady) { return }
    }
    Wait-Tick 2000
  }
  Fail "Docker Desktop didn't start within 5 minutes. Open Docker Desktop, finish anything it asks (accepting its terms, a WSL update, a restart), then open clank again."
}

function Invoke-Compose {
  $files = @("-f", $ComposeFile)
  if ((Test-Path $FoldersFile) -and ((Get-Content $FoldersFile -Raw) -match '"server"')) { $files += @("-f", $FoldersFile) }
  return Invoke-Docker compose -p clank --env-file $EnvFile @files @args
}

# ---------------------------------------------------------------------------------------------
# Setup: the .env (secrets, ports, version), on the first run and after an update.

function Test-PortFree([int]$port) {
  try { $l = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $port); $l.Start(); $l.Stop(); return $true } catch { return $false }
}

function Initialize-Clank {
  $config = Read-ClankEnv $EnvFile
  $changed = $false
  if (-not $config["APP_PASSWORD"]) { $config["APP_PASSWORD"] = New-ClankSecret; $changed = $true }
  if (-not $config["CLANK_HOST_TOKEN"]) { $config["CLANK_HOST_TOKEN"] = New-ClankSecret; $changed = $true }
  if (-not $config["CLANK_PORT"]) {
    $p = 8517; while (-not (Test-PortFree $p) -and $p -lt 8600) { $p += 2 }
    $config["CLANK_PORT"] = "$p"; $config["CLANK_HOST_PORT"] = "$($p + 1)"; $changed = $true
  }
  if (-not $config["CLANK_SERVER_IMAGE"]) {
    $config["CLANK_SERVER_IMAGE"] = if ($config["CLANK_VERSION"]) { "server" } else { "server-core" }
    $changed = $true
  }
  if (-not $config["COMPOSE_PROFILES"]) {
    $config["COMPOSE_PROFILES"] = if ($config["CLANK_VERSION"]) { "voice" } else { "core" }
    $changed = $true
  }
  if ($config["CLANK_VERSION"] -ne $Version) { $config["CLANK_VERSION"] = $Version; $changed = $true }
  if ($changed) { Write-ClankEnv $EnvFile $config }
  if (-not (Test-Path $FoldersFile)) { Write-ClankFoldersOverride -Grants @() -DataDir $DataDir }
  return $config
}

function Test-VoiceEnabled($config) {
  $profiles = if ($env:COMPOSE_PROFILES) { $env:COMPOSE_PROFILES } else { $config["COMPOSE_PROFILES"] }
  return (-not $profiles -or $profiles -match '(^|,)(voice|\*)(,|$)')
}

function Test-ImagesPresent($config) {
  $reg = if ($config["CLANK_REGISTRY"]) { $config["CLANK_REGISTRY"] } else { "ghcr.io/caelenm" }
  foreach ($n in "server", "gateway", "egress", "speech") {
    if ($n -eq "server" -and $config["CLANK_SERVER_IMAGE"] -eq "server-core") { $n = "server-core" }
    if ($n -eq "speech" -and -not (Test-VoiceEnabled $config)) { continue }
    if ((Invoke-Docker image inspect --format "{{.Id}}" "$reg/clank-${n}:$Version").Code -ne 0) { return $false }
  }
  return $true
}

# Runs a script block as a job while the status window counts the minutes. Returns its output.
function Invoke-WithProgress([string]$text, [scriptblock]$block, [object[]]$arguments) {
  $job = Start-Job -ScriptBlock $block -ArgumentList $arguments
  $start = [DateTime]::Now
  while ($job.State -eq "Running") {
    Show-Status ("$text {0} min" -f [int]([DateTime]::Now - $start).TotalMinutes)
    Wait-Tick 1000
  }
  $out = Receive-Job $job -ErrorAction SilentlyContinue 2>&1 | Out-String
  Remove-Job $job -Force
  return $out
}

# When the images can't be pulled (offline registry, private packages): build them here from this
# version's source on GitHub. Slow (20-40 minutes), but needs no account anywhere.
function Build-Images($config) {
  $reg = if ($config["CLANK_REGISTRY"]) { $config["CLANK_REGISTRY"] } else { "ghcr.io/caelenm" }
  $src = Join-Path $DataDir "source"
  $log = Join-Path $DataDir "build.log"
  # Run from a clone of the repo (windows\clank.ps1 next to apps\clank): build that checkout.
  $checkout = Join-Path (Split-Path $PSScriptRoot -Parent) "apps\clank"
  if (-not (Test-Path (Join-Path $checkout "Dockerfile"))) { $checkout = "" }
  $out = Invoke-WithProgress "Building clank $Version on this PC (first run only, 20-40 minutes)..." {
    param($docker, $version, $reg, $src, $log, $checkout, $voice, $serverImage)
    $ErrorActionPreference = "Continue"
    $context = $checkout
    if (-not $context) {
      Remove-Item -Recurse -Force $src -ErrorAction SilentlyContinue
      New-Item -ItemType Directory -Path $src | Out-Null
      $tgz = Join-Path $src "clank.tar.gz"
      Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/caelenm/clank/archive/refs/tags/v$version.tar.gz" -OutFile $tgz
      & tar.exe -xzf $tgz -C $src --strip-components=1
      if ($LASTEXITCODE) { "unpacking the source failed"; return }
      $context = Join-Path $src "apps\clank"
    }
    foreach ($t in "egress", "gateway", "speech", "server") {
      if ($t -eq "server" -and $serverImage -eq "server-core") { $t = "server-core" }
      if ($t -eq "speech" -and -not $voice) { continue }
      & $docker image inspect "$reg/clank-${t}:$version" *> $null
      if ($LASTEXITCODE -eq 0) { continue }
      # Twice: a build that dies because Docker Desktop restarted under it gets one more go.
      for ($try = 1; $try -le 2; $try++) {
        & $docker build --target $t -t "$reg/clank-${t}:$version" $context *>> $log
        if ($LASTEXITCODE -eq 0) { break }
        if ($try -eq 2) { "building $t failed (see $log)"; return }
        for ($w = 0; $w -lt 60; $w++) { Start-Sleep 5; & $docker info *> $null; if ($LASTEXITCODE -eq 0) { break } }
      }
    }
    if (-not $checkout) { Remove-Item -Recurse -Force $src -ErrorAction SilentlyContinue }
  } @($Docker, $Version, $reg, $src, $log, $checkout, (Test-VoiceEnabled $config), $config["CLANK_SERVER_IMAGE"])
  return $out
}

function Test-ReleaseImages($config) {
  $reg = if ($config["CLANK_REGISTRY"]) { $config["CLANK_REGISTRY"] } else { "ghcr.io/caelenm" }
  foreach ($target in "server","gateway","egress","speech") {
    if ($target -eq "server" -and $config["CLANK_SERVER_IMAGE"] -eq "server-core") { $target = "server-core" }
    if ($target -eq "speech" -and -not (Test-VoiceEnabled $config)) { continue }
    $name = "$reg/clank-$target"
    $key = ("CLANK_PIN_" + $target.Replace("-", "_") + "_" + $Version.Replace(".", "_")).ToUpperInvariant()
    $refs = Invoke-Docker image inspect --format "{{range .RepoDigests}}{{println .}}{{end}}" "${name}:$Version"
    if ($refs.Code -ne 0) { return $false }
    if (-not $refs.Out.Trim() -and $env:CLANK_BUILD_FROM_SOURCE -eq "1") { continue }
    $pin = $config[$key]
    if (-not $pin) {
      $index = Invoke-Docker buildx imagetools inspect "${name}:$Version"
      if ($index.Code -ne 0 -or $index.Out -notmatch '(?m)^Digest:\s+(sha256:[a-f0-9]{64})\s*$') { return $false }
      $pin = "$name@" + $Matches[1]
    }
    if (($refs.Out -split "\r?\n") -cnotcontains $pin) { return $false }
    if ($config[$key] -ne $pin) { $config[$key] = $pin; Write-ClankEnv $EnvFile $config }
  }
  return $true
}

function Restore-HealthyRelease($config, $message) {
  $healthy = $config["CLANK_HEALTHY_VERSION"]
  if ($env:CLANK_ROLLBACK -ne "1" -and $healthy -and $healthy -ne $Version -and $healthy -eq $config["CLANK_PREVIOUS_VERSION"]) {
    Show-Status "Failed to start $Version. Restoring $healthy..."
    $old = $env:CLANK_ROLLBACK
    try { $env:CLANK_ROLLBACK = "1"; return Start-Clank } finally { $env:CLANK_ROLLBACK = $old }
  }
  Fail $message
}

function Start-Clank {
  $previous = Read-ClankEnv $EnvFile
  if ($previous["CLANK_SERVER_IMAGE"] -eq "server-core" -and $env:CLANK_ROLLBACK -ne "1" -and
      (Invoke-Docker cp clank-gateway:/state/install-documents -).Code -eq 0) {
    $previous["CLANK_SERVER_IMAGE"] = "server"
    Write-ClankEnv $EnvFile $previous
  }
  if ($previous["COMPOSE_PROFILES"] -eq "core" -and $env:CLANK_ROLLBACK -ne "1" -and
      (Invoke-Docker cp clank-gateway:/state/install-voice -).Code -eq 0) {
    $previous["COMPOSE_PROFILES"] = "voice"
    Write-ClankEnv $EnvFile $previous
  }
  if ($env:CLANK_ROLLBACK -eq "1") {
    $script:Version = $previous["CLANK_PREVIOUS_VERSION"]
    if ($Version -notmatch '^\d+\.\d+\.\d+$' -or -not (Test-ImagesPresent $previous)) { Fail "No previous cached release is available." }
  } elseif ($previous["CLANK_VERSION"] -and $previous["CLANK_VERSION"] -ne $Version -and $previous["CLANK_VERSION"] -eq $previous["CLANK_HEALTHY_VERSION"]) {
    $previous["CLANK_PREVIOUS_VERSION"] = $previous["CLANK_VERSION"]
    Write-ClankEnv $EnvFile $previous
  }
  $config = Initialize-Clank
  if (-not (Test-ImagesPresent $config)) {
    $out = ""
    foreach ($attempt in 1..3) {
      $out = Invoke-WithProgress "Downloading clank $Version (attempt $attempt of 3)..." {
        param($d, $e, $f) & $d compose -p clank --env-file $e -f $f pull 2>&1
      } @($Docker, $EnvFile, $ComposeFile)
      if (Test-ImagesPresent $config) { break }
      if ($attempt -lt 3) { Start-Sleep -Seconds 2 }
    }
    if (-not (Test-ImagesPresent $config)) {
      if ($env:CLANK_BUILD_FROM_SOURCE -ne "1") {
        Fail "Could not download all images for $Version. Check registry access, disk space and Docker, then retry. To opt into a 20-40 minute local build set CLANK_BUILD_FROM_SOURCE=1 and relaunch.`n$out"
      }
      $out += Build-Images $config
      if (-not (Test-ImagesPresent $config)) { Fail "Couldn't download or build clank:`n`n$out" }
    }
  }
  if (-not (Test-ReleaseImages $config)) { return Restore-HealthyRelease $config "Image digest verification failed. Check registry access and Docker Buildx." }
  Show-Status "Starting clank..."
  $r = Invoke-Compose up -d --remove-orphans
  if ($r.Code -ne 0) { return Restore-HealthyRelease $config "clank didn't start:`n`n$($r.Out)" }
  # Ready when the gateway serves its UI (it answers 503 until it has found the sandbox).
  $url = "http://127.0.0.1:$($config['CLANK_PORT'])/manifest.webmanifest"
  $deadline = [DateTime]::Now.AddMinutes(3)
  while ([DateTime]::Now -lt $deadline) {
    try { if ((Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 3).StatusCode -eq 200) { if ($config["CLANK_HEALTHY_VERSION"] -ne $Version) { $config["CLANK_HEALTHY_VERSION"] = $Version; Write-ClankEnv $EnvFile $config }; return $config } } catch {}
    Wait-Tick 1000
  }
  return Restore-HealthyRelease $config "clank started but isn't answering. See: clank.ps1 logs gateway"
}

function Stop-HostHelper {
  Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe'" | Where-Object { $_.CommandLine -like "*clank-host.ps1*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
}

function Start-HostHelper {
  $script = Join-Path $PSScriptRoot "clank-host.ps1"
  # A fresh one each time: one left from before (an older copy of clank, or another .env's port and
  # token) would hold the mutex below while the gateway calls a port nobody answers.
  Stop-HostHelper
  # One instance per user (it holds a named mutex); a second simply exits.
  Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", "`"$script`"") | Out-Null
}

function Find-Browser {
  foreach ($p in @("${env:ProgramFiles(x86)}\Microsoft\Edge\Application\msedge.exe", "$env:ProgramFiles\Microsoft\Edge\Application\msedge.exe",
      "$env:ProgramFiles\Google\Chrome\Application\chrome.exe", "${env:ProgramFiles(x86)}\Google\Chrome\Application\chrome.exe", "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe")) {
    if ($p -and (Test-Path $p)) { return $p }
  }
  return $null
}

function Open-Window($config) {
  Show-Status "Opening clank..."
  # A one-time sign-in for this window (good for a minute). It goes in the URL's fragment, which the
  # browser never sends to the server.
  $r = Invoke-Docker exec clank-gateway node /app/pair.mjs
  if ($r.Code -ne 0) { Fail "Couldn't sign the window in:`n`n$($r.Out)" }
  $token = ($r.Out -split "`n")[-1].Trim()
  $url = "http://localhost:$($config['CLANK_PORT'])/clank/pair#t=$token"
  $browser = Find-Browser
  Hide-Status
  if ($browser) {
    # clank's own browser profile: its sign-in cookie lives only there, away from the sites you browse.
    $windowProfile = Join-Path $DataDir "Window"
    Start-Process $browser -ArgumentList @("--user-data-dir=`"$windowProfile`"", "--app=$url", "--no-first-run", "--no-default-browser-check", "--disable-sync") | Out-Null
  } else {
    Start-Process $url | Out-Null
  }
}

# ---------------------------------------------------------------------------------------------
# Administrator: WSL and Docker Desktop (the installer runs this elevated when Docker is missing).
# Exit codes: 0 done, 3010 done but Windows must restart, 1 failed.

function Install-Docker {
  $principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { Write-Error "install-docker needs Administrator"; exit 1 }
  $reboot = $false
  $log = Join-Path $env:TEMP "clank-install-docker.log"
  Start-Transcript -Path $log -Append | Out-Null
  try {
    & wsl.exe --status *> $null
    if ($LASTEXITCODE -ne 0) {
      Write-Host "Installing WSL..."
      & wsl.exe --install --no-distribution
      if ($LASTEXITCODE -ne 0) { throw "wsl --install failed ($LASTEXITCODE)" }
      $reboot = $true
    }
    if (-not (Test-Path $DockerDesktop)) {
      $dir = Join-Path $env:TEMP ("clank-docker-" + [guid]::NewGuid().ToString("N"))
      New-Item -ItemType Directory -Path $dir | Out-Null
      $exe = Join-Path $dir "Docker Desktop Installer.exe"
      Write-Host "Downloading Docker Desktop..."
      Start-BitsTransfer -Source "https://desktop.docker.com/win/main/amd64/Docker%20Desktop%20Installer.exe" -Destination $exe
      # Only Docker's own, validly signed installer runs.
      $sig = Get-AuthenticodeSignature $exe
      if ($sig.Status -ne "Valid" -or $sig.SignerCertificate.Subject -notmatch 'O="?Docker Inc') {
        throw "The downloaded Docker Desktop installer isn't signed by Docker Inc ($($sig.Status): $($sig.SignerCertificate.Subject))"
      }
      Write-Host "Installing Docker Desktop..."
      # --accept-license: the clank installer showed Docker's terms and you accepted them there.
      $p = Start-Process $exe -ArgumentList @("install", "--quiet", "--accept-license", "--backend=wsl-2") -Wait -PassThru
      Remove-Item -Recurse -Force $dir -ErrorAction SilentlyContinue
      if ($p.ExitCode -ne 0 -and $p.ExitCode -ne 3010) { throw "Docker Desktop's installer failed ($($p.ExitCode))" }
      $reboot = $true
    }
    # Docker Desktop lets members of docker-users use it; the one who ran the installer may not be
    # the one elevated here. Group membership takes effect at the next sign-in.
    if ($ForUser) {
      # "System error 1378" (already a member: Docker's installer added the user) is fine.
      $ErrorActionPreference = "Continue"
      $out = & net.exe localgroup docker-users $ForUser /add 2>&1 | Out-String
      $ErrorActionPreference = "Stop"
      if ($LASTEXITCODE -eq 0) { $reboot = $true }
      elseif ($out -notmatch "1378") { throw "Couldn't add $ForUser to docker-users: $out" }
    }
  } catch {
    Write-Host "ERROR: $($_.Exception.Message)"
    Stop-Transcript | Out-Null
    exit 1
  }
  Stop-Transcript | Out-Null
  if ($reboot) { exit 3010 }
  exit 0
}

# ---------------------------------------------------------------------------------------------

switch ($Command) {
  "open" {
    Start-DockerDesktop
    $config = Start-Clank
    Start-HostHelper
    Open-Window $config
  }
  "apply" {
    if (-not (Test-DockerUp)) { exit 1 }
    Initialize-Clank | Out-Null
    $r = Invoke-Compose up -d --remove-orphans
    Add-Content -Path (Join-Path $DataDir "host.log") -Value ("{0:s} apply: exit {1} {2}" -f (Get-Date), $r.Code, $r.Out) -Encoding UTF8
    exit $r.Code
  }
  "stop" {
    if (Test-DockerUp) { $r = Invoke-Compose stop; Write-Output $r.Out }
    Stop-HostHelper
  }
  "status" { $r = Invoke-Compose ps; Write-Output $r.Out }
  "logs" { if ($Arg) { $r = Invoke-Compose logs --tail 200 $Arg } else { $r = Invoke-Compose logs --tail 200 }; Write-Output $r.Out }
  "signout-all" {
    $r = Invoke-Docker exec clank-gateway node /app/pair.mjs --reset
    if ($r.Code -eq 0) { Write-Output "Every clank window is signed out. Open clank from the Start menu to sign in again." } else { Write-Output $r.Out; exit 1 }
  }
  "uninstall" {
    if ((Test-DockerUp) -and (Test-Path $EnvFile)) {
      $r = if ($RemoveData) { Invoke-Compose down -v --remove-orphans } else { Invoke-Compose down --remove-orphans }
      Write-Output $r.Out
    }
    Stop-HostHelper
    if ($RemoveData) { Remove-Item -Recurse -Force $DataDir -ErrorAction SilentlyContinue }
    # Installed with get.ps1: its Start menu entry (the installer removes its own).
    $lnk = Join-Path ([Environment]::GetFolderPath("Programs")) "clank.lnk"
    if (Test-Path $lnk) { Remove-Item $lnk -Force }
  }
  "install-docker" { Install-Docker }
  "shortcut" {
    # Without the installer (running from a clone): a Start menu entry that opens clank from here.
    $lnk = Join-Path ([Environment]::GetFolderPath("Programs")) "clank.lnk"
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
    $s.TargetPath = Join-Path $env:WINDIR "System32\WindowsPowerShell\v1.0\powershell.exe"
    $s.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -STA -File `"$PSCommandPath`" open"
    $s.WorkingDirectory = $PSScriptRoot
    $s.IconLocation = Join-Path $PSScriptRoot "clank.ico"
    $s.Description = "A coding agent, sandboxed in Docker"
    $s.Save()
    Write-Output "Start menu: $lnk"
  }
  default { Write-Output "usage: clank.ps1 [open|shortcut|stop|status|logs [service]|apply|signout-all|uninstall [-RemoveData]]"; exit 2 }
}
