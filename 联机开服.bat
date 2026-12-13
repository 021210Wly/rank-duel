@echo off
chcp 65001 >nul
setlocal
cd /d "%~dp0"
title 点数对决 · 公网隧道

if not exist "runtime\node\node.exe" (
  echo [错误] 未找到内置 Node 运行时：runtime\node\node.exe
  echo 请安装 Node.js 18+ 后在当前目录执行 npm ci --omit=dev ^&^& npm start
  pause
  exit /b 1
)

if not exist "tools" mkdir "tools"
if not exist "tools\cloudflared.exe" (
  echo 未找到 tools\cloudflared.exe，正在尝试下载 Cloudflare 隧道工具...
  echo 文件约 53 MB，请耐心等待；也可以按 README 手动下载。
  echo.
  curl.exe -L --ssl-no-revoke --fail --retry 2 -o "tools\cloudflared.exe" "https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-windows-amd64.exe"
  if errorlevel 1 (
    echo.
    echo [错误] 下载失败。请手动下载 cloudflared-windows-amd64.exe：
    echo https://github.com/cloudflare/cloudflared/releases/latest
    echo 重命名为 cloudflared.exe 并放到 tools\ 目录后重新运行本脚本。
    pause
    exit /b 1
  )
)

echo 正在启动游戏服务器...
start "点数对决服务器" "runtime\node\node.exe" "server.js"
timeout /t 2 >nul

echo.
echo ============================================================
echo  正在建立 Cloudflare 临时公网隧道
echo  稍等片刻，终端会出现 https://xxxx.trycloudflare.com
echo  把这个网址发给朋友，即可跨网络联机。
echo.
echo  提示：Cloudflare 在国内网络下可能较慢；
echo        长期稳定联机请按 README 部署到国内云服务器。
echo  关闭本窗口会断开隧道；服务器窗口可单独关闭。
echo ============================================================
echo.

"tools\cloudflared.exe" tunnel --url http://localhost:3000 --no-autoupdate

echo.
echo 隧道已断开。
pause
