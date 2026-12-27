; Ending what runs from Tessera's folder, so that the setup can replace it.
;
; Tauri's own way asks Windows to end everything that has the app's file open.
; On a PC with an ARM processor that is also XtaCache, the service that
; translates programs made for other processors. Only an administrator may end
; a service, so Windows ended nothing at all: every update from inside the app
; stopped with "Failed to kill Tessera". Here Windows says which programs run
; the file, and only those are ended. Whoever just looks at it, that service or
; a virus scanner, gets the time to let go.

!include LogicLib.nsh

; TesseraRunning takes the name of a program in $INSTDIR and what to do from
; the stack and leaves a number there:
;   count   how many run it
;   end     ends them: 0 when the file can be replaced now, 1 when it can't
!macro TESSERA_RUNNING UN
Function ${UN}TesseraRunning
  System::Store S
  Pop $R9 ; what to do
  Pop $R8 ; the name
  StrCpy $9 "$INSTDIR\$R8"
  StrCpy $R7 0 ; how many run it
  StrCpy $R5 0 ; one of them was asked to stop
  ; Room for 512 (many agents at once are many programs) of Windows'
  ; RM_PROCESS_INFO (668 bytes), RM_UNIQUE_PROCESS (12 bytes: a program's
  ; number and when it started) and handles.
  System::Alloc 342016
  Pop $2
  System::Alloc 6144
  Pop $3
  System::Alloc 4096
  Pop $R6
  System::Call 'RSTRTMGR::RmStartSession(*i .r1, i 0, w .r4) i .r0'
  ${If} $0 = 0
    System::Call 'RSTRTMGR::RmRegisterResources(i r1, i 1, *w r9, i 0, p 0, i 0, p 0) i .r0'
    StrCpy $6 0
    ; (512 goes in and the number of programs comes out: with a dot before r6 it
    ; would only go in.)
    System::Call 'RSTRTMGR::RmGetList(i r1, *i .r5, *i 512 r6, p r2, *i .r7) i .r0'
    System::Call 'RSTRTMGR::RmEndSession(i r1)'
    ${If} $0 = 0
    ${AndIf} $6 > 0
      IntOp $6 $6 - 1
      ${For} $5 0 $6
        IntOp $7 $5 * 668
        IntPtrOp $7 $2 + $7
        System::Call '*$7(i .R0, i .R1, i .R2)'
        ; 0x1000: only to ask for the name of the file it runs.
        StrCpy $4 ""
        System::Call 'kernel32::OpenProcess(i 0x1000, i 0, i R0) p .r8'
        ${If} $8 P<> 0
          System::Call 'kernel32::QueryFullProcessImageNameW(p r8, i 0, w .r4, *i ${NSIS_MAX_STRLEN}) i .r0'
          System::Call 'kernel32::CloseHandle(p r8)'
        ${EndIf}
        StrLen $0 "\$R8"
        StrCpy $4 $4 "" -$0
        ${If} $4 == "\$R8"
          IntOp $7 $R7 * 12
          IntPtrOp $7 $3 + $7
          System::Call '*$7(i R0, i R1, i R2)'
          ; Held until it has ended (0x100001: to end it and to wait for that),
          ; or Windows may give its number to another program meanwhile.
          StrCpy $8 0
          ${If} $R9 == "end"
            System::Call 'kernel32::OpenProcess(i 0x100001, i 0, i R0) p .r8'
            ; A server or a machine waits for this event and then stops in
            ; order, as on `tessera service uninstall`: its chats go on later.
            System::Call 'kernel32::OpenEventW(i 2, i 0, w "Local\tessera-stop-$R0") p .r0'
            ${If} $0 P<> 0
              System::Call 'kernel32::SetEvent(p r0)'
              System::Call 'kernel32::CloseHandle(p r0)'
              StrCpy $R5 1
            ${EndIf}
          ${EndIf}
          IntOp $7 $R7 * ${NSIS_PTR_SIZE}
          IntPtrOp $7 $R6 + $7
          System::Call '*$7(p r8)'
          IntOp $R7 $R7 + 1
        ${EndIf}
      ${Next}
    ${EndIf}
  ${EndIf}
  ${If} $R9 == "end"
    ${If} $R7 > 0
      IntOp $6 $R7 - 1
      ${If} $R5 = 1
        ; Ten seconds for all of them together.
        StrCpy $R5 100
        ${For} $5 0 $6
          IntOp $7 $5 * ${NSIS_PTR_SIZE}
          IntPtrOp $7 $R6 + $7
          System::Call '*$7(p .r8)'
          StrCpy $0 258 ; it still runs
          ${If} $8 P= 0
            StrCpy $0 0
          ${EndIf}
          ${DoWhile} $0 = 258
            ${If} $R5 <= 0
              ${ExitDo}
            ${EndIf}
            IntOp $R5 $R5 - 1
            System::Call 'kernel32::WaitForSingleObject(p r8, i 100) i .r0'
          ${Loop}
        ${Next}
      ${EndIf}
      ; Windows asks them to close first, and ends what doesn't in half a minute.
      System::Call 'RSTRTMGR::RmStartSession(*i .r1, i 0, w .r4) i .r0'
      ${If} $0 = 0
        System::Call 'RSTRTMGR::RmRegisterResources(i r1, i 0, p 0, i R7, p r3, i 0, p 0) i .r0'
        System::Call 'RSTRTMGR::RmShutdown(i r1, i 1, p 0) i .r0'
        System::Call 'RSTRTMGR::RmEndSession(i r1)'
      ${EndIf}
      ; What it wouldn't end, one in another session for example, ends here:
      ; three seconds for all of them together, then they are ended.
      StrCpy $R5 3000
      ${For} $5 0 $6
        IntOp $7 $5 * ${NSIS_PTR_SIZE}
        IntPtrOp $7 $R6 + $7
        System::Call '*$7(p .r8)'
        ${If} $8 P<> 0
          System::Call 'kernel32::WaitForSingleObject(p r8, i R5) i .r0'
          ${If} $0 <> 0
            StrCpy $R5 0
            System::Call 'kernel32::TerminateProcess(p r8, i 1)'
            System::Call 'kernel32::WaitForSingleObject(p r8, i 5000)'
          ${EndIf}
          System::Call 'kernel32::CloseHandle(p r8)'
        ${EndIf}
      ${Next}
    ${EndIf}
    StrCpy $R7 0
    ${If} ${FileExists} $9
      ${For} $5 1 80
        ClearErrors
        FileOpen $0 $9 a
        ${IfNot} ${Errors}
          FileClose $0
          StrCpy $R7 0
          ${Break}
        ${EndIf}
        StrCpy $R7 1
        Sleep 250
      ${Next}
      ClearErrors
    ${EndIf}
  ${EndIf}
  System::Free $R6
  System::Free $3
  System::Free $2
  Push $R7
  System::Store L
FunctionEnd
!macroend

!macro TesseraRunning NAME DO RESULT
  Push "${NAME}"
  Push "${DO}"
  !ifdef __UNINSTALL__
    Call un.TesseraRunning
  !else
    Call TesseraRunning
  !endif
  Pop ${RESULT}
!macroend
