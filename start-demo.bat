@echo off
cd /d "%~dp0"
call pnpm demo:start %*
pause
