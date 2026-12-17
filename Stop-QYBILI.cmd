@echo off
setlocal
cd /d "%~dp0"
powershell.exe -NoProfile -NonInteractive -Command "$node = Join-Path (Get-Location) 'runtime\node.exe'; $process = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -eq $node -and $_.CommandLine -match 'scripts[\\/]local\.cjs(\s|$)' }; foreach ($item in $process) { Stop-Process -Id $item.ProcessId -ErrorAction SilentlyContinue }"
