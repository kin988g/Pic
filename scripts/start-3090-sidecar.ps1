$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
$VenvPy = Join-Path $Root ".venv-gpu\Scripts\python.exe"
$Py = if (Test-Path $VenvPy) { $VenvPy } else { "python" }

Write-Host "[Pic GPU Sidecar] Using Python: $Py" -ForegroundColor Cyan
& $Py (Join-Path $Root "scripts\gpu-sidecar.py") --host 127.0.0.1 --port 7865 --models (Join-Path $Root "models") @args
