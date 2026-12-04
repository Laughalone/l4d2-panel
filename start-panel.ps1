$ErrorActionPreference = 'Stop'
Set-Location -LiteralPath $PSScriptRoot
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Error 'Node.js was not found. Install Node.js 24 and reopen the terminal.'
}
$env:PANEL_WINDOW = 'visible'
node .\src\index.js
