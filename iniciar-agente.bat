@echo off
cd /d "%~dp0"
:loop
node agent\agent.js
echo Agente parou. Reiniciando em 5 segundos...
timeout /t 5 /nobreak >nul
goto loop
