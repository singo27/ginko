; Ginko NSIS 用户 PATH 集成（0025 Phase 2）
; 1) 交互安装提供默认勾选的「将 ginko 加入用户 PATH」选项页（静默升级沿用默认勾选）；
; 2) 外层使用 NSIS 反引号字符串，规避单引号截断；经 PowerShell 幂等读写 HKCU\Environment\Path，
;    规避 NSIS 1024 字节字符串截断风险。

!include "nsDialogs.nsh"

!ifndef BUILD_UNINSTALLER
  Var GinkoPathDialog
  Var GinkoPathCheckbox
  Var GinkoAddToPath
!endif

!macro customInit
  !ifndef BUILD_UNINSTALLER
    StrCpy $GinkoAddToPath ${BST_CHECKED}
  !endif
!macroend

!macro customPageAfterChangeDir
  !ifndef BUILD_UNINSTALLER
    ; 将 Function 定义放在宏内，确保在 electron-builder 注入 `!addplugindir`（StdUtils）之后才编译
    Function ginkoCliPathPageCreate
      ${If} ${isUpdated}
        Abort
      ${EndIf}
      nsDialogs::Create 1018
      Pop $GinkoPathDialog
      ${If} $GinkoPathDialog == error
        Abort
      ${EndIf}
      !insertmacro MUI_HEADER_TEXT "命令行工具配置" "选择是否将 ginko 命令行工具加入当前用户 PATH"
      ${NSD_CreateCheckbox} 0 12u 100% 14u "将 ginko 添加到当前用户 PATH（推荐，用于终端唤醒与 MCP 兼容桥）"
      Pop $GinkoPathCheckbox
      ${NSD_SetState} $GinkoPathCheckbox $GinkoAddToPath
      nsDialogs::Show
    FunctionEnd

    Function ginkoCliPathPageLeave
      ${NSD_GetState} $GinkoPathCheckbox $GinkoAddToPath
    FunctionEnd

    Page custom ginkoCliPathPageCreate ginkoCliPathPageLeave
  !endif
!macroend

!macro customInstall
  ${If} $GinkoAddToPath == ${BST_CHECKED}
    nsExec::ExecToLog `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$dir = '$INSTDIR\resources\cli'; $$cur = [Environment]::GetEnvironmentVariable('Path', 'User'); $$parts = @(); if ($$cur) { $$parts = $$cur -split ';' | Where-Object { $$_ -and ($$_.Trim() -ne '') } }; if (-not ($$parts | Where-Object { $$_.Trim().ToLower() -eq $$dir.ToLower() })) { $$parts += $$dir; [Environment]::SetEnvironmentVariable('Path', ($$parts -join ';'), 'User') }"`
  ${EndIf}
!macroend

!macro customUnInstall
  nsExec::ExecToLog `powershell.exe -NoProfile -ExecutionPolicy Bypass -Command "$$dir = '$INSTDIR\resources\cli'; $$cur = [Environment]::GetEnvironmentVariable('Path', 'User'); if ($$cur) { $$parts = $$cur -split ';' | Where-Object { $$_ -and ($$_.Trim() -ne '') -and ($$_.Trim().ToLower() -ne $$dir.ToLower()) }; [Environment]::SetEnvironmentVariable('Path', ($$parts -join ';'), 'User') }"`
!macroend
