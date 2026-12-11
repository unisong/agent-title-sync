Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")

strHome = objShell.ExpandEnvironmentStrings("%USERPROFILE%")
strScriptDir = objFSO.GetParentFolderName(WScript.ScriptFullName)
strShim = strHome & "\.agent-title-sync\run.mjs"
If Not objFSO.FileExists(strShim) Then
  strShim = strScriptDir & "\bin\agent-title-sync.mjs"
End If

' Resolve node.exe dynamically via PATH first, then standard Windows install locations
strNode = "node"
strProgFiles = objShell.ExpandEnvironmentStrings("%ProgramFiles%")
If objShell.Run("cmd /c where node >nul 2>&1", 0, True) <> 0 Then
  If objFSO.FileExists(strProgFiles & "\nodejs\node.exe") Then
    strNode = """" & strProgFiles & "\nodejs\node.exe"""
  End If
End If

objShell.Run strNode & " --no-warnings """ & strShim & """ ui", 0, False
