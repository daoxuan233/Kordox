@SETLOCAL
@IF EXIST "%~dp0\node.exe" (
  "%~dp0\node.exe"  "%~dp0\..\.pnpm\pnpm-golden@file+..+pnpm-golden\node_modules\pnpm-golden\bin\cli.cjs" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\..\.pnpm\pnpm-golden@file+..+pnpm-golden\node_modules\pnpm-golden\bin\cli.cjs" %*
)
