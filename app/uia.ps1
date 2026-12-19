# Opensky UI Automation reader: one JSON request per line on stdin, one JSON answer per line.
# Reads the window in front, the focused control, named controls, and the text of the web page
# in a browser in front. Never a password. Acts in two ways only: bring a window to the front,
# and press a control its own last search found (Press).
$ErrorActionPreference = "Stop"
# UTF-8 both ways: the console's own code page turned every non-Latin character into "?"
# (12-16: a page in several languages read as "???").
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
[Console]::InputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, System.Windows.Forms
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, UIAutomationProvider @"
using System; using System.Runtime.InteropServices; using System.Text;
public static class OskyWin {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
  // Open windows, for AIOS switch_to: visible, titled, top-level, not tool windows.
  public delegate bool EnumProc(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc f, IntPtr l);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern int GetWindowLong(IntPtr h, int i);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint cmd);
  [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int a, out int v, int s);
  public static System.Collections.Generic.List<IntPtr> Windows() {
    var all = new System.Collections.Generic.List<IntPtr>();
    EnumWindows((h, l) => {
      if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero) return true;      // owned: dialogs, popups
      if ((GetWindowLong(h, -20) & 0x80) != 0) return true;                          // WS_EX_TOOLWINDOW
      int cloaked; if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0) return true;
      var sb = new StringBuilder(4); if (GetWindowText(h, sb, 4) == 0) return true;
      all.Add(h); return true; }, IntPtr.Zero);
    return all;
  }
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
  [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] static extern bool BringWindowToTop(IntPtr h);
  [DllImport("user32.dll")] static extern bool AttachThreadInput(uint a, uint b, bool attach);
  [DllImport("kernel32.dll")] static extern uint GetCurrentThreadId();
  // Classic Win32 and WinForms controls: .NET's own providers give them their type, patterns
  // and "this is a password". It loads them by walking the call stack and dies on a PowerShell
  // frame, silently, and then every one is a bare Pane whose name is its text: a password box's
  // is the password (measured 12-18). On a thread of its own there is no such frame.
  public static string Proxies() {
    string err = null;
    var t = new System.Threading.Thread(() => {
      try { System.Windows.Automation.ClientSettings.RegisterClientSideProviders(new System.Windows.Automation.ClientSideProviderDescription[0]); }
      catch (Exception e) { err = e.Message; } });
    t.Start(); t.Join(); return err;
  }
  // Bring a window to the front. Windows lets only the foreground thread hand the foreground
  // on, so join its input queue for the moment of the switch.
  public static bool Focus(IntPtr h) {
    if (IsIconic(h)) ShowWindow(h, 9);   // SW_RESTORE
    IntPtr fg = GetForegroundWindow(); uint p;
    uint fgThread = GetWindowThreadProcessId(fg, out p), me = GetCurrentThreadId();
    bool joined = fgThread != me && AttachThreadInput(me, fgThread, true);
    try { BringWindowToTop(h); SetForegroundWindow(h); }
    finally { if (joined) AttachThreadInput(me, fgThread, false); }
    return GetForegroundWindow() == h;
  }
}
"@
# Physical pixels for both the screen and every control, so 0-1000 means the same at 125% or 150%.
# Per-monitor (v2), as Electron is: "system aware" scales a second monitor at another scale by
# the primary's factor (12-16: a 125% monitor beside a 150% one read 2592 wide, not 2160), so
# its boxes would miss what Opensky captures and clicks there. Older Windows: system aware.
try { $pm = [OskyWin]::SetProcessDpiAwarenessContext([IntPtr]::new(-4)) } catch { $pm = $false }
if (-not $pm) { [void][OskyWin]::SetProcessDPIAware() }
$AE = [System.Windows.Automation.AutomationElement]
# Must come before anything else touches UI Automation. Without them a Pane may be a password
# box, so its name stays here (NameOf).
$Proxies = -not [OskyWin]::Proxies()
function NameOf($c) { if (-not $Proxies -and $c.ControlType -eq [System.Windows.Automation.ControlType]::Pane) { "" } else { $c.Name } }
$Primary = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$screen = $Primary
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
function Snapshot($maxControls, $expect, $find, $dialogs) {
  $h = [OskyWin]::GetForegroundWindow(); $pid0 = 0; [void][OskyWin]::GetWindowThreadProcessId($h, [ref]$pid0)
  $sb = New-Object System.Text.StringBuilder 512; [void][OskyWin]::GetWindowText($h, $sb, 512)
  $proc = ""; try { $proc = (Get-Process -Id $pid0).ProcessName } catch {}
  $out = @{ foreground = @{ title = $sb.ToString(); process = $proc; pid = $pid0 } }
  try {
    $f = $AE::FocusedElement; $c = $f.Current
    # id: the control's automation id. A Windows file dialog's file name box is 1001.
    $aid = [string]$c.AutomationId
    $foc = @{ type = (TypeName $c.ControlType); name = (NameOf $c); password = $c.IsPassword; id = $aid.Substring(0, [Math]::Min(64, $aid.Length)) }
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
        if ((NameOf $cc) -and -not $cc.IsOffscreen -and -not $cc.IsPassword) {
          $r = Norm $cc.BoundingRectangle
          if ($r) { [void]$controls.Add(@{ type = (TypeName $cc.ControlType); name = $cc.Name.Substring(0, [Math]::Min(80, $cc.Name.Length)); x = $r.x; y = $r.y; w = $r.w; h = $r.h }) }
        }
      }
    } catch {}
  }
  $out.controls = $controls
  if ($find -and $h -ne [IntPtr]::Zero) { $out.matches = Find $h $find }
  # Left out when it cannot be read: "none" would be a claim.
  if ($dialogs -and $h -ne [IntPtr]::Zero) { try { $out.dialogs = Dialogs $h } catch {} }
  $out
}
$Clickable = @("Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton", "ListItem",
               "SplitButton", "ComboBox", "TreeItem", "Edit", "Document", "Text", "Image", "DataItem")
