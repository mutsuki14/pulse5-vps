@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0" || exit /b 1
if not exist "app\local.mjs" goto missing
set "CPU=x64"
if /I "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "CPU=arm64"
if /I "%PROCESSOR_ARCHITEW6432%"=="ARM64" set "CPU=arm64"
set "SHA=48d1892809ac34d21aed7b21b3fbf6d6a4273b34a6637215e02f2d8fcefcb38e"
if "%CPU%"=="arm64" set "SHA=d195496fd982b3eb399836039a4e94a110c887aa500d33ac3e4c0a4f347de096"
set "EXE=runtime\%CPU%\node.exe"
set "PS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
if exist "%EXE%" goto check
if not exist "app\download-runtime" goto missing
echo 正在从 nodejs.org 下载并校验本机运行环境，仅首次启动需要…
if not exist "runtime\%CPU%" mkdir "runtime\%CPU%"
"%PS%" -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'; $f=$env:EXE+'.partial'; Invoke-WebRequest -UseBasicParsing -Uri ('https://nodejs.org/dist/v24.24.0/win-'+$env:CPU+'/node.exe') -OutFile $f -TimeoutSec 300; if ((Get-FileHash -Algorithm SHA256 -LiteralPath $f).Hash -ne $env:SHA) {exit 2}; Move-Item -LiteralPath $f -Destination $env:EXE"
if errorlevel 1 goto failed
:check
"%PS%" -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop'; if ((Get-FileHash -Algorithm SHA256 -LiteralPath $env:EXE).Hash -ne $env:SHA) {exit 2}"
if errorlevel 1 goto failed
set "NODE_OPTIONS="
set "NODE_PATH="
set "NODE_TLS_REJECT_UNAUTHORIZED="
echo 正在启动 Pulse5 本机版…
"%EXE%" --use-system-ca --dns-result-order=ipv4first --enable-network-family-autoselection --disable-warning=ExperimentalWarning app\local.mjs
if errorlevel 1 pause
exit /b
:missing
echo 运行文件缺失。请将整个 ZIP 解压至本机可写入的文件夹，再双击启动。
pause
exit /b 1
:failed
echo 未能获取或校验运行文件，已停止。请检查网络和压缩包完整性。
pause
exit /b 1
