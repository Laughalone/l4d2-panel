# Starts a process outside the scheduled-task job object.
# Task Scheduler kills processes that stay in the task's job when the task
# process exits. Win32_Process.Create is performed by WMI, so the new
# process is not a child of this task and keeps running after the panel exits.
param(
  [Parameter(Mandatory = $true)][string]$CommandLine,
  [Parameter(Mandatory = $true)][string]$WorkingDirectory
)
$ErrorActionPreference = 'Stop'
if ($CommandLine -match "[\r\n\0]") { throw 'Command line is invalid.' }
if (-not (Test-Path -LiteralPath $WorkingDirectory)) { throw "Missing directory: $WorkingDirectory" }
$result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
  CommandLine = $CommandLine
  CurrentDirectory = $WorkingDirectory
}
if ($result.ReturnValue -ne 0) {
  throw "Win32_Process.Create failed with code $($result.ReturnValue)."
}
Write-Output $result.ProcessId
