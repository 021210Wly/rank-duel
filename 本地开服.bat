@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"

if not exist "runtime\node\node.exe" (
  echo [错误] 未找到内置 Node 运行时：runtime\node\node.exe
  echo.
  echo 请安装 Node.js 18+ 后在当前目录执行：
  echo   npm ci --omit=dev
  echo   npm start
  echo.
  pause
  exit /b 1
)

echo 正在启动「点数对决」...
echo 本机地址： http://localhost:3000
echo 局域网地址会打印在服务器窗口中（同一 WiFi 的朋友可用）。
echo.
start "点数对决服务器" "runtime\node\node.exe" "server.js"
timeout /t 2 >nul
start "" "http://localhost:3000"

echo 服务器窗口已打开；关闭该窗口即可停止服务器。
timeout /t 3 >nul
