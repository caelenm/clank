# Shared by clank.ps1 and clank-host.ps1.

function Read-ClankEnv([string]$file) {
  $map = @{}
  if (Test-Path $file) {
    foreach ($line in Get-Content $file -Encoding UTF8) {
      if ($line -match '^\s*([A-Z0-9_]+)=(.*)$') { $map[$Matches[1]] = $Matches[2] }
    }
  }
  return $map
}

function Write-ClankEnv([string]$file, [hashtable]$map) {
  $dir = Split-Path $file -Parent
  if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
  $lines = $map.Keys | Sort-Object | ForEach-Object { "$_=$($map[$_])" }
  # Compose reads it; UTF-8 without a BOM.
  [System.IO.File]::WriteAllLines($file, [string[]]$lines, (New-Object System.Text.UTF8Encoding($false)))
  # Only you (and SYSTEM) may read it: it holds the server password and the host helper's token.
  & icacls.exe $file /inheritance:r /grant:r "${env:USERNAME}:(R,W)" /grant:r "SYSTEM:(F)" | Out-Null
}

function New-ClankSecret {
  $bytes = New-Object byte[] 32
  [System.Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  return [Convert]::ToBase64String($bytes).TrimEnd('=').Replace('+', '-').Replace('/', '_')
}

# The Compose override that mounts your shared folders: rw or ro in the server, always ro in the
# gateway (it lists and serves files; it never writes them). JSON is valid YAML, and it needs no quoting
# rules for Windows paths.
function Write-ClankFoldersOverride($Grants, [string]$DataDir) {
  $file = Join-Path $DataDir "folders.json"
  $server = @(); $gateway = @()
  foreach ($g in @($Grants)) {
    if (-not $g) { continue }
    $target = "/workspace/folders/$($g.name)"
    $server += [ordered]@{ type = "bind"; source = [string]$g.path; target = $target; read_only = ($g.mode -ne "rw"); bind = @{ create_host_path = $false } }
    $gateway += [ordered]@{ type = "bind"; source = [string]$g.path; target = $target; read_only = $true; bind = @{ create_host_path = $false } }
  }
  $doc = if ($server.Count) { @{ services = @{ server = @{ volumes = $server }; gateway = @{ volumes = $gateway } } } } else { @{ services = @{} } }
  [System.IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $doc -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
}
