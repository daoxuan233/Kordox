@ECHO off
SET dp0=%~dp0
node "%dp0%\..\npm-golden\bin\cli.js" %*
