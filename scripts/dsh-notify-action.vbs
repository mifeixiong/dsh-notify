Option Explicit
Dim shell, uri, ps, script, scriptDir, cmd
Set shell = CreateObject("WScript.Shell")
If WScript.Arguments.Count = 0 Then WScript.Quit 0
uri = WScript.Arguments(0)
shell.Environment("PROCESS")("DSH_NOTIFY_URI") = uri
scriptDir = CreateObject("Scripting.FileSystemObject").GetParentFolderName(WScript.ScriptFullName)
script = scriptDir & "\dsh-notify-action.ps1"
ps = shell.ExpandEnvironmentStrings("%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe")
cmd = """" & ps & """ -NoProfile -NonInteractive -ExecutionPolicy Bypass -WindowStyle Hidden -File """ & script & """"
shell.Run cmd, 0, False
