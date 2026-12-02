; OnlyKey portable launcher (no installer, no admin rights)
;
; One .exe that runs OnlyKey for the current user only. It never writes to
; Program Files or HKLM and asks for no elevation, so it works on machines
; where the user is not a local administrator (issue #266).
;
; On first run it unpacks the app into
;   %LOCALAPPDATA%\OnlyKey Portable\<version>
; and starts it from there; later runs of the same version start it straight
; away. A "portable" marker file next to nw.exe turns off the in-app updater
; (it would download the admin installer). Older unpacked versions that are
; not running are removed. Arguments are passed through to the app.
;
; Quit a running OnlyKey (tray icon > Quit) before starting a new version:
; the app allows one running copy, so a new version may hand over to the old
; one instead of starting.

!include "FileFunc.nsh"
!include "LogicLib.nsh"

!define dest "{{dest}}"
!define src "{{src}}"
!define name "{{name}}"
!define productName "{{productName}}"
!define version "{{version}}"
!define versionQuad "{{versionQuad}}"
!define companyName "{{companyName}}"
!define icon "{{icon}}"

!define exec "nw.exe"
!define root "$LOCALAPPDATA\${name} Portable"

Unicode true
SetCompressor /SOLID lzma
RequestExecutionLevel user

Name "${productName} Portable"
Icon "${icon}"
OutFile "${dest}"
SilentInstall silent
CRCCheck on

VIProductVersion ${versionQuad}
VIAddVersionKey ProductName "${productName} Portable"
VIAddVersionKey CompanyName "${companyName}"
VIAddVersionKey LegalCopyright "Copyright (c) ${companyName}"
VIAddVersionKey FileVersion "${version}"
VIAddVersionKey ProductVersion "${version}"
VIAddVersionKey FileDescription "${productName} ${version} (portable, no installation)"

Section "Run"
    StrCpy $0 "${root}\${version}"

    ; ".unpacked" is written last, so a run that was interrupted while
    ; unpacking is detected and the folder is unpacked again.
    ${IfNot} ${FileExists} "$0\.unpacked"
        RMDir /r "$0"
        ClearErrors
        SetOutPath "$0"
        File /r "${src}\*"
        ${If} ${Errors}
            MessageBox MB_ICONSTOP "${productName} could not be unpacked to $0."
            Abort
        ${EndIf}
        FileOpen $1 "$0\portable" w
        FileWrite $1 "${productName} portable ${version}$\r$\n"
        FileClose $1
        FileOpen $1 "$0\.unpacked" w
        FileClose $1

        ; Remove older unpacked versions. A folder is renamed first and only
        ; deleted if the rename worked: Windows refuses to rename a folder
        ; while a running copy has files open in it, so a version that is
        ; still running (in the tray, say) is left whole, not half-deleted.
        ; The next run tries again.
        FindFirst $2 $3 "${root}\*"
        ${DoWhile} $3 != ""
            ${If} $3 != "."
            ${AndIf} $3 != ".."
            ${AndIf} $3 != "${version}"
                ClearErrors
                Rename "${root}\$3" "${root}\$3.remove"
                ${IfNot} ${Errors}
                    RMDir /r "${root}\$3.remove"
                ${EndIf}
            ${EndIf}
            FindNext $2 $3
        ${Loop}
        FindClose $2
    ${EndIf}

    ${GetParameters} $4
    SetOutPath "$0"
    Exec '"$0\${exec}" $4'
SectionEnd
