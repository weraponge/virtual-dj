@echo off
title Virtual DJ
cd /d "%~dp0"
where node >nul 2>nul
if errorlevel 1 (
  echo Virtual DJ needs Node.js. Get it from https://nodejs.org and run this again.
  pause
  exit /b 1
)
node server.js --open
if errorlevel 1 pause
