' Hidden launcher for the HA guardian service at logon.
Option Explicit
Dim fso, root, sh
Set fso = CreateObject("Scripting.FileSystemObject")
Set sh = CreateObject("WScript.Shell")
root = fso.GetParentFolderName(fso.GetParentFolderName(WScript.ScriptFullName))
sh.CurrentDirectory = root
sh.Run "node.exe """ & root & "\scripts\dsh-ha-service.mjs"" --logon", 0, False
