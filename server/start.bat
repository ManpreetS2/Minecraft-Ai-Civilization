@echo off
cd /d "%~dp0"
java -Xms4G -Xmx4G -jar paper.jar --nogui
pause