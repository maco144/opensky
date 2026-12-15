# Opensky UI Automation reader: one JSON request per line on stdin, one JSON answer per line.
# Reads only: the window in front, the focused control and named controls. Never a password.
$ErrorActionPreference = "Stop"
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class OskyWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@
# Physical pixels for both the screen and every control, so 0-1000 means the same at 125% or 150%.
[void][OskyWin]::SetProcessDPIAware()
$AE = [System.Windows.Automation.AutomationElement]
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
function Norm($r) {
  if ($r.IsEmpty -or [double]::IsInfinity($r.Width)) { return $null }
  @{ x = [int](($r.X - $screen.X) * 1000 / $screen.Width); y = [int](($r.Y - $screen.Y) * 1000 / $screen.Height);
     w = [int]($r.Width * 1000 / $screen.Width); h = [int]($r.Height * 1000 / $screen.Height) }
}
function TypeName($ct) { $n = $ct.ProgrammaticName; if ($n.StartsWith('ControlType.')) { $n.Substring(12) } else { $n } }
function TextOf($el) {
  try { $tp = $el.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern); return $tp.DocumentRange.GetText(20000) } catch {}
  try { $vp = $el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern); return $vp.Current.Value } catch {}
  return $null
}
function Snapshot($maxControls, $expect, $find) {
  $h = [OskyWin]::GetForegroundWindow(); $pid0 = 0; [void][OskyWin]::GetWindowThreadProcessId($h, [ref]$pid0)
  $sb = New-Object System.Text.StringBuilder 512; [void][OskyWin]::GetWindowText($h, $sb, 512)
  $proc = ""; try { $proc = (Get-Process -Id $pid0).ProcessName } catch {}
  $out = @{ foreground = @{ title = $sb.ToString(); process = $proc; pid = $pid0 } }
  try {
    $f = $AE::FocusedElement; $c = $f.Current
    $foc = @{ type = (TypeName $c.ControlType); name = $c.Name; password = $c.IsPassword }
    if (-not $c.IsPassword) {
      $t = TextOf $f
      if ($t -ne $null) {
        $foc.length = $t.Length
        # The text stays here: the kernel learns only its length and whether it holds what it typed.
        if ($expect) { $foc.contains = (($t -replace "`r`n", "`n") -replace "`r", "`n").Contains((($expect -replace "`r`n", "`n") -replace "`r", "`n")) }
      }
    }
    $out.focused = $foc
  } catch {}
  $controls = New-Object System.Collections.ArrayList
  if ($maxControls -gt 0 -and $h -ne [IntPtr]::Zero) {
    try {
      $root = $AE::FromHandle($h); $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
      $queue = New-Object System.Collections.Queue; $queue.Enqueue($root); $seen = 0
      $sw = [Diagnostics.Stopwatch]::StartNew()
      while ($queue.Count -gt 0 -and $seen -lt 400 -and $controls.Count -lt $maxControls -and $sw.ElapsedMilliseconds -lt 700) {
        $el = $queue.Dequeue(); $seen++
        $child = $walker.GetFirstChild($el)
        while ($child -ne $null) { $queue.Enqueue($child); $child = $walker.GetNextSibling($child) }
        $cc = $el.Current
        if ($cc.Name -and -not $cc.IsOffscreen -and -not $cc.IsPassword) {
          $r = Norm $cc.BoundingRectangle
          if ($r) { [void]$controls.Add(@{ type = (TypeName $cc.ControlType); name = $cc.Name.Substring(0, [Math]::Min(80, $cc.Name.Length)); x = $r.x; y = $r.y; w = $r.w; h = $r.h }) }
        }
      }
    } catch {}
  }
  $out.controls = $controls
  if ($find -and $h -ne [IntPtr]::Zero) { $out.matches = Find $h $find }
  $out
}
$Clickable = @("Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton", "ListItem",
               "SplitButton", "ComboBox", "TreeItem", "Edit", "Document", "Text", "Image", "DataItem")
function Hit($el) {
  $cc = $el.Current
  if ($cc.IsOffscreen -or $cc.IsPassword) { return $null }
  $r = Norm $cc.BoundingRectangle
  if (-not $r -or $r.w -le 0 -or $r.h -le 0) { return $null }
  $type = TypeName $cc.ControlType
  if ($Clickable -notcontains $type) { return $null }
  @{ type = $type; name = $cc.Name.Substring(0, [Math]::Min(80, $cc.Name.Length)); enabled = $cc.IsEnabled; x = $r.x; y = $r.y; w = $r.w; h = $r.h }
}
# Controls named $text in the window in front: exact (any case) first; only if none, names
# that contain it. Only the matches leave, never the rest of the window.
function Find($h, $text) {
  $root = $AE::FromHandle($h); $hits = New-Object System.Collections.ArrayList
  $cond = New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $text, [System.Windows.Automation.PropertyConditionFlags]::IgnoreCase)
  foreach ($el in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)) {
    $hit = Hit $el; if ($hit) { $hit.exact = $true; [void]$hits.Add($hit) }
    if ($hits.Count -ge 10) { break }
  }
  if ($hits.Count -eq 0) {
    $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
    $queue = New-Object System.Collections.Queue; $queue.Enqueue($root); $seen = 0
    $sw = [Diagnostics.Stopwatch]::StartNew(); $low = $text.ToLowerInvariant()
    while ($queue.Count -gt 0 -and $seen -lt 1500 -and $hits.Count -lt 10 -and $sw.ElapsedMilliseconds -lt 1200) {
      $el = $queue.Dequeue(); $seen++
      $child = $walker.GetFirstChild($el)
      while ($child -ne $null) { $queue.Enqueue($child); $child = $walker.GetNextSibling($child) }
      $n = $el.Current.Name
      if ($n -and $n.ToLowerInvariant().Contains($low)) { $hit = Hit $el; if ($hit) { $hit.exact = $false; [void]$hits.Add($hit) } }
    }
  }
  ,$hits
}
[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try { $req = $line | ConvertFrom-Json; $sw0 = [Diagnostics.Stopwatch]::StartNew(); $ans = Snapshot ([int]$req.controls) ([string]$req.expect) ([string]$req.find); $ans.ms = $sw0.ElapsedMilliseconds; $ans.id = $req.id }
  catch { $ans = @{ id = $null; error = $_.Exception.Message } }
  [Console]::Out.WriteLine(($ans | ConvertTo-Json -Depth 5 -Compress)); [Console]::Out.Flush()
}
