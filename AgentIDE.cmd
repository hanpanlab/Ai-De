@echo off
rem AgentIDE launcher: builds once if needed, then starts the local server hidden. The server opens an Edge app window.
cd /d "%~dp0"
if not exist "node_modules" (
  echo Installing dependencies...
  call npm install || exit /b 1
)
if not exist "dist\server.js" (
  call npm run build || exit /b 1
)
powershell -NoProfile -WindowStyle Hidden -Command "Start-Process -FilePath node -ArgumentList '\"%~dp0dist\server.js\"' -WorkingDirectory '%~dp0' -WindowStyle Hidden"
