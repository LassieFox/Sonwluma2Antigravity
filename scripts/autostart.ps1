param(
  [switch]$Enable,
  [switch]$Disable,
  [Parameter(Mandatory = $true)][string]$ProjectRoot
)

$ErrorActionPreference = 'Stop'
$TaskName = 'SonwlumaAntigravityBridge'

try {
  if ($Disable) {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) {
      Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false
      Write-Output 'OK: autostart task removed'
    } else {
      Write-Output 'OK: no autostart task found'
    }
    exit 0
  }

  if (-not $Enable) {
    Write-Output 'ERR: use -Enable or -Disable'
    exit 2
  }

  $node = (Get-Command node.exe -ErrorAction Stop).Source
  if (-not (Test-Path (Join-Path $ProjectRoot 'src\main.js'))) {
    Write-Output 'ERR: src\main.js not found under ProjectRoot'
    exit 2
  }

  $action = New-ScheduledTaskAction -Execute $node -Argument 'src/main.js' -WorkingDirectory $ProjectRoot
  $trigger = New-ScheduledTaskTrigger -AtLogOn
  $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Days 3650)
  Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Force -Description 'QQ SnowLuma to Antigravity local bridge' | Out-Null
  Write-Output "OK: autostart task created, node=$node, cwd=$ProjectRoot"
  exit 0
} catch {
  Write-Output "ERR: $($_.Exception.Message)"
  exit 1
}
