@echo off
rem Ginko CLI wrapper (managed by Ginko, 0025 Phase 2)
setlocal
set "ELECTRON_RUN_AS_NODE=1"
set "GINKO_APP_EXEC=%~dp0..\..\ginko.exe"
set "GINKO_APP_PATH=%~dp0..\app.asar"
set "GINKO_APP_VERSION=__GINKO_APP_VERSION__"
"%~dp0..\..\ginko.exe" "%~dp0..\app.asar.unpacked\dist\mcp\ginko-cli.cjs" %*
