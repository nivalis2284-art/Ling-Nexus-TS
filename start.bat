@echo off
chcp 65001 >nul
setlocal
title Nexus 网页版启动器
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [错误] 未检测到 Node.js，请先安装 Node.js 24.14 或更高版本。
  echo.
  pause
  exit /b 1
)

if not exist "node_modules" (
  echo 首次启动，正在安装依赖...
  call npm install
  if errorlevel 1 (
    echo.
    echo [错误] 依赖安装失败，请检查网络或上方报错。
    pause
    exit /b 1
  )
)

echo 正在启动 Nexus 本地服务...
echo （关闭本窗口或按 Ctrl+C 即可安全停止服务；传 --rebuild 可先重新编译）
echo.

node -e "const {existsSync}=require('node:fs');const {spawn,spawnSync}=require('node:child_process');const {createServer}=require('node:net');const canBind=p=>new Promise(r=>{const s=createServer();s.unref();s.once('error',()=>r(false));s.listen(p,'127.0.0.1',()=>s.close(()=>r(true)));});(async()=>{const raw=process.argv.slice(1);const rebuild=raw.includes('--rebuild');const args=raw.filter(a=>a!=='--rebuild');if(rebuild||!existsSync('dist/desktop/server.js')){console.log('正在构建 Nexus...');const b=spawnSync(process.execPath,['scripts/build.mjs'],{stdio:'inherit'});if(b.status!==0)process.exit(b.status??1);}const hasPort=args.some(a=>a==='--port'||a.startsWith('--port='))||Boolean(process.env.NEXUS_PORT);if(!hasPort&&!args.includes('--help')){for(const p of [8766,18766,28766,38766,0]){if(p===0||await canBind(p)){if(p!==8766)console.log(p?'默认端口 8766 被系统保留或占用，已自动改用端口 '+p+'。':'默认端口均不可用，已改为系统自动分配端口。');args.push('--port',String(p));break;}}}const child=spawn(process.execPath,['--enable-source-maps','--use-env-proxy','dist/desktop/server.js',...args],{stdio:['inherit','pipe','inherit']});let opened=false,buf='';child.stdout.on('data',chunk=>{process.stdout.write(chunk);if(opened||process.env.NEXUS_NO_OPEN==='1')return;buf+=chunk.toString('utf8');const m=buf.match(/^Nexus (http:\/\/(?:127\.0\.0\.1|localhost):\d+\/login\?token=[A-Za-z0-9-]+)\s*$/m);if(m){opened=true;console.log('已自动在默认浏览器打开：'+m[1]);const b=spawn('rundll32.exe',['url.dll,FileProtocolHandler',m[1]],{detached:true,stdio:'ignore'});b.unref();}});process.on('SIGINT',()=>{});child.on('exit',(code,sig)=>process.exit(sig?0:(code??0)));})().catch(e=>{console.error(e);process.exit(1);});" -- %*

set "EXIT_CODE=%errorlevel%"
if not "%EXIT_CODE%"=="0" (
  echo.
  echo [提示] Nexus 服务已退出（退出码 %EXIT_CODE%）。
  pause
)
exit /b %EXIT_CODE%
