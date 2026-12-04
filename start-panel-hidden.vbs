Option Explicit
Dim panelDir, fso, sh, scriptDir
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("Wscript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
If fso.FileExists(scriptDir & "\src\index.js") Then
  panelDir = scriptDir
Else
  panelDir = "D:\l4d2-panel"
End If
sh.CurrentDirectory = panelDir
If Not fso.FolderExists(panelDir & "\data") Then
  fso.CreateFolder panelDir & "\data"
End If
sh.Environment("PROCESS")("PANEL_WINDOW") = "hidden"
sh.Run "cmd /c node src\index.js >> """ & panelDir & "\data\panel-stdout.log"" 2>&1", 0, False
