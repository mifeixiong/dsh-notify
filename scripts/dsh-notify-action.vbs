Option Explicit
Dim shell, uri, query, params, pair, eq, key, val, action, sessionId, token, originRaw, originOk, origin, reg, http, body, noFocus, p, rest, slash
Set shell = CreateObject("WScript.Shell")
If WScript.Arguments.Count = 0 Then WScript.Quit 0
uri = Trim(WScript.Arguments(0))
If Len(uri) >= 2 Then
  If Left(uri, 1) = Chr(34) And Right(uri, 1) = Chr(34) Then uri = Mid(uri, 2, Len(uri) - 2)
End If

Function UrlDecode(s)
  Dim i, c, hex, out
  out = ""
  i = 1
  Do While i <= Len(s)
    c = Mid(s, i, 1)
    If c = "+" Then
      out = out & " "
      i = i + 1
    ElseIf c = "%" And i + 2 <= Len(s) Then
      hex = Mid(s, i + 1, 2)
      If IsHex(hex) Then
        out = out & ChrW(CLng("&H" & hex))
        i = i + 3
      Else
        out = out & c
        i = i + 1
      End If
    Else
      out = out & c
      i = i + 1
    End If
  Loop
  UrlDecode = out
End Function

Function IsHex(s)
  Dim j, ch
  IsHex = (Len(s) = 2)
  If Not IsHex Then Exit Function
  For j = 1 To 2
    ch = Asc(UCase(Mid(s, j, 1)))
    If Not ((ch >= 48 And ch <= 57) Or (ch >= 65 And ch <= 70)) Then IsHex = False
  Next
End Function

Function JsonEscape(s)
  Dim t
  t = Replace(s, "\", "\\")
  t = Replace(t, Chr(34), "\" & Chr(34))
  t = Replace(t, vbCr, " ")
  t = Replace(t, vbLf, " ")
  t = Replace(t, vbTab, " ")
  JsonEscape = t
End Function

Set params = CreateObject("Scripting.Dictionary")
query = ""
If InStr(uri, "?") > 0 Then query = Mid(uri, InStr(uri, "?") + 1)
If query <> "" Then
  For Each pair In Split(query, "&")
    If Len(pair) > 0 Then
      eq = InStr(pair, "=")
      If eq > 0 Then
        key = LCase(UrlDecode(Left(pair, eq - 1)))
        val = UrlDecode(Mid(pair, eq + 1))
      Else
        key = LCase(UrlDecode(pair))
        val = ""
      End If
      If Not params.Exists(key) Then params.Add key, val
    End If
  Next
End If

action = ""
If params.Exists("action") Then action = LCase(Trim(params("action")))
If action = "" Then
  p = InStr(uri, "://")
  If p > 0 Then
    rest = Mid(uri, p + 3)
    slash = InStr(rest, "/")
    If slash > 0 Then action = LCase(Left(rest, slash - 1)) Else action = LCase(rest)
  End If
End If

If action = "dismiss" Then WScript.Quit 0
If action <> "view" Then WScript.Quit 0
If Not params.Exists("session") Or Not params.Exists("token") Or Not params.Exists("origin") Then WScript.Quit 0
sessionId = Trim(params("session"))
token = Trim(params("token"))
originRaw = Trim(params("origin"))
If sessionId = "" Or token = "" Or originRaw = "" Then WScript.Quit 0

' Origin must be a loopback HTTP(S) root; reject userinfo, paths, queries.
Set reg = New RegExp
reg.IgnoreCase = True
reg.Pattern = "^https?://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]{1,5})?/?$"
originOk = reg.Test(originRaw)
If Not originOk Then WScript.Quit 0
origin = originRaw
If Right(origin, 1) = "/" Then origin = Left(origin, Len(origin) - 1)

' Focus DSH first so the window comes up immediately, then report the target session.
noFocus = shell.ExpandEnvironmentStrings("%DSH_NOTIFY_NO_FOCUS%")
If noFocus <> "1" Then
  On Error Resume Next
  CreateObject("Shell.Application").ShellExecute "dsh://open", "", "", "open", 1
  On Error GoTo 0
End If

body = "{""token"":""" & JsonEscape(token) & """,""sessionId"":""" & JsonEscape(sessionId) & """,""action"":""view""}"
On Error Resume Next
Set http = CreateObject("MSXML2.ServerXMLHTTP.6.0")
http.setTimeouts 500, 500, 500, 1000
http.setProxy 1
http.Open "POST", origin & "/dsh-notify/activate", False
http.SetRequestHeader "Content-Type", "application/json; charset=utf-8"
http.Send body
On Error GoTo 0
WScript.Quit 0