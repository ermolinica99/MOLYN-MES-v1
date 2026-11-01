@echo off
cd /d "C:\Users\jmolina\OneDrive - Kave Home\DPTO. PLANIFICACIÓN\05. PANTALLAS INTERNO\VERSION 1.1"
start "Servidor Molyn MES - no cerrar mientras lo uses" cmd /k py -m http.server 8080
timeout /t 1 /nobreak >nul
start "" http://localhost:8080/
