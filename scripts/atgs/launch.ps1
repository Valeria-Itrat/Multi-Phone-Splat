param([Parameter(Mandatory=$true)][string]$RequestPath)
$ErrorActionPreference = 'Stop'
$request = Get-Content -LiteralPath $RequestPath -Raw | ConvertFrom-Json
$env:ATGS_RUNTIME_ROOT = $request.runtime
. (Join-Path $request.runtime 'env.ps1')
$env:PYTHONUTF8 = '1'
$env:PYTHONIOENCODING = 'utf-8'
& (Join-Path $request.runtime '.venv\Scripts\python.exe') -u (Join-Path $PSScriptRoot 'worker.py') --request $RequestPath
exit $LASTEXITCODE
