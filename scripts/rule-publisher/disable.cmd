@echo off
setlocal
if not exist "%~dp0portable.flag" exit /b 1
if exist "%~dp0enable-rule-publisher.flag" del "%~dp0enable-rule-publisher.flag"
echo Local publisher disabled on next launch. Your saved rules and website are unchanged.
echo To revoke a remote version, use the dashboard before closing the app.
pause
