# clank for Windows in one command. In PowerShell (not as Administrator):
#
#   irm https://raw.githubusercontent.com/caelenm/clank/windows/windows/get.ps1 | iex
#
# Downloads clank into %LOCALAPPDATA%\Programs\clank, installs Docker Desktop if it's missing (after
# you accept Docker's terms; Windows asks for Administrator once), adds clank to the Start menu
# and opens it. Run it again to update. Works where Smart App Control blocks unsigned installers.
#
# Everything is in a function, so nothing here can close your PowerShell window.

function Install-Clank {
  $ErrorActionPreference = "Stop"
  $ProgressPreference = "SilentlyContinue"
  $branch = if ($env:CLANK_BRANCH) { $env:CLANK_BRANCH } else { "windows" }
  $root = Join-Path $env:LOCALAPPDATA "Programs\clank"
  $src = Join-Path $root "src"

  if (-not [Environment]::Is64BitOperatingSystem -or $env:PROCESSOR_ARCHITECTURE -eq "ARM64") { Write-Host "clank needs 64-bit Windows on an x64 PC." -ForegroundColor Red; return }
  if ([Environment]::OSVersion.Version.Build -lt 19045) { Write-Host "clank needs Windows 10 22H2 or Windows 11." -ForegroundColor Red; return }

  Write-Host "Downloading clank ($branch)..."
  $tmp = Join-Path $env:TEMP ("clank-get-" + [guid]::NewGuid().ToString("N"))
  New-Item -ItemType Directory -Path $tmp | Out-Null
  try {
    $zip = Join-Path $tmp "clank.zip"
    Invoke-WebRequest -UseBasicParsing -Uri "https://github.com/caelenm/clank/archive/refs/heads/$branch.zip" -OutFile $zip
    Expand-Archive -Path $zip -DestinationPath $tmp
    $unpacked = Get-ChildItem $tmp -Directory | Select-Object -First 1
    if (-not (Test-Path (Join-Path $unpacked.FullName "windows\clank.ps1"))) { throw "The download doesn't look like clank." }
    New-Item -ItemType Directory -Path $root -Force | Out-Null
    if (Test-Path $src) {
      # A running clank (its folder helper, the progress window) runs scripts from $src and keeps it
      # locked; stop those first. Its containers keep running and are updated on the next open.
      Get-CimInstance Win32_Process -Filter "Name = 'powershell.exe' OR Name = 'pwsh.exe'" |
        Where-Object { $_.ProcessId -ne $PID -and $_.CommandLine -and $_.CommandLine.Contains($src) } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
      Start-Sleep -Milliseconds 500
      # Move the old copy aside rather than delete it in place, so a file still in use can't leave a
      # half-deleted install; what's left of it is removed on the next run.
      $old = Join-Path $root ("old-" + [guid]::NewGuid().ToString("N"))
      try { Move-Item $src $old } catch { throw "clank is still running from $src. Close clank (and its window), then run this command again." }
    }
    Move-Item $unpacked.FullName $src
    Get-ChildItem $root -Directory -Filter "old-*" | ForEach-Object { Remove-Item -Recurse -Force $_.FullName -ErrorAction SilentlyContinue }
  } finally { Remove-Item -Recurse -Force $tmp -ErrorAction SilentlyContinue }
  $clank = Join-Path $src "windows\clank.ps1"
  Write-Host "clank $((Get-Content (Join-Path $src 'windows\VERSION') -Raw).Trim()) is in $root"

  $dockerDesktop = Join-Path $env:ProgramFiles "Docker\Docker\Docker Desktop.exe"
  $restart = $false
  if (-not (Test-Path $dockerDesktop)) {
    Write-Host ""
    Write-Host "clank runs in Docker. Docker Desktop isn't installed yet." -ForegroundColor Yellow
    Write-Host "It is free for personal use, education, non-commercial open source and businesses with fewer than"
    Write-Host "250 employees and under `$10 million in revenue; larger businesses need a paid Docker subscription."
    Write-Host "Docker Subscription Service Agreement: https://www.docker.com/legal/docker-subscription-service-agreement/"
    $answer = Read-Host "Type yes to accept Docker's terms and install Docker Desktop (Windows will ask for Administrator)"
    if ($answer -ne "yes") { Write-Host "Not installing Docker Desktop. Install it yourself from docker.com, then run this command again."; return }
    $p = Start-Process powershell.exe -Verb RunAs -Wait -PassThru -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$clank`"", "install-docker", "-ForUser", $env:USERNAME)
    if ($p.ExitCode -eq 3010) { $restart = $true }
    elseif ($p.ExitCode -ne 0) { Write-Host "Installing Docker Desktop failed; see $env:TEMP\clank-install-docker.log" -ForegroundColor Red; return }
  }

  & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $clank shortcut | Out-Null
  Write-Host "Added clank to the Start menu."

  if ($restart) {
    Write-Host ""
    Write-Host "Restart Windows (or sign out and back in) so Docker Desktop can start, then open clank from the Start menu." -ForegroundColor Yellow
    return
  }
  Write-Host "Opening clank. The first start downloads or builds its containers, which takes a while; a small window shows progress."
  Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-STA", "-File", "`"$clank`"", "open")
}

Install-Clank
