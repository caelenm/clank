<#
  clank's host helper: Settings -> Folders.

  The one part of clank that runs on Windows itself, as you. It lets the gateway ask for a folder
  but never name one: adding a folder opens Windows' own folder picker, and the path is whatever
  you pick there. Then it mounts the folders you shared (folders.json, a Compose override) and
  restarts the containers.

  - Listens on 127.0.0.1 only (Docker Desktop forwards host.docker.internal to it). The agent's
    container has no route here: it's on an internal network, and egress refuses private addresses.
  - Every request needs the bearer token from %LOCALAPPDATA%\Clank\.env (CLANK_HOST_TOKEN), which only
    the gateway container is given.
  - Refuses drive roots, Windows, Program Files, ProgramData, your profile folder itself, AppData,
    and clank's own folder.

  Started (hidden) by clank.ps1 open; one instance per user.
#>
param([string]$DataDir = (Join-Path $env:LOCALAPPDATA "Clank"))

$ErrorActionPreference = "Stop"
Set-StrictMode -Version 3
Add-Type -AssemblyName System.Windows.Forms

$mutex = New-Object System.Threading.Mutex($false, "Local\ClankHostHelper")
if (-not $mutex.WaitOne(0)) { exit 0 }

. (Join-Path $PSScriptRoot "clank-common.ps1")
$envFile = Join-Path $DataDir ".env"
$config = Read-ClankEnv $envFile
$token = $config["CLANK_HOST_TOKEN"]
$port = [int]($config["CLANK_HOST_PORT"])
if (-not $token -or -not $port) { throw "clank isn't set up yet ($envFile)" }
$grantsFile = Join-Path $DataDir "folders-granted.json"
$logFile = Join-Path $DataDir "host.log"

function Write-Log([string]$text) {
  Add-Content -Path $logFile -Value ("{0:s} {1}" -f (Get-Date), $text) -Encoding UTF8
}

function Get-Grants {
  if (-not (Test-Path $grantsFile)) { return @() }
  $g = Get-Content $grantsFile -Raw -Encoding UTF8 | ConvertFrom-Json
  return @($g | Where-Object { $_ })
}

function Save-Grants($grants) {
  $grants = @($grants)
  Set-Content -Path $grantsFile -Value (ConvertTo-Json -InputObject $grants -Depth 4) -Encoding UTF8
  Write-ClankFoldersOverride -Grants $grants -DataDir $DataDir
}

