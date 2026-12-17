# Load only the checked-in launcher functions. Do not start Docker or the desktop UI.
$ErrorActionPreference = "Stop"
$errors = $null
$source = Resolve-Path (Join-Path $PSScriptRoot "../../../windows/clank.ps1")
$tree = [System.Management.Automation.Language.Parser]::ParseFile($source, [ref]$null, [ref]$errors)
if ($errors) { throw $errors[0] }
foreach ($item in $tree.EndBlock.Statements) {
  if ($item -is [System.Management.Automation.Language.FunctionDefinitionAst] -and
      $item.Name -in @("Test-VoiceEnabled", "Test-ReleaseImages", "Restore-HealthyRelease")) {
    . ([scriptblock]::Create($item.Extent.Text))
  }
}
function Write-ClankEnv {}
function Show-Status {}
function Fail($reason) { throw $reason }
function Start-Clank { return $env:CLANK_ROLLBACK }
function Invoke-Docker {
  $name = $args[-1] -replace ':\d+\.\d+\.\d+$',''
  if ($args[0] -eq "buildx") {
    if ($script:offline) { throw "Attempted to contact registry during cached startup" }
    return @{ Code=0; Out=("Name: " + $name + "`nDigest: sha256:" + ("a" * 64) + "`n") }
  }
  return @{ Code=0; Out=($name + "@sha256:" + $script:digest) }
}
$Version = (Get-Content -Raw (Join-Path $PSScriptRoot "../../../windows/VERSION")).Trim()
$pinKey = "CLANK_PIN_SERVER_CORE_" + ($Version -replace '\.', '_')
$script:digest = "a" * 64
$settings = @{CLANK_SERVER_IMAGE="server-core"; COMPOSE_PROFILES="core"}
if (-not (Test-ReleaseImages $settings)) { throw "Fresh image verification failed" }
if (-not $settings[$pinKey]) { throw "Missing core image pin" }
$script:offline = $true
if (-not (Test-ReleaseImages $settings)) { throw "Offline launch failed" }
$script:digest = "b" * 64
if (Test-ReleaseImages $settings) { throw "Accepted a different digest" }
$settings["CLANK_HEALTHY_VERSION"] = "0.4.33"
$settings["CLANK_PREVIOUS_VERSION"] = "0.4.33"
if ((Restore-HealthyRelease $settings "failed") -ne "1") { throw "Expected a single rollback" }
Write-Output "Windows digest pinning, offline startup, mismatch refusal and rollback passed"
