# Registers a current-user logon task. Does not require administrator.
# Run from PowerShell:  powershell -ExecutionPolicy Bypass -File scripts\register-logon-task.ps1
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node -ErrorAction Stop).Source
# scripts\run-visible.js sets PANEL_WINDOW=visible, then starts src\index.js.
# No administrator rights. srcds is not part of this task.
$action = New-ScheduledTaskAction -Execute $node -Argument 'scripts\run-visible.js' -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero)
Register-ScheduledTask -TaskName 'L4D2Panel' -Action $action -Trigger $trigger -Settings $settings -Description 'L4D2 panel' -Force
Write-Host "Registered scheduled task L4D2Panel. It starts at logon for $env:USERNAME."
Write-Host "Working directory: $root"
Write-Host "Node: $node"
