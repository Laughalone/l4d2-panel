# Registers or updates a current-user logon task. Does not require administrator.
# Run from PowerShell:  powershell -ExecutionPolicy Bypass -File scripts\register-logon-task.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source
# scripts\run-visible.js sets PANEL_WINDOW=visible, then starts src\index.js.
# No administrator rights. srcds is not part of this task.
$action = New-ScheduledTaskAction -Execute $node -Argument 'scripts\run-visible.js' -WorkingDirectory $root
$existing = $null
try {
  $existing = Get-ScheduledTask -TaskName 'L4D2Panel' -ErrorAction Stop
} catch {
  $existing = $null
}
if ($existing) {
  # Recreating an existing task returns Access denied for a non-admin while
  # that task is running. Updating the action in place does not stop the
  # current process and does not need administrator rights for a task this user owns.
  try {
    Set-ScheduledTask -TaskName 'L4D2Panel' -Action $action -ErrorAction Stop | Out-Null
    Write-Host "Updated the existing L4D2Panel task. The panel process that is already running is left alone."
    Write-Host "Working directory: $root"
    Write-Host "Node: $node"
    exit 0
  } catch {
    Write-Host "Could not change the existing L4D2Panel task: $($_.Exception.Message)"
    Write-Host "The task can keep its current action. 'node src\index.js' in this folder still starts the files that are installed here."
    exit 0
  }
}
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
$principal = New-ScheduledTaskPrincipal -UserId $env:USERNAME -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName 'L4D2Panel' -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'L4D2 panel'
Write-Host "Registered scheduled task L4D2Panel. It starts at logon for $env:USERNAME."
Write-Host "Working directory: $root"
Write-Host "Node: $node"