# Many sites move the real check box off the page, or shrink it to a pixel, and draw their own on
# its label (designsystem.digital.gov, measured 12-19: x = -30028). It still toggles. Where the
# person sees it is what comes after it; with nothing visible there it is not on the screen, or
# is hidden from people on purpose, and stays unfound.
$Boxes = @("CheckBox", "RadioButton")
function Seen($r) { $r -and $r.w -gt 0 -and $r.h -gt 0 }
function Drawn($el) {
  $w = [System.Windows.Automation.TreeWalker]::RawViewWalker; $name = $el.Current.Name.Trim(); $next = $true
  foreach ($s in @($w.GetNextSibling($el), $w.GetPreviousSibling($el))) {
    $mine = $next; $next = $false
    if (-not $s) { continue }
    $c = $s.Current
    # Its own words, or the nameless picture after it. The one before it is another box's.
    if ($c.IsOffscreen -or @("Group", "Text", "Image") -notcontains (TypeName $c.ControlType)) { continue }
    $n = "$($c.Name)".Trim()
    if ($n -ne $name -and -not ($mine -and -not $n)) { continue }
    $r = Norm $c.BoundingRectangle
    if ((Seen $r) -and $r.h -le 250) { return $r }
  }
  # A browser may leave its label out altogether. Then: its row in the visible group it is in,
  # if the Tab key reaches it (a trap for bots is kept from people's keyboards too).
  $p = $w.GetParent($el); $b = Norm $el.Current.BoundingRectangle
  if (-not $p -or -not $b -or -not $el.Current.IsKeyboardFocusable) { return }
  $g = Norm $p.Current.BoundingRectangle; $f = Norm $AE::FromHandle([OskyWin]::GetForegroundWindow()).Current.BoundingRectangle
  if ((TypeName $p.Current.ControlType) -ne "Group" -or $p.Current.IsOffscreen -or -not (Seen $g) -or -not $f) { return }
  $y = $b.y + $b.h / 2
  if ($y -ge [Math]::Max($g.y, $f.y) -and $y -le [Math]::Min($g.y + $g.h, $f.y + $f.h)) { @{ x = $g.x; y = $b.y; w = $g.w; h = [Math]::Max(1, $b.h) } }
}
function Hit($el) {
  $cc = $el.Current
  if ($cc.IsPassword) { return $null }
  $r = Norm $cc.BoundingRectangle
  $type = TypeName $cc.ControlType
  if ($Boxes -contains $type -and ($cc.IsOffscreen -or -not (Seen $r))) {
    if (-not $cc.IsEnabled -or -not (How $el $type)) { return $null }   # never by a click: it is not there
    $r = Drawn $el
  } elseif ($cc.IsOffscreen) {
    # An option further down a list that AIOS has open: it can be chosen, though not clicked.
    if (-not $script:Opened -or $type -ne "ListItem" -or -not (How $el "ListItem")) { return $null }
    $r = @{ x = 0; y = 0; w = 1; h = 1 }
  }
  if (-not (Seen $r)) { return $null }
  if ($Clickable -notcontains $type) { return $null }
  $hit = @{ type = $type; name = $cc.Name.Substring(0, [Math]::Min(80, $cc.Name.Length)); enabled = $cc.IsEnabled; x = $r.x; y = $r.y; w = $r.w; h = $r.h }
  # Whether a check box is ticked or a radio button chosen, so AIOS clicks only to change it.
  # A half-ticked (indeterminate) box reports nothing.
  # A Windows 11 Settings switch (Bluetooth, Wi-Fi) is a Button that toggles.
  if ($type -eq "CheckBox" -or $type -eq "Button") {
    try { $ts = $el.GetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern).Current.ToggleState
          if ($ts -eq [System.Windows.Automation.ToggleState]::On) { $hit.checked = $true } elseif ($ts -eq [System.Windows.Automation.ToggleState]::Off) { $hit.checked = $false } } catch {}
  } elseif ($type -eq "RadioButton") {
    try { $hit.checked = [bool]$el.GetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern).Current.IsSelected } catch {}
  }
  $how = How $el $type
  if ($how -and $cc.IsEnabled) {
    $script:RefId++
    # field: not pressed like a button. A text box takes the cursor, a drop-down opens, an
    # option is chosen. Apart from ref, so a plain "click X" still clicks these.
    if ($FieldTypes -contains $type) { $hit.field = $script:RefId } else { $hit.ref = $script:RefId }
    $script:Refs[$script:RefId] = @{ el = $el; how = $how; hwnd = $script:FindIn; name = $cc.Name }
  }
  if ($type -eq "ComboBox" -and $cc.IsEnabled) {
    $box = TypeBox $el
    if ($box) {
      $script:RefId++; $hit.edit = $script:RefId
      $script:Refs[$script:RefId] = @{ el = $box; how = "focus"; hwnd = $script:FindIn; name = $box.Current.Name }
    }
  }
  $hit
}
# Where a drop-down takes typing, or nothing (measured 12-18): a browser's is itself a text
# box; WPF, WinForms and some web widgets hold one. A <select>, a button that opens a list and
# a read-only box are not for typing.
function TypeBox($el) {
  try {
    if ($el.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.IsReadOnly) { return $null }
    $t = $null
    if ($el.Current.IsKeyboardFocusable -and $el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$t)) { return $el }
    $is = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
    $in = $el.FindFirst([System.Windows.Automation.TreeScope]::Descendants, $is)
    if ($in -and $in.Current.IsKeyboardFocusable -and -not $in.Current.IsPassword) { return $in }
  } catch {}
}
# How a control is pressed without the pointer, or nothing: then a click at its place has to do.
# Only where the pattern means what a click means. A list or tree item is left out: its Invoke
# opens (a double-click, in Explorer), while a click only selects it. A button that opens a menu
# offers only expand/collapse in Chromium (measured 12-18), and a pressed button only toggle.
$Uia = "System.Windows.Automation."
$Patterns = @{ invoke = ([type]($Uia + "InvokePattern"))::Pattern; toggle = ([type]($Uia + "TogglePattern"))::Pattern
               select = ([type]($Uia + "SelectionItemPattern"))::Pattern; expand = ([type]($Uia + "ExpandCollapsePattern"))::Pattern }
$Ways = @{ Button = @("toggle", "invoke", "expand"); Hyperlink = @("invoke"); MenuItem = @("invoke", "toggle", "expand")
           SplitButton = @("invoke"); CheckBox = @("toggle"); RadioButton = @("select"); TabItem = @("select")
           Edit = @("focus"); ComboBox = @("open"); ListItem = @("choose"); DataItem = @("choose") }
$FieldTypes = @("Edit", "ComboBox", "ListItem", "DataItem")
$Patterns.open = $Patterns.expand; $Patterns.choose = $Patterns.select
$Opened = $null   # the drop-down Press opened, until an option is chosen or it closes
$Refs = @{}; $RefId = 0; $FindIn = [IntPtr]::Zero
function How($el, $type) {
  foreach ($w in $Ways[$type]) { if ($w -eq "focus") { if ($el.Current.IsKeyboardFocusable) { return $w } else { continue } }; $p = $null; if ($el.TryGetCurrentPattern($Patterns[$w], [ref]$p)) { return $w } }
}
function Closes($list) {
  for ($i = 0; $i -lt 12; $i++) {
    try { if ("$($list.Current.ExpandCollapseState)" -ne "Expanded") { return $true } } catch { return $true }
    Start-Sleep -Milliseconds 40
  }
  $false
}
# Press a control the last search found. $on ($true / $false, or $null for a plain press): a box
# that is already that way is left alone. Until `ran`, nothing has happened to the window; an
# error after it means the press may have taken, and nobody may press again without looking.
function Press($ref, $on) {
  $r = $script:Refs[$ref]
  if (-not $r) { return @{ ok = $false; ran = $false; error = "That control is from an older search." } }
  if ([OskyWin]::GetForegroundWindow() -ne $r.hwnd) { return @{ ok = $false; ran = $false; error = "A different window is in front now." } }
  try {
    $c = $r.el.Current
    if ($c.Name -ne $r.name) { return @{ ok = $false; ran = $false; error = "The control there changed." } }
    if (-not $c.IsEnabled) { return @{ ok = $false; ran = $false; error = "The control is greyed out now." } }
    if ($r.how -eq "focus") {
      # Nothing but the cursor moves, so failing is always "nothing happened".
      $script:Refs = @{}; $r.el.SetFocus()
      for ($i = 0; $i -lt 10; $i++) { if ($r.el.Current.HasKeyboardFocus) { return @{ ok = $true; ran = $true } }; Start-Sleep -Milliseconds 40 }
      return @{ ok = $false; ran = $false; error = "The cursor did not go into it." }
    }
    $p = $r.el.GetCurrentPattern($Patterns[$r.how])
    if ($null -ne $on) {
      $is = switch ($r.how) { "toggle" { $p.Current.ToggleState -eq "On" } "select" { $p.Current.IsSelected } default { $null } }
      if ($null -eq $is) { return @{ ok = $false; ran = $false; error = "That control is not a switch." } }
      if ($is -eq $on) { return @{ ok = $true; ran = $false } }
    }
    $open = $r.how -eq "expand" -and $p.Current.ExpandCollapseState -eq "Expanded"
  } catch { return @{ ok = $false; ran = $false; error = "The control is gone." } }
  $script:Refs = @{}   # one press a search
  try {
    switch ($r.how) {
      "invoke" { $p.Invoke() }
      "toggle" { $p.Toggle() }
      "select" { $p.Select() }
      "open" { $script:Opened = $p; if ("$($p.Current.ExpandCollapseState)" -ne "Expanded") { $p.Expand() } }
      "choose" {
        $p.Select(); $list = $script:Opened; $script:Opened = $null
        # A browser's <select> takes the choice and stays open; others close by themselves, and
        # say so a moment later. Closing one too soon is a click that opens it again (12-18).
        if ($list -and -not (Closes $list)) { try { $list.Collapse(); [void](Closes $list) } catch {} }
      }
      "expand" { if ($open) { $p.Collapse() } else { $p.Expand() } }
    }
  } catch { return @{ ok = $false; ran = $true; error = "The control reported an error." } }
  @{ ok = $true; ran = $true }
}
# Set-of-Mark: the interactive controls visible in the window in front, for AIOS to number on
# the screenshot so its model answers "click 7" instead of guessing pixels. One FindAll with
# a cache request (a whole page in ~75 ms, measured 12-16 in Brave), never a password's value.
$MarkTypes = @("Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton", "ListItem",
               "SplitButton", "ComboBox", "TreeItem", "Edit", "DataItem")
# $types: only these, so a page full of links cannot use up $max before its check boxes.
function Marks($max, $types) {
  $h = [OskyWin]::GetForegroundWindow()
  if ($h -eq [IntPtr]::Zero) { return @{ marks = @() } }
  $want = @($MarkTypes | Where-Object { -not $types -or $types -contains $_ })
  $conds = @(foreach ($t in $want) { New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::$t) })
  # An "or" of one condition is refused.
  $or = if ($conds.Count -eq 1) { $conds[0] } else { New-Object System.Windows.Automation.OrCondition(,[System.Windows.Automation.Condition[]]$conds) }
  $on = New-Object System.Windows.Automation.PropertyCondition($AE::IsOffscreenProperty, $false)
  $cond = New-Object System.Windows.Automation.AndCondition($or, $on)
  $cr = New-Object System.Windows.Automation.CacheRequest
  foreach ($pp in @($AE::NameProperty, $AE::ControlTypeProperty, $AE::BoundingRectangleProperty, $AE::IsEnabledProperty, $AE::IsPasswordProperty)) { $cr.Add($pp) }
  $cr.AutomationElementMode = [System.Windows.Automation.AutomationElementMode]::None
  # The root first: taken under the cache request it would be cache-only and FindAll refuses it
  # ("SafeHandle cannot be null", measured 12-16).
  $root = $AE::FromHandle($h)
  $cr.Push(); try { $all = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond) } finally { $cr.Pop() }
  $out = New-Object System.Collections.ArrayList
  foreach ($e in $all) {
    $c = $e.Cached
    if (-not $c.IsEnabled) { continue }
    $r = Norm $c.BoundingRectangle
    if (-not $r -or $r.w -lt 4 -or $r.h -lt 4) { continue }
    $cx = $r.x + $r.w / 2; $cy = $r.y + $r.h / 2
    if ($cx -lt 0 -or $cy -lt 0 -or $cx -gt 1000 -or $cy -gt 1000) { continue }   # not on this screen
    $n = [string]$c.Name
    [void]$out.Add(@{ type = (TypeName $c.ControlType); name = $n.Substring(0, [Math]::Min(60, $n.Length)); password = $c.IsPassword; x = $r.x; y = $r.y; w = $r.w; h = $r.h })
    if ($out.Count -ge $max) { break }
  }
  # Looking for a name ($types): the boxes a page draws itself, too (Drawn).
  $sw = [Diagnostics.Stopwatch]::StartNew()
  foreach ($t in @($Boxes | Where-Object { $types -contains $_ })) {
    $is = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::$t)
    foreach ($e in $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $is)) {
      if ($out.Count -ge $max -or $sw.ElapsedMilliseconds -gt 600) { break }
      $c = $e.Current
      if (-not $c.IsEnabled -or -not $c.Name -or (-not $c.IsOffscreen -and (Seen (Norm $c.BoundingRectangle)))) { continue }
      $r = Drawn $e
      if ($r) { [void]$out.Add(@{ type = $t; name = $c.Name.Substring(0, [Math]::Min(60, $c.Name.Length)); x = $r.x; y = $r.y; w = $r.w; h = $r.h }) }
    }
  }
  @{ marks = $out.ToArray() }
}
# The boxes (dialogs) open inside the window in front, for AIOS to say what a click brought up, or
# why a control is out of reach. covers: nothing else on its page can be used. A site's own box
# does not call itself modal (geico.com, measured 12-19), and a cookie banner is a box as well, so
# what can still be pressed outside it decides.
function Dialogs($h) {
  $scope = [System.Windows.Automation.TreeScope]::Descendants; $out = New-Object System.Collections.ArrayList
  $on = New-Object System.Windows.Automation.PropertyCondition($AE::IsOffscreenProperty, $false)
  $type = { param($t) New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::$t) }
  $can = New-Object System.Windows.Automation.AndCondition($on, (New-Object System.Windows.Automation.OrCondition(,[System.Windows.Automation.Condition[]]@($MarkTypes | ForEach-Object { & $type $_ }))))
  $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
  foreach ($d in $AE::FromHandle($h).FindAll($scope, (New-Object System.Windows.Automation.AndCondition($on, (& $type "Window"))))) {
    if ($out.Count -ge 5) { break }
    try {
      $n = NameOf $d.Current
      if (-not $n) { $t = $d.FindFirst($scope, (New-Object System.Windows.Automation.AndCondition($on, (& $type "Text")))); if ($t) { $n = $t.Current.Name } }
      $covers = $false
      try { $covers = [bool]$d.GetCurrentPattern([System.Windows.Automation.WindowPattern]::Pattern).Current.IsModal } catch {}
      if (-not $covers) {
        $page = $walker.GetParent($d)
        while ($page -and (TypeName $page.Current.ControlType) -ne "Document") { $page = $walker.GetParent($page) }
        if ($page) { $mine = $d.FindAll($scope, $can).Count; $covers = $mine -gt 0 -and $page.FindAll($scope, $can).Count -le $mine }
      }
      [void]$out.Add(@{ name = "$n".Substring(0, [Math]::Min(80, "$n".Length)); covers = $covers })
    } catch {}
  }
  ,$out
}
# Controls named $text in the window in front: exact (any case) first; only if none, names
# that contain it. Only the matches leave, never the rest of the window.
function Find($h, $text) {
  $script:Refs = @{}
  if ($script:Opened) { try { $up = $script:FindIn -eq $h -and "$($script:Opened.Current.ExpandCollapseState)" -eq "Expanded" } catch { $up = $false }; if (-not $up) { $script:Opened = $null } }
  $script:FindIn = $h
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
# The web page in front, as text, for AIOS read_page. Browsers only; password values are never
# part of a page's text (UI Automation masks them). Address from the address bar's value.
$Browsers = @("brave", "chrome", "msedge", "firefox", "opera", "vivaldi", "arc")
$AddressNames = @("Address and search bar", "Search with Google or enter address", "Search or enter address")
function Page($max) {
  $h = [OskyWin]::GetForegroundWindow(); $pid0 = 0; [void][OskyWin]::GetWindowThreadProcessId($h, [ref]$pid0)
  $sb = New-Object System.Text.StringBuilder 512; [void][OskyWin]::GetWindowText($h, $sb, 512)
  $proc = ""; try { $proc = (Get-Process -Id $pid0).ProcessName } catch {}
  if ($Browsers -notcontains $proc.ToLower()) { return @{ error = "The window in front is not a browser." } }
  $root = $AE::FromHandle($h)
  $scope = [System.Windows.Automation.TreeScope]::Descendants
  $isDoc = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
  $doc = $null
  # Chromium builds its tree for the first UI Automation client that asks: a moment, then again.
  for ($try = 0; $try -lt 3 -and $null -eq $doc; $try++) {
    $doc = $root.FindFirst($scope, $isDoc); if ($null -eq $doc) { Start-Sleep -Milliseconds 300 }
  }
  $url = ""
  foreach ($n in $AddressNames) {
    $c = New-Object System.Windows.Automation.AndCondition(
      (New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)),
      (New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $n)))
    $e = $root.FindFirst($scope, $c)
    if ($e) { try { $url = $e.GetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern).Current.Value } catch {}; break }
  }
  $text = $null
  if ($doc) {
    try { $text = $doc.GetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern).DocumentRange.GetText($max + 1) } catch {}
    if ([string]::IsNullOrWhiteSpace($text)) {
      # No text pattern: the names of the page's text, in order, bounded.
      $parts = New-Object System.Collections.Generic.List[string]; $len = 0
      $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
      $stack = New-Object System.Collections.Generic.Stack[object]; $stack.Push($doc)
      $sw = [Diagnostics.Stopwatch]::StartNew(); $seen = 0
      while ($stack.Count -gt 0 -and $seen -lt 4000 -and $sw.ElapsedMilliseconds -lt 1500 -and $len -le $max) {
        $el = $stack.Pop(); $seen++
        try { $cc = $el.Current; if (-not $cc.IsPassword -and $cc.Name -and (TypeName $cc.ControlType) -in @("Text", "Hyperlink", "Button", "ListItem", "Heading")) { $parts.Add($cc.Name); $len += $cc.Name.Length + 1 } } catch {}
        $kids = New-Object System.Collections.Generic.List[object]
        $k = $walker.GetFirstChild($el); while ($k) { $kids.Add($k); $k = $walker.GetNextSibling($k) }
        for ($i = $kids.Count - 1; $i -ge 0; $i--) { $stack.Push($kids[$i]) }
      }
      $text = $parts -join "`n"
    }
  }
  if ($null -eq $doc) { return @{ error = "The page has not exposed its text yet; try again in a moment." } }
  $cut = $text.Length -gt $max
  @{ page = @{ title = $sb.ToString(); url = $url; process = $proc; text = $(if ($cut) { $text.Substring(0, $max) } else { $text }); truncated = $cut } }
}
# Open windows and browser tabs whose title (or app) holds $name: only the matches, with the
# window handle; the caller turns handles into ids and keeps them on this computer.
function WindowsMatching($name) {
  $want = $name.ToLower(); $hits = New-Object System.Collections.Generic.List[object]
  $tabCond = New-Object System.Windows.Automation.PropertyCondition($AE::ControlTypeProperty, [System.Windows.Automation.ControlType]::TabItem)
  $sw = [Diagnostics.Stopwatch]::StartNew()
  foreach ($h in [OskyWin]::Windows()) {
    $sb = New-Object System.Text.StringBuilder 512; [void][OskyWin]::GetWindowText($h, $sb, 512); $title = $sb.ToString()
    $pid0 = 0; [void][OskyWin]::GetWindowThreadProcessId($h, [ref]$pid0)
    $proc = ""; try { $proc = (Get-Process -Id $pid0).ProcessName } catch {}
    if ($proc -eq "electron" -and $title -like "Opensky*") { continue }   # the bar itself
    $t = $title.ToLower(); $p = $proc.ToLower()
    if ($t.Contains($want) -or $p -eq $want -or $p.Contains($want)) {
      $hits.Add(@{ hwnd = [int64]$h; title = $title; process = $proc; exact = ($t -eq $want -or $p -eq $want) })
    }
    # A browser's other tabs: their names are the pages' titles.
    if ($Browsers -contains $p -and $sw.ElapsedMilliseconds -lt 2500) {
      try {
        foreach ($tab in $AE::FromHandle($h).FindAll([System.Windows.Automation.TreeScope]::Descendants, $tabCond)) {
          # Chromium adds the hover card's states to a tab's name: "Inbox - Memory usage - 79.6 MB".
          $n = $tab.Current.Name -replace '(\s+-\s+(Memory usage - [\d.,]+\s*[KMGT]?B|Audio playing|Muted|Pinned|Network error|Crashed|Paused|Picture-in-picture|Sharing [^-]+|Recording [^-]+|Using [^-]+|Bluetooth [^-]+|USB [^-]+))+$', ''
          if ($n -and $n.ToLower().Contains($want)) {
            $hits.Add(@{ hwnd = [int64]$h; title = $title; process = $proc; tab = $n.Substring(0, [Math]::Min(200, $n.Length)); exact = ($n.ToLower() -eq $want) })
          }
        }
      } catch {}
    }
    if ($hits.Count -ge 20) { break }
  }
  @{ windows = $hits.ToArray() }
}
function FocusWindow($hwnd) {
  $h = [IntPtr][int64]$hwnd
  if (-not ([OskyWin]::Windows() -contains $h)) { return @{ ok = $false; error = "That window is gone." } }
  $ok = [OskyWin]::Focus($h)
  @{ ok = $ok; error = $(if ($ok) { $null } else { "Windows did not bring the window to the front." }) }
}
# Where one of the person's own folders really is (OneDrive may have moved Documents).
function KnownFolder($name) {
  $p = switch ($name) {
    "desktop" { [Environment]::GetFolderPath("DesktopDirectory") }
    "documents" { [Environment]::GetFolderPath("MyDocuments") }
    "pictures" { [Environment]::GetFolderPath("MyPictures") }
    "music" { [Environment]::GetFolderPath("MyMusic") }
    "videos" { [Environment]::GetFolderPath("MyVideos") }
    "downloads" {
      $v = (Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\User Shell Folders' -ErrorAction SilentlyContinue).'{374DE290-123F-4565-9164-39C4925E467B}'
      if ($v) { [Environment]::ExpandEnvironmentVariables($v) } else { Join-Path $env:USERPROFILE "Downloads" }
    }
    default { $null }
  }
  if ($p -and (Test-Path -LiteralPath $p -PathType Container)) { @{ path = $p } } else { @{ error = "No such folder." } }
}
[Console]::Out.WriteLine('{"ready":true}'); [Console]::Out.Flush()
while ($null -ne ($line = [Console]::In.ReadLine())) {
  try {
    $req = $line | ConvertFrom-Json; $sw0 = [Diagnostics.Stopwatch]::StartNew()
    # 0-1000 is relative to the display AIOS is working on (the one the window in front is on),
    # not always the primary: Opensky sends its bounds in physical pixels. Else the primary.
    $s = $req.screen
    $screen = if ($s -and [int]$s.width -gt 0 -and [int]$s.height -gt 0) { New-Object System.Drawing.Rectangle([int]$s.x, [int]$s.y, [int]$s.width, [int]$s.height) } else { $Primary }
    if ($req.op -eq "page") { $ans = Page ([int]$req.max) }
    elseif ($req.op -eq "marks") { $ans = Marks ([Math]::Max(1, [Math]::Min(300, [int]$req.max))) $req.types }
    elseif ($req.op -eq "press") { $ans = Press ([int]$req.ref) $req.on }
    elseif ($req.op -eq "folder") { $ans = KnownFolder ([string]$req.name) }
    elseif ($req.op -eq "windows") { $ans = WindowsMatching ([string]$req.name) }
    elseif ($req.op -eq "focus") { $ans = FocusWindow ([int64]$req.hwnd) } else { $ans = Snapshot ([int]$req.controls) ([string]$req.expect) ([string]$req.find) ($req.dialogs -eq $true) }
    $ans.ms = $sw0.ElapsedMilliseconds; $ans.id = $req.id
  }
  catch { $ans = @{ id = $null; error = $_.Exception.Message } }
  [Console]::Out.WriteLine(($ans | ConvertTo-Json -Depth 5 -Compress)); [Console]::Out.Flush()
}
