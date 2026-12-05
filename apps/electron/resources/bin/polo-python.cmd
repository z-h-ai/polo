@echo off
rem POO-286: bundled Python 3.12 for Skills. Mirror/env logic lives in scripts\polo_python.ts.
if defined POLO_AI_BUN (set "POLO_PYTHON_BUN=%POLO_AI_BUN%") else (set "POLO_PYTHON_BUN=bun")
"%POLO_PYTHON_BUN%" "%POLO_AI_SCRIPTS%\polo_python.ts" %*
exit /b %errorlevel%