function Test-Refused([string]$path) {
  $full = [System.IO.Path]::GetFullPath($path).TrimEnd('\')
  if ($full -match '^\\\\') { return "Network folders can't be shared." }
  if ($full -match '^[A-Za-z]:$') { return "A whole drive can't be shared. Pick a folder on it." }
  $blocked = @($env:WINDIR, $env:ProgramFiles, ${env:ProgramFiles(x86)}, $env:ProgramData, $env:APPDATA, $env:LOCALAPPDATA,
    (Split-Path $env:LOCALAPPDATA -Parent), $DataDir) | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') }
  foreach ($b in $blocked) {
    if ($full -ieq $b -or $full.StartsWith("$b\", [StringComparison]::OrdinalIgnoreCase)) { return "That folder belongs to Windows or to an app, so it can't be shared." }
  }
  foreach ($p in @($env:USERPROFILE, (Split-Path $env:USERPROFILE -Parent))) {
    if ($full -ieq $p.TrimEnd('\')) { return "Your whole user folder can't be shared. Pick a folder inside it." }
  }
  return $null
}

function New-FolderName([string]$path, $grants) {
  $base = (Split-Path $path -Leaf) -replace '[^A-Za-z0-9._-]', '-' -replace '^[.-]+', ''
  if (-not $base) { $base = "folder" }
  if ($base.Length -gt 48) { $base = $base.Substring(0, 48) }
  $name = $base; $n = 2
  while (@($grants | Where-Object { $_.name -ieq $name }).Count) { $name = "$base-$n"; $n++ }
  return $name
}

function Show-Picker([string]$mode) {
  # An invisible topmost window as the owner, so the picker opens in front of clank's window.
  $owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; Opacity = 0; StartPosition = "CenterScreen"; Width = 1; Height = 1 }
  $owner.Show(); $owner.Activate()
  try {
    $dialog = New-Object System.Windows.Forms.FolderBrowserDialog
    $dialog.Description = if ($mode -eq "rw") { "Share a folder with clank (it may change files in it)" } else { "Share a folder with clank (read-only)" }
    $dialog.ShowNewFolderButton = $false
    if ($dialog.ShowDialog($owner) -ne [System.Windows.Forms.DialogResult]::OK) { return $null }
    return $dialog.SelectedPath
  } finally { $owner.Close(); $owner.Dispose() }
}

function Restart-Clank {
  # After the reply has gone out: recreating the gateway cuts its connections.
  $script = Join-Path $PSScriptRoot "clank.ps1"
  Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", "`"$script`"", "apply") | Out-Null
}

function Send-Reply($stream, [int]$status, $body) {
  $json = ConvertTo-Json -InputObject $body -Depth 5 -Compress
  $bytes = [Text.Encoding]::UTF8.GetBytes($json)
  $reason = @{ 200 = "OK"; 400 = "Bad Request"; 401 = "Unauthorized"; 404 = "Not Found"; 405 = "Method Not Allowed"; 409 = "Conflict"; 500 = "Internal Server Error" }[$status]
  $head = "HTTP/1.1 $status $reason`r`nContent-Type: application/json`r`nContent-Length: $($bytes.Length)`r`nConnection: close`r`n`r`n"
  $h = [Text.Encoding]::ASCII.GetBytes($head)
  $stream.Write($h, 0, $h.Length); $stream.Write($bytes, 0, $bytes.Length); $stream.Flush()
}

function Read-Request($client) {
  $client.ReceiveTimeout = 10000
  $stream = $client.GetStream()
  $reader = New-Object System.IO.StreamReader($stream, [Text.Encoding]::ASCII, $false, 8192, $true)
  $line = $reader.ReadLine()
  if (-not $line -or $line.Length -gt 2048) { return $null }
  $parts = $line.Split(' ')
  if ($parts.Count -ne 3) { return $null }
  $headers = @{}
  for ($i = 0; $i -lt 64; $i++) {
    $h = $reader.ReadLine()
    if ($null -eq $h -or $h -eq "") { break }
    $k, $v = $h.Split(':', 2)
    if ($null -ne $v) { $headers[$k.Trim().ToLowerInvariant()] = $v.Trim() }
  }
  $body = ""
  $len = 0
  if ($headers.ContainsKey("content-length")) { [void][int]::TryParse($headers["content-length"], [ref]$len) }
  if ($len -gt 0 -and $len -le 4096) {
    $buf = New-Object char[] $len
    $read = 0
    while ($read -lt $len) { $n = $reader.Read($buf, $read, $len - $read); if ($n -le 0) { break }; $read += $n }
    $body = -join $buf[0..($read - 1)]
  }
  return @{ Method = $parts[0]; Path = $parts[1]; Headers = $headers; Body = $body; Stream = $stream }
}

function Test-Token([string]$header) {
  if (-not $header -or -not $header.StartsWith("Bearer ")) { return $false }
  $given = [Text.Encoding]::UTF8.GetBytes($header.Substring(7))
  $want = [Text.Encoding]::UTF8.GetBytes($token)
  if ($given.Length -ne $want.Length) { return $false }
  $diff = 0
  for ($i = 0; $i -lt $want.Length; $i++) { $diff = $diff -bor ($given[$i] -bxor $want[$i]) }
  return $diff -eq 0
}

function Invoke-Request($req) {
  if (-not (Test-Token $req.Headers["authorization"])) { return 401, @{ error = "unauthorized" } }
  $data = @{}
  if ($req.Body) { try { $data = $req.Body | ConvertFrom-Json } catch { return 400, @{ error = "Body is not JSON" } } }
  $mode = if ($data.PSObject -and $data.PSObject.Properties["mode"]) { [string]$data.mode } else { "" }
  $grants = @(Get-Grants)

  if ($req.Method -eq "GET" -and $req.Path -eq "/folders") {
    return 200, @{ folders = @($grants) }
  }
  if ($req.Method -eq "POST" -and $req.Path -eq "/folders/pick") {
    if ($mode -ne "ro" -and $mode -ne "rw") { return 400, @{ error = "mode is ro or rw" } }
    $path = Show-Picker $mode
    if (-not $path) { return 200, @{ added = $null; restarting = $false } }
    $why = Test-Refused $path
    if ($why) { Write-Log "refused $path ($why)"; return 400, @{ error = $why } }
    $full = [System.IO.Path]::GetFullPath($path).TrimEnd('\')
    $same = @($grants | Where-Object { $_.path -ieq $full })
    if ($same.Count) { return 409, @{ error = "That folder is already shared as $($same[0].name)." } }
    $grant = [pscustomobject]@{ name = (New-FolderName $full $grants); path = $full; mode = $mode }
    Save-Grants (@($grants) + $grant)
    Write-Log "shared $full as $($grant.name) ($mode)"
    return 200, @{ added = $grant; restarting = $true }
  }
  # Settings > Internet & sandbox > Resources: the agent's container's memory, CPUs and processes.
  # Kept in the .env (CLANK_MEM_LIMIT, CLANK_CPUS, CLANK_PIDS_LIMIT); clank.ps1 apply recreates it.
  if ($req.Path -eq "/resources") {
    $memGB = [int][Math]::Floor((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB)
    $cpuCount = [int][Environment]::ProcessorCount
    $current = Read-ClankEnv $envFile
    $view = @{
      mem = $(if ($current["CLANK_MEM_LIMIT"]) { $current["CLANK_MEM_LIMIT"] } else { "4g" })
      cpus = $(if ($current["CLANK_CPUS"]) { $current["CLANK_CPUS"] } else { "2" })
      pids = $(if ($current["CLANK_PIDS_LIMIT"]) { $current["CLANK_PIDS_LIMIT"] } else { "2048" })
      max = @{ memGB = $memGB; cpus = $cpuCount }
    }
    if ($req.Method -eq "GET") { return 200, $view }
    if ($req.Method -ne "PUT") { return 405, @{ error = "method not allowed" } }
    $mem = if ($data.PSObject.Properties["mem"]) { [string]$data.mem } else { $view.mem }
    $cpus = if ($data.PSObject.Properties["cpus"]) { [string]$data.cpus } else { $view.cpus }
    $pids = if ($data.PSObject.Properties["pids"]) { [string]$data.pids } else { $view.pids }
    if ($mem -notmatch '^([0-9]{1,4})g$' -or [int]$Matches[1] -lt 1 -or [int]$Matches[1] -gt $memGB) { return 400, @{ error = "Memory: whole gigabytes from 1g to ${memGB}g (this PC has $memGB GB)" } }
    if ($cpus -notmatch '^[0-9]{1,3}(\.[0-9])?$' -or [double]$cpus -lt 0.5 -or [double]$cpus -gt $cpuCount) { return 400, @{ error = "CPUs: from 0.5 to $cpuCount (this PC has $cpuCount)" } }
    if ($pids -notmatch '^[0-9]{3,5}$' -or [int]$pids -lt 128 -or [int]$pids -gt 16384) { return 400, @{ error = "Processes: from 128 to 16384" } }
    $current["CLANK_MEM_LIMIT"] = $mem; $current["CLANK_CPUS"] = $cpus; $current["CLANK_PIDS_LIMIT"] = $pids
    Write-ClankEnv $envFile $current
    Write-Log "resources: memory $mem, CPUs $cpus, processes $pids"
    return 200, @{ mem = $mem; cpus = $cpus; pids = $pids; max = $view.max; restarting = $true }
  }
  if ($req.Path -match '^/folders/([A-Za-z0-9._-]{1,64})$') {
    $name = $Matches[1]
    $found = @($grants | Where-Object { $_.name -ceq $name })
    if (-not $found.Count) { return 404, @{ error = "No such folder" } }
    if ($req.Method -eq "DELETE") {
      Save-Grants @($grants | Where-Object { $_.name -cne $name })
      Write-Log "stopped sharing $($found[0].path)"
      return 200, @{ restarting = $true }
    }
    if ($req.Method -eq "PUT") {
      if ($mode -ne "ro" -and $mode -ne "rw") { return 400, @{ error = "mode is ro or rw" } }
      $found[0].mode = $mode
      Save-Grants $grants
      Write-Log "$($found[0].path) is now $mode"
      return 200, @{ restarting = $true }
    }
    return 405, @{ error = "method not allowed" }
  }
  return 404, @{ error = "not found" }
}

$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, $port)
$listener.Start()
Write-Log "listening on 127.0.0.1:$port"
try {
  while ($true) {
    $client = $listener.AcceptTcpClient()
    try {
      $req = Read-Request $client
      if ($req) {
        try { $status, $body = Invoke-Request $req }
        catch { Write-Log "error: $($_.Exception.Message)"; $status, $body = 500, @{ error = $_.Exception.Message } }
        Send-Reply $req.Stream $status $body
        if ($status -eq 200 -and $body.ContainsKey("restarting") -and $body.restarting) { Restart-Clank }
      }
    } catch {
      Write-Log "connection: $($_.Exception.Message)"
    } finally { $client.Close() }
  }
} finally { $listener.Stop(); $mutex.ReleaseMutex() }
