!macro customInit
  ; Cerrar automáticamente cualquier instancia activa o proceso zombi de CineCast TV
  ; antes de verificar archivos bloqueados o desinstalar la versión anterior.
  nsExec::ExecToLog 'taskkill /F /T /IM "CineCast TV.exe"'
  Sleep 1000
!macroend

!macro customUnInit
  nsExec::ExecToLog 'taskkill /F /T /IM "CineCast TV.exe"'
  Sleep 800
!macroend
