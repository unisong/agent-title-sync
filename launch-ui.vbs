Set objShell = CreateObject("WScript.Shell")
Set objFSO = CreateObject("Scripting.FileSystemObject")

strHome = objShell.ExpandEnvironmentStrings("%USERPROFILE%")
strScriptDir = objFSO.GetParentFolderName(WScript.ScriptFullName)
strShim = strHome & "\.agent-title-sync\run.mjs"
If Not objFSO.FileExists(strShim) Then
  strShim = strScriptDir & "\bin\agent-title-sync.mjs"
End If

' Resolve node.exe dynamically: cached runtime node-path.txt -> PATH -> standard Windows install locations
strNode = ""
strCachedNodeFile = strHome & "\.agent-title-sync\runtime\node-path.txt"
If objFSO.FileExists(strCachedNodeFile) Then
  Set objFile = objFSO.OpenTextFile(strCachedNodeFile, 1)
  If Not objFile.AtEndOfStream Then
    strCandidate = Trim(Replace(Replace(objFile.ReadAll, vbCr, ""), vbLf, ""))
    If strCandidate <> "" And objFSO.FileExists(strCandidate) Then
      strNode = """" & strCandidate & """"
    End If
  End If
  objFile.Close
End If

If strNode = "" Then
  strNode = "node"
  strProgFiles = objShell.ExpandEnvironmentStrings("%ProgramFiles%")
  If objShell.Run("cmd /c where node >nul 2>&1", 0, True) <> 0 Then
    If objFSO.FileExists(strProgFiles & "\nodejs\node.exe") Then
      strNode = """" & strProgFiles & "\nodejs\node.exe"""
    End If
  End If
End If

objShell.Run strNode & " --no-warnings """ & strShim & """ ui", 0, False
