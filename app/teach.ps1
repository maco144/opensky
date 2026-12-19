# Opensky demonstration recorder ("watch me"). Runs only between "watch me" and "done", as its
# own process, and writes one JSON event per line. It never reads the keyboard's text: it sees
# mouse buttons going down, the Enter key, and what a named field holds when you leave it.
# Never a password field's value. It presses nothing and changes nothing.
$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase
Add-Type -ReferencedAssemblies UIAutomationClient, UIAutomationTypes, UIAutomationProvider @"
using System; using System.Runtime.InteropServices; using System.Text; using System.Threading;
public class OskyDown { public int kind, x, y; public bool twice; public long t; public IntPtr root; }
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
  public static void Run() {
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
$Press = @("Button", "MenuItem", "Hyperlink", "TabItem", "CheckBox", "RadioButton", "ListItem", "SplitButton", "ComboBox", "TreeItem", "Edit", "DataItem")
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
$Ed = $null; $Bar = $null; $BarDue = 0
function Address { if ($script:Bar) { $u = Value $script:Bar; $script:Bar = $null; if ($u) { Out @{ kind = "url"; url = (Cut $u 2000) } } } }
function Leave($gone) {
  $e = $script:Ed; if (-not $e) { return }
  if ($e.last -cne $e.before) {
    if ($e.address) { $script:Bar = $e.el; $script:BarDue = [OskyRec]::Now() + 1500 }
    elseif ($e.doc) { Out @{ kind = "document" } }
    else { Out @{ kind = "fill"; type = $e.type; name = $e.name; text = (Cut $e.last 2001); typable = $e.typable } }
    $e.before = $e.last
  }
  if ($gone) { $script:Ed = $null }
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
  $script:Ed = $e; $e.last = ""; Reread; $e.before = $e.last
}
function Describe($el) {
  $type = ""; $hit = $null
  for ($i = 0; $el -and $i -lt 7; $i++) {
    $c = $el.Current; $k = Kind $c.ControlType
    if (-not $hit) { $hit = @{ el = $el; type = $k; name = $c.Name } }
    if ($Press -contains $k) { $hit = @{ el = $el; type = $k; name = $c.Name }; break }
    if (@("Window", "Document") -contains $k) { break }
    $el = $Walker.GetParent($el)
  }
  $hit
}
function Clicked($hit, $twice) {
  if (-not $hit) { return }
  $o = @{ kind = "click"; type = $hit.type; name = (Cut $hit.name 120); twice = [bool]$twice }
  try { $o.password = [bool]$hit.el.Current.IsPassword } catch {}
  if ($o.password) { $o.name = "" }
  $p = $null
  if (@("CheckBox", "Button", "RadioButton") -contains $hit.type) {
    if ($hit.type -eq "RadioButton") { $o.on = $true }
    elseif ($hit.el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$p)) { $o.on = "$($p.Current.ToggleState)" -ne "On" }
  }
  Out $o
}
function Down($d) {
  if ($d.kind -eq 2) {
    if ($Mine -contains [OskyRec]::Pid([OskyRec]::GetForegroundWindow())) { return }
    if ($script:Ed) {
      if ($script:Ed.password -or $script:Ed.doc) { return }
      # What was typed up to now; a box the page has already emptied keeps its last reading.
      $was = $script:Ed.last; Reread; if (-not $script:Ed.last) { $script:Ed.last = $was }
      $a = $script:Ed.address; $n = $script:Ed.name; Leave $false
      if (-not $a) { Out @{ kind = "enter"; name = $n } }
    } else { try { $h = Describe $AE::FocusedElement; if ($Press -contains $h.type) { Clicked $h $false } } catch {} }
    return
  }
  if ($Mine -contains [OskyRec]::Pid($d.root)) { return }
  # First of all, before the click changes the page: what is under it.
  $hit = $null
  try { $hit = Describe ($AE::FromPoint((New-Object System.Windows.Point($d.x, $d.y)))) } catch {}
  if (IsShell $d.root) { Leave $false; Address; Out @{ kind = "shell" }; return }
  $inBar = $script:Ed -and $script:Ed.address
  Reread; Leave $false
  if ($inBar -and $hit -and $hit.type -eq "ListItem") { return }   # a suggestion under the address bar
  if (-not $inBar) { Address }
  Window $d.root
  if ($d.kind -eq 1) { Out @{ kind = "right_click"; name = (Cut $hit.name 120) } } else { Clicked $hit $d.twice }
}
[OskyRec]::Run()
Out @{ ready = $true }
$n = 0
while (-not [OskyRec]::Stopped) {
  try {
    while ($d = [OskyRec]::Next()) { Down $d }
    if ($n % 4 -eq 0) { Reread }
    if ($n % 10 -eq 0) { Window ([OskyRec]::GetForegroundWindow()); Focus }
    if ($Bar -and [OskyRec]::Now() -ge $BarDue) { Address }
  } catch {}
  $n++; Start-Sleep -Milliseconds 10
}
try { while ($d = [OskyRec]::Next()) { Down $d }; Leave $true; Address } catch {}
Out @{ end = $true }
