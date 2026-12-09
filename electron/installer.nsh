!macro _CC_KILL_AND_CLEAN_LONG_PATHS
  ; 1. Cerrar cualquier instancia o proceso hijo de CineCast TV
  nsExec::ExecToLog 'taskkill /F /T /IM "CineCast TV.exe"'
  Sleep 800
  ; 2. Eliminar la carpeta heredada @capacitor (rutas > 260 chars que rompen un.atomicRMDir de versiones viejas)
  ;    Usar prefijo \\?\ de Win32 para soportar rutas largas sin error MAX_PATH
  nsExec::ExecToLog '"$SYSDIR\cmd.exe" /C rmdir /S /Q "\\?\$INSTDIR\resources\app.asar.unpacked\node_modules\@capacitor"'
  nsExec::ExecToLog '"$SYSDIR\cmd.exe" /C rmdir /S /Q "\\?\$PROGRAMFILES64\CineCast TV\resources\app.asar.unpacked\node_modules\@capacitor"'
  nsExec::ExecToLog '"$SYSDIR\cmd.exe" /C rmdir /S /Q "\\?\$LOCALAPPDATA\Programs\cinecast-tv\resources\app.asar.unpacked\node_modules\@capacitor"'
  nsExec::ExecToLog '"$SYSDIR\cmd.exe" /C rmdir /S /Q "\\?\$LOCALAPPDATA\Programs\CineCast TV\resources\app.asar.unpacked\node_modules\@capacitor"'
!macroend

!macro customInit
  !insertmacro _CC_KILL_AND_CLEAN_LONG_PATHS
!macroend

!macro customCheckAppRunning
  !insertmacro _CC_KILL_AND_CLEAN_LONG_PATHS
!macroend

!macro customUnInit
  nsExec::ExecToLog 'taskkill /F /T /IM "CineCast TV.exe"'
  Sleep 800
!macroend

!macro customRemoveFiles
  ; Evitar un.atomicRMDir (que falla por MAX_PATH al mover a %TEMP%\old-install)
  SetOutPath $TEMP
  RMDir /r "$INSTDIR"
  IfFileExists "$INSTDIR\*.*" 0 +2
    nsExec::ExecToLog '"$SYSDIR\cmd.exe" /C rmdir /S /Q "\\?\$INSTDIR"'
!macroend
