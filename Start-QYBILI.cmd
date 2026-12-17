@echo off
setlocal
cd /d "%~dp0"
title QYBILI - http://127.0.0.1:7621/
if exist runtime\node.exe (
  runtime\node.exe scripts\local.cjs --open
) else (
  node scripts\local.cjs --open
)
if errorlevel 1 pause
