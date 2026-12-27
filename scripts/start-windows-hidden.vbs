Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
shell.CurrentDirectory = fso.GetParentFolderName(scriptDir)
batPath = fso.BuildPath(scriptDir, "start-windows.bat")
cmd = "cmd.exe /c " & Chr(34) & Chr(34) & batPath & Chr(34) & " --background" & Chr(34)
shell.Run cmd, 0, False
