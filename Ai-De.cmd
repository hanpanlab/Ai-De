@echo off
rem Ai-De launcher: installs and builds when needed, then starts the local server hidden. The server opens an Edge app window.
set "AI_DE_HERE=%~dp0"
rem A folder on the network can't be the current one: it gets a drive letter for as long as this runs.
if "%AI_DE_HERE:~0,2%"=="\\" (pushd "%~dp0" || exit /b 1) else cd /d "%~dp0"
rem npm writes this file last: without it an install was cut short.
if not exist "node_modules\.package-lock.json" (
  echo Installing dependencies...
  call npm ci --no-audit --no-fund || exit /b 1
)
set "HEAD_SHA="
set "BUILT_SHA="
for /f "delims=" %%i in ('git rev-parse HEAD 2^>nul') do set "HEAD_SHA=%%i"
if exist "dist\BUILD_ID" set /p BUILT_SHA=<"dist\BUILD_ID"
if not exist "dist\server.js" goto build
if defined HEAD_SHA if not "%HEAD_SHA%"=="%BUILT_SHA%" goto build
goto run
:build
echo Building...
call npm run build || exit /b 1
:run
rem The folder goes in a variable: written into the command, a ' in its name would end the text there.
powershell -NoProfile -WindowStyle Hidden -Command "$s = '\"' + $env:AI_DE_HERE + 'dist\server.js\"'; $a = @{}; if ($env:AI_DE_HERE.StartsWith('\\')) { $a.WorkingDirectory = $env:AI_DE_HERE }; $env:AI_DE_HERE = $null; Start-Process -FilePath node -ArgumentList $s -WindowStyle Hidden @a"
if "%AI_DE_HERE:~0,2%"=="\\" popd
