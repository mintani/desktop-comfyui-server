; A running server keeps comfyui-server.exe open, and the installer cannot
; replace it then. The process is told apart by its path, which is under the
; current directory: the installer has just set that to $INSTDIR.
; Asked through CIM because a 32-bit PowerShell, which is what the installer
; starts, cannot read the path of a 64-bit process itself.
!macro NSIS_HOOK_PREINSTALL
  nsExec::Exec `"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -Command "Get-CimInstance Win32_Process | Where-Object { $$_.ExecutablePath -eq (Join-Path $$PWD 'comfyui-server.exe') } | ForEach-Object { taskkill /F /T /PID $$_.ProcessId; Wait-Process -Id $$_.ProcessId -Timeout 10 -ErrorAction SilentlyContinue }"`
  Pop $0
!macroend
