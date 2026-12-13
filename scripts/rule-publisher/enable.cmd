@echo off
setlocal
if not exist "%~dp0portable.flag" exit /b 1
if not exist "%~dp0verge-mihomo-adaptive.exe" exit /b 1
> "%~dp0enable-rule-publisher.flag" echo Rule publishing UI enabled
if errorlevel 1 (
 echo Cannot write here. Extract the entire ZIP to a private, writable folder.
 pause
 exit /b 1
)
echo Local dashboard enabled. No cloud upload has been authorized.
echo Start or restart this portable Adaptive app, then open rule-publisher\admin.url.
pause
