@echo off
chcp 65001 >nul
setlocal
echo === promptwright 本地改造补丁 ===
git apply --ignore-whitespace "%~dp0content-null-change.patch" || goto :fail
echo   [1/3] content-null-change.patch OK
git apply --ignore-whitespace "%~dp0case-compiler.patch" || goto :fail
echo   [2/3] case-compiler.patch OK
git apply --ignore-whitespace "%~dp0agent-timeout-change.patch" || goto :fail
echo   [3/3] agent-timeout-change.patch OK
echo.
echo 下一步: pnpm install ^&^& pnpm --filter @promptwright/core build
pause
exit /b 0
:fail
echo.
echo 打补丁失败：确认当前目录是 promptwright 仓库根目录，且 HEAD = 52317cf
pause
exit /b 1
