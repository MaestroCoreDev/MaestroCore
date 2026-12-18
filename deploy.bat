@echo off
setlocal
set KEY=%USERPROFILE%\.ssh\mc_deploy
set SRC=%~dp0
if "%SRC:~-1%"=="\" set SRC=%SRC:~0,-1%
set HOSTFILE=%SRC%\deploy\host.txt
if not exist "%HOSTFILE%" (
  echo [x] 缺少 deploy\host.txt
  echo     在这个文件里写一行，格式：ubuntu@你的服务器IP
  goto :err
)
set /p HOST=<"%HOSTFILE%"
if "%HOST%"=="" (
  echo [x] deploy\host.txt 是空的，写一行：ubuntu@你的服务器IP
  goto :err
)

echo [1/3] Uploading code to %HOST% ...
scp -q -i "%KEY%" -o StrictHostKeyChecking=accept-new -r "%SRC%\frontend_module" "%HOST%:/home/ubuntu/MaestroCore/" || goto :err
scp -q -i "%KEY%" -o StrictHostKeyChecking=accept-new -r "%SRC%\api_server" "%HOST%:/home/ubuntu/MaestroCore/" || goto :err
scp -q -i "%KEY%" -o StrictHostKeyChecking=accept-new -r "%SRC%\ai_module" "%HOST%:/home/ubuntu/MaestroCore/" || goto :err
scp -q -i "%KEY%" -o StrictHostKeyChecking=accept-new -r "%SRC%\main_app" "%HOST%:/home/ubuntu/MaestroCore/" || goto :err
scp -q -i "%KEY%" -o StrictHostKeyChecking=accept-new -r "%SRC%\theme_module" "%HOST%:/home/ubuntu/MaestroCore/" || goto :err
echo     OK

echo [2/3] Restarting service (systemd)...
ssh -i "%KEY%" -o StrictHostKeyChecking=accept-new %HOST% "sudo systemctl restart maestrocore; for i in 1 2 3 4 5 6; do sleep 1; sudo systemctl is-active --quiet maestrocore && break; done; sudo systemctl --no-pager --lines=0 status maestrocore | head -n 3" || goto :err


echo [3/3] Checking...
curl -s -m 15 https://maestrocore.cn/api/meta > "%TEMP%\mc_meta.txt"
type "%TEMP%\mc_meta.txt"
echo.
findstr /C:"version" "%TEMP%\mc_meta.txt" >nul || goto :err
echo DONE. Refresh the page on your phone.
pause
exit /b 0

:err
echo.
echo FAILED - send me a screenshot of the red lines above.
pause
exit /b 1