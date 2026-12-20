# Opensky demonstration recorder ("watch me"). Runs only between "watch me" and "done", as its
# own process, and writes one JSON event per line. It never reads the keyboard's text: it sees
# mouse buttons going down, the Enter key, and what a named field holds when you leave it.
# Never a password field's value. It presses nothing and changes nothing.
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, UIAutomationProvider, WindowsBase @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public class OskySee { public long at; public int x, y, times; public string type = "", name = "", toggle = ""; public bool password; public System.Windows.Rect box; }
public class OskyDown { public int kind, x, y; public bool twice; public long t; public IntPtr root; public OskySee see; }
public static class OskyRec {
  [StructLayout(LayoutKind.Sequential)] public struct PT { public int x, y; }
  [DllImport("user32.dll")] static extern short GetAsyncKeyState(int k);
  [DllImport("user32.dll")] static extern bool GetCursorPos(out PT p);
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(PT p);
  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint f);
  [DllImport("user32.dll")] static extern int GetSystemMetrics(int i);
  [DllImport("user32.dll")] static extern uint GetDoubleClickTime();
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] static extern bool SetProcessDpiAwarenessContext(IntPtr v);
  [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
  public static void Aware() { bool ok = false; try { ok = SetProcessDpiAwarenessContext(new IntPtr(-4)); } catch {} if (!ok) SetProcessDPIAware(); }
  public static int Pid(IntPtr h) { uint p; GetWindowThreadProcessId(h, out p); return (int)p; }
  public static string Title(IntPtr h) { var s = new StringBuilder(512); GetWindowText(h, s, 512); return s.ToString(); }
  public static string Class(IntPtr h) { var s = new StringBuilder(256); GetClassName(h, s, 256); return s.ToString(); }
  public static volatile bool Stopped;
  static System.Collections.Generic.Queue<OskyDown> q = new System.Collections.Generic.Queue<OskyDown>();
  public static OskyDown Next() { lock (q) return q.Count > 0 ? q.Dequeue() : null; }
  static System.Diagnostics.Stopwatch clock = System.Diagnostics.Stopwatch.StartNew();
  public static long Now() { return clock.ElapsedMilliseconds; }
  // .NET's own providers say which classic controls are password boxes; loading them dies on a
  // PowerShell frame, so on a thread of its own (as uia.ps1 does). Null: they are there.
  public static string Proxies() {
    string err = null;
    var t = new Thread(() => { try { System.Windows.Automation.ClientSettings.RegisterClientSideProviders(new System.Windows.Automation.ClientSideProviderDescription[0]); } catch (Exception e) { err = e.Message; } });
    t.Start(); t.Join(); return err;
  }
  // What is under the pointer, and what has the keyboard, read all the time: a press is then about
  // what was there before it. Read afterwards, a menu that opens under the pointer is taken for
  // the button that opened it (x.com, 12-20: every press became its first item, "Delete").
  static readonly string[] Press = { "Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton", "ListItem", "SplitButton", "ComboBox", "TreeItem", "Edit", "DataItem" };
  static readonly string[] Whole = { "Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton" };
  static OskySee[] under = new OskySee[6]; static int n; static OskySee keyed;
  public static OskySee Look(System.Windows.Automation.AutomationElement el) {
    OskySee hit = null; var up = System.Windows.Automation.TreeWalker.ControlViewWalker;
    for (int i = 0; el != null && i < 7; i++) {
      var c = el.Current; string k = c.ControlType.ProgrammaticName.Replace("ControlType.", ""); bool press = Array.IndexOf(Press, k) >= 0;
      if (hit == null || press) {
        hit = new OskySee { type = k, password = c.IsPassword, box = c.BoundingRectangle }; hit.name = hit.password ? "" : c.Name ?? ""; object p;
        if ((k == "CheckBox" || k == "Button") && el.TryGetCurrentPattern(System.Windows.Automation.TogglePattern.Pattern, out p)) hit.toggle = ((System.Windows.Automation.TogglePattern)p).Current.ToggleState.ToString();
      }
      if (press || k == "Window" || k == "Document") break;
      el = up.GetParent(el);
    }
    if (hit != null) hit.at = Now();
    return hit;
  }
  static void Keep(bool pointer) {
    PT was = new PT(); long due = 0; int times = 0;
    while (!Stopped) {
      try {
        PT p; GetCursorPos(out p);
        if (Now() >= due || (pointer && (p.x != was.x || p.y != was.y))) {
          times = p.x == was.x && p.y == was.y ? times + 1 : 1;
          was = p; due = Now() + (times < 3 ? 0 : 80);
          var s = Look(pointer ? System.Windows.Automation.AutomationElement.FromPoint(new System.Windows.Point(p.x, p.y)) : System.Windows.Automation.AutomationElement.FocusedElement);
          lock (under) { if (!pointer) keyed = s; else if (s != null) { s.x = p.x; s.y = p.y; s.times = times; under[n++ % under.Length] = s; } }
        }
      } catch { if (!pointer) lock (under) keyed = null; }
      Thread.Sleep(15);
    }
  }
  // The last reading that ended before the press and has the point in it; null: pressed too soon
  // after the pointer came, so it can only be read late.
  static OskySee Before(int kind, int x, int y, long t) {
    lock (under) {
      var key = keyed != null && keyed.at <= t && t - keyed.at < 1500 ? keyed : null;
      if (kind == 2) return key;
      // A menu over the button that opened it: asked what is at this point, a browser can go on
      // naming the button. The menu has the keyboard, and that is never wrong.
      if (key != null && Array.IndexOf(Whole, key.type) >= 0 && key.box.Contains(new System.Windows.Point(x, y))) return key;
      OskySee best = null;
      foreach (var s in under) if (s != null && s.at <= t && t - s.at < 1500 && (best == null || s.at > best.at)) best = s;
      // Read at this very place, or a button that reaches here. Not a page or a list row: those
      // reach here too, with something else on them.
      if (best == null) return null;
      // A browser's first answer for a new place is rough (the box around the button); its next is not.
      if (best.times > 1 && Math.Abs(best.x - x) < 5 && Math.Abs(best.y - y) < 5) return best;
      return Array.IndexOf(Whole, best.type) >= 0 && best.box.Contains(new System.Windows.Point(x, y)) ? best : null;
    }
  }
  public static void Run() {
    foreach (bool pointer in new[] { true, false }) { bool which = pointer; var keep = new Thread(() => Keep(which)); keep.IsBackground = true; keep.Start(); }
    bool swap = GetSystemMetrics(23) != 0;
    int[] keys = { swap ? 2 : 1, swap ? 1 : 2, 13 };
    var was = new bool[3];
    for (int i = 0; i < 3; i++) was[i] = (GetAsyncKeyState(keys[i]) & 0x8000) != 0;
    var watch = new Thread(() => {
      long last = -10000; PT at = new PT();
      while (!Stopped) {
        for (int i = 0; i < 3; i++) {
          short s = GetAsyncKeyState(keys[i]); bool down = (s & 0x8000) != 0;
          if ((down || (s & 1) != 0) && !was[i]) {
            var d = new OskyDown { kind = i, t = Now() };
            if (i < 2) {
              PT p; GetCursorPos(out p); d.x = p.x; d.y = p.y; d.root = GetAncestor(WindowFromPoint(p), 2);
              if (i == 0) {
                d.twice = d.t - last < GetDoubleClickTime() && Math.Abs(p.x - at.x) < 5 && Math.Abs(p.y - at.y) < 5;
                last = d.twice ? -10000 : d.t; at = p;
              }
            }
            d.see = Before(i, d.x, d.y, d.t);
            lock (q) q.Enqueue(d);
          }
          was[i] = down;
        }
        Thread.Sleep(8);
      } });
    watch.IsBackground = true; watch.Start();
    // Any line, or a closed pipe (Opensky gone), ends it.
    var stop = new Thread(() => { try { Console.In.ReadLine(); } catch {} Stopped = true; });
    stop.IsBackground = true; stop.Start();
  }
}
"@
[OskyRec]::Aware()
function Out($o) { $o.t = [OskyRec]::Now(); [Console]::Out.WriteLine(($o | ConvertTo-Json -Compress)); [Console]::Out.Flush() }
if ([OskyRec]::Proxies()) { Out @{ error = "Windows could not say which boxes are password boxes, so nothing is watched." }; exit }
$AE = [System.Windows.Automation.AutomationElement]
$Walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$VP = [System.Windows.Automation.ValuePattern]::Pattern; $TP = [System.Windows.Automation.TextPattern]::Pattern
$Mine = @(); foreach ($p in "$env:OPENSKY_PIDS".Split(",")) { if ($p) { $Mine += [int]$p } }
$Mine += $PID
$Browsers = @("brave", "chrome", "msedge", "firefox", "opera", "vivaldi", "arc")
$AddressNames = @("Address and search bar", "Search with Google or enter address", "Search or enter address")
# The taskbar, Start and the desktop's own surfaces: what they open shows up as a window.
$ShellWindows = @("Shell_TrayWnd", "Shell_SecondaryTrayWnd", "XamlExplorerHostIslandWindow", "TaskListThumbnailWnd", "MultitaskingViewFrame", "ForegroundStaging")
$ShellApps = @("searchhost", "startmenuexperiencehost", "shellexperiencehost", "textinputhost")
# What Enter presses; in a box it is the box that gets it.
$Keys = @("Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton", "ListItem", "SplitButton", "TreeItem", "DataItem")
function Kind($ct) { $ct.ProgrammaticName -replace '^ControlType\.', '' }
function Cut($s, $n) { $s = "$s"; $s.Substring(0, [Math]::Min($n, $s.Length)) }
$procs = @{}
function Proc($id) { if (-not $procs.ContainsKey($id)) { $procs[$id] = try { (Get-Process -Id $id).ProcessName.ToLower() } catch { "" } }; $procs[$id] }
function IsShell($h) { $ShellWindows -contains [OskyRec]::Class($h) -or $ShellApps -contains (Proc ([OskyRec]::Pid($h))) }
function Value($el) { try { $el.GetCurrentPattern($VP).Current.Value } catch { $null } }
$Win = [IntPtr]::Zero; $SeenWin = @{}
function Window($h) {
  if ($h -eq [IntPtr]::Zero -or $h -eq $script:Win) { return }
  $id = [OskyRec]::Pid($h)
  if ($Mine -contains $id -or (IsShell $h)) { return }
  $script:Win = $h; $p = Proc $id
  $o = @{ kind = "window"; process = $p; title = (Cut ([OskyRec]::Title($h)) 200) }
  if (-not $SeenWin.ContainsKey("$h")) {
    $SeenWin["$h"] = $true
    if ($Browsers -contains $p) {
      try {
        $root = $AE::FromHandle($h)
        foreach ($n in $AddressNames) {
          $e = $root.FindFirst([System.Windows.Automation.TreeScope]::Descendants, (New-Object System.Windows.Automation.PropertyCondition($AE::NameProperty, $n)))
          if ($e) { $o.url = Cut (Value $e) 2000; break }
        }
      } catch {}
    }
  }
  Out $o
}
# The field the cursor is in, and the last thing it held.
# Held: what each box held when the cursor left it. A list of suggestions takes the cursor, fills
# the box and gives it back: without this the box seems to have held that all along (12-20).
$Held = @{}; $Ed = $null; $Bar = $null; $BarDue = 0
function Address { if ($script:Bar) { $u = Value $script:Bar; $script:Bar = $null; if ($u) { Out @{ kind = "url"; url = (Cut $u 2000) } } } }
function Leave($gone) {
  $e = $script:Ed; if (-not $e) { return }
  if ($e.last -cne $e.before) {
    if ($e.address) { $script:Bar = $e.el; $script:BarDue = [OskyRec]::Now() + 1500 }
    elseif ($e.doc) { Out @{ kind = "document" } }
    else { Out @{ kind = "fill"; type = $e.type; name = $e.name; text = (Cut $e.last 2001); typable = $e.typable } }
    $e.before = $e.last
  }
  if ($gone) { if (-not $e.password) { $Held[$e.id] = $e.last }; $script:Ed = $null }
}
function Reread {
  $e = $script:Ed; if (-not $e -or $e.password) { return }
  if ($e.doc) { try { $v = "$($e.el.GetCurrentPattern($TP).DocumentRange.GetText(5000).GetHashCode())" } catch { return } } else { $v = Value $e.el }
  if ($null -ne $v) { $e.last = $v }
}
function Focus {
  try { $f = $AE::FocusedElement; $c = $f.Current; $id = $f.GetRuntimeId() -join "." } catch { return }
  if ($script:Ed -and $script:Ed.id -eq $id) { return }
  Leave $true
  if ($Mine -contains $c.ProcessId) { return }
  $type = Kind $c.ControlType
  if (@("Edit", "ComboBox", "Document") -notcontains $type) { return }
  $name = $c.Name
  if ($c.IsPassword) { Out @{ kind = "password" }; $script:Ed = @{ id = $id; password = $true; before = ""; last = "" }; return }
  if ($type -eq "Edit" -and -not $name) { try { $up = $Walker.GetParent($f).Current; if ((Kind $up.ControlType) -eq "ComboBox") { $name = $up.Name } } catch {} }
  $e = @{ id = $id; el = $f; type = $type; name = (Cut $name 120); typable = $true; password = $false; address = $AddressNames -contains $name; doc = $type -eq "Document" }
  if ($type -eq "ComboBox" -and -not $e.address) {
    $t = $null; $ro = $true; try { $ro = $f.GetCurrentPattern($VP).Current.IsReadOnly } catch {}
    $e.typable = -not $ro -and $f.TryGetCurrentPattern($TP, [ref]$t)
  }
  # A web page is itself a Document, with the cursor in it whenever it is in front: only one that
  # can be written in counts.
  if ($e.doc) { $ro = $true; try { $ro = $f.GetCurrentPattern($VP).Current.IsReadOnly } catch { $ro = $Browsers -contains (Proc $c.ProcessId) }; if ($ro) { return } }
  $script:Ed = $e; $e.last = ""; Reread; $e.before = if ($Held.ContainsKey($id)) { $Held[$id] } else { $e.last }
}
function Clicked($hit, $twice, $late, $popup) {
  if (-not $hit) { Out @{ kind = "missed" }; return }
  $o = @{ kind = "click"; type = $hit.type; name = (Cut $hit.name 120); twice = [bool]$twice }
  if ($hit.password) { $o.password = $true }
  if ($late) { $o.late = $true }
  if ($popup) { $o.popup = $true }
  # A reading from before the press: the press turned it over. One from after it already shows that.
  if ($hit.type -eq "RadioButton") { $o.on = $true }
  elseif ($hit.toggle) { $o.on = ($hit.toggle -eq "On") -eq [bool]$late }
  Out $o
}
function Down($d) {
  if ($d.kind -eq 2) {
    if ($Mine -contains [OskyRec]::Pid([OskyRec]::GetForegroundWindow())) { return }
    if ($script:Ed -and -not ($d.see -and $Keys -contains $d.see.type)) {
      if ($script:Ed.password -or $script:Ed.doc) { return }
      # What was typed up to now; a box the page has already emptied keeps its last reading.
      $was = $script:Ed.last; Reread; if (-not $script:Ed.last) { $script:Ed.last = $was }
      $a = $script:Ed.address; $n = $script:Ed.name; Leave $false
      if (-not $a) { Out @{ kind = "enter"; name = $n } }
    } else {
      # Enter on a button or a menu item presses it.
      $h = $d.see; $late = -not $h
      if ($late) { try { $h = [OskyRec]::Look($AE::FocusedElement) } catch {} }
      if ($h -and $Keys -contains $h.type) { Clicked $h $false $late }
    }
    return
  }
  if ($Mine -contains [OskyRec]::Pid($d.root)) { return }
  # A browser's own list of suggestions is a small nameless window of its own.
  $front = [OskyRec]::GetForegroundWindow()
  $popup = $d.root -ne $front -and [OskyRec]::Pid($d.root) -eq [OskyRec]::Pid($front) -and -not [OskyRec]::Title($d.root)
  $hit = $d.see; $late = -not $hit
  if ($late) { try { $hit = [OskyRec]::Look($AE::FromPoint((New-Object System.Windows.Point($d.x, $d.y)))) } catch {} }
  if (IsShell $d.root) { Leave $false; Address; Out @{ kind = "shell" }; return }
  $inBar = $script:Ed -and $script:Ed.address
  Reread; Leave $false
  if ($inBar -and $hit -and $hit.type -eq "ListItem") { return }   # a suggestion under the address bar
  if (-not $inBar) { Address }
  if (-not $popup) { Window $d.root }
  if ($d.kind -eq 1) { Out @{ kind = "right_click"; name = (Cut $hit.name 120) } } else { Clicked $hit $d.twice $late $popup }
}
function Take($d) { try { Down $d } catch { Out @{ kind = "missed" } } }
[OskyRec]::Run()
Out @{ ready = $true }
$n = 0
while (-not [OskyRec]::Stopped) {
  try {
    while ($d = [OskyRec]::Next()) { Take $d }
    if ($n % 4 -eq 0) { Reread }
    if ($n % 10 -eq 0) { Window ([OskyRec]::GetForegroundWindow()); Focus }
    if ($Bar -and [OskyRec]::Now() -ge $BarDue) { Address }
  } catch {}
  $n++; Start-Sleep -Milliseconds 10
}
try { while ($d = [OskyRec]::Next()) { Take $d }; Leave $true; Address } catch {}
Out @{ end = $true }
