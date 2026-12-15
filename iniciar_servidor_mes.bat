@echo off
cd /d "%~dp0"
start "Servidor Molyn MES - no cerrar mientras lo uses" cmd /k py -m http.server 8080
timeout /t 1 /nobreak >nul
start "" http://localhost:8080/
