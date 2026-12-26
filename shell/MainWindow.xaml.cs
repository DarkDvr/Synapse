using System;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.Json;
using System.Threading.Tasks;
using System.Windows;
using System.Windows.Interop;
using System.Windows.Media.Imaging;
using System.Windows.Shell;
using System.Windows.Threading;
using Microsoft.Web.WebView2.Core;

namespace Synapse;

/// <summary>
/// The window: the page, and the handle the page uses to ask the shell questions
/// the server cannot answer — the console tail above all, because it has to work
/// when the server is stopped.
///
/// Two documents live here. <c>offline.html</c> is what is shown while the server
/// starts, while it is stopped, and when it failed; the app itself is served by the
/// server. Every page opens with a `ready` message and is answered with the current
/// state and the tail so far, so neither has to guess when it is safe to ask.
/// </summary>
public partial class MainWindow : Window
{
    const string OfflineUrl = "https://synapse.shell/offline.html";

    readonly ServerHost _server;
    readonly ConsoleStore _console;
    readonly string _statePath;
    string _at = string.Empty;          // the URL we last asked for
    string _reason = string.Empty;      // why the server is in the state it is
    bool _needsReload;                  // the page was fetched from a server that has since stopped
    bool _repairQueued;                 // a frame repair is already waiting on the dispatcher
    WindowState _rememberedState = WindowState.Normal; // the state before a minimize

    internal MainWindow(string root, ServerHost server, ConsoleStore console)
    {
        InitializeComponent();
        _server = server;
        _console = console;
        _statePath = Path.Combine(root, "data", "window.json");
        // No version in the title any more: it was read once, at launch, and the
        // rail's STATUS label shows the one the server is really running.
        Title = "Synapse";
        RestoreWindowState();
        try
        {
            var mark = Path.Combine(root, "web", "icon-64.png");
            if (File.Exists(mark)) BarMark.Source = new BitmapImage(new Uri(mark));
        }
        catch
        {
            // A bar without its mark is still a bar.
        }
        Loaded += async (_, _) => await BootAsync(root);
        Closed += (_, _) => _server.Changed -= OnServerChanged;
        // Saved before the close is cancelled: hiding to the tray is a close.
        Closing += (_, _) => SaveWindowState();
    }

    // ── remembered geometry ─────────────────────────────────────────────

    /// <summary>
    /// Where the window was, in a file under data\ so the folder carries it.
    ///
    /// The check that matters is not "is it on screen" but "can it be grabbed":
    /// there is no frame, so the only thing to drag is the 36px title bar, and a
    /// saved position that leaves that strip off the desktop is a window nobody can
    /// move back.
    /// </summary>
    void RestoreWindowState()
    {
        try
        {
            if (!File.Exists(_statePath)) return;
            using var doc = JsonDocument.Parse(File.ReadAllText(_statePath));
            var root = doc.RootElement;
            double Read(string name, double fallback)
                => root.TryGetProperty(name, out var v) && v.TryGetDouble(out var n) ? n : fallback;

            var width = Read("width", Width);
            var height = Read("height", Height);
            if (width >= MinWidth && height >= MinHeight) { Width = width; Height = height; }

            var x = Read("x", double.NaN);
            var y = Read("y", double.NaN);
            if (!double.IsNaN(x) && !double.IsNaN(y) && Grabbable(x, y))
            {
                // Manual, or CenterScreen in the XAML would move it straight back.
                WindowStartupLocation = WindowStartupLocation.Manual;
                Left = x;
                Top = y;
            }

            if (root.TryGetProperty("maximized", out var m) && m.ValueKind == JsonValueKind.True)
                WindowState = WindowState.Maximized;
        }
        catch
        {
            // No file is the first run; a half-written one is not worth a dialog.
            // The defaults in the XAML are always a correct answer.
        }
    }

    static bool Grabbable(double x, double y)
    {
        // Virtual screen in DIPs, so this holds at any scaling and across monitors
        // with different ones.
        var left = SystemParameters.VirtualScreenLeft;
        var top = SystemParameters.VirtualScreenTop;
        var right = left + SystemParameters.VirtualScreenWidth;
        var bottom = top + SystemParameters.VirtualScreenHeight;
        return x + 120 > left && x < right && y >= top - 4 && y <= bottom - 36;
    }

    internal void SaveWindowState()
    {
        try
        {
            // Minimizing is a state of its own: WPF then reports Minimized, not the
            // Maximized state it came from, and its live geometry describes the
            // minimized button. Remember the last full state so a minimize never
            // rewrites a maximized window as normal. RestoreBounds still holds the
            // normal rectangle to come back to.
            var state = WindowState == WindowState.Minimized ? _rememberedState : WindowState;
            // RestoreBounds is the only place the normal size exists while maximised.
            var box = WindowState == WindowState.Normal ? new Rect(Left, Top, Width, Height) : RestoreBounds;
            if (box.Width < 1 || box.Height < 1) return;
            var json = JsonSerializer.Serialize(new
            {
                x = Math.Round(box.X),
                y = Math.Round(box.Y),
                width = Math.Round(box.Width),
                height = Math.Round(box.Height),
                maximized = state == WindowState.Maximized,
            });
            Directory.CreateDirectory(Path.GetDirectoryName(_statePath)!);
            File.WriteAllText(_statePath, json);
        }
        catch
        {
            // Geometry is a convenience; it is never a reason to fail a close.
        }
    }

    // ── maximising a frameless window ───────────────────────────────────

    const int WM_GETMINMAXINFO = 0x0024;
    const int WM_DISPLAYCHANGE = 0x007E;
    const int WM_POWERBROADCAST = 0x0218;
    const int WM_DPICHANGED = 0x02E0;
    const int WM_DWMCOMPOSITIONCHANGED = 0x031E;
    const int PBT_APMRESUMESUSPEND = 0x0007;
    const int PBT_APMRESUMEAUTOMATIC = 0x0012;
    const uint MONITOR_DEFAULTTONEAREST = 2;
    const uint SWP_NOSIZE = 0x0001;
    const uint SWP_NOMOVE = 0x0002;
    const uint SWP_NOZORDER = 0x0004;
    const uint SWP_NOACTIVATE = 0x0010;
    const uint SWP_FRAMECHANGED = 0x0020;
    const uint RDW_INVALIDATE = 0x0001;
    const uint RDW_FRAME = 0x0400;
    const uint RDW_ALLCHILDREN = 0x0080;
    const uint RDW_UPDATENOW = 0x0100;

    [StructLayout(LayoutKind.Sequential)]
    struct NativePoint { public int x, y; }

    [StructLayout(LayoutKind.Sequential)]
    struct NativeRect { public int left, top, right, bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct NativeWindowPlacement
    {
        public int length, flags, showCmd;
        public NativePoint minPosition, maxPosition;
        public NativeRect normalPosition;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct NativeMinMaxInfo
    {
        public NativePoint reserved, maxSize, maxPosition, minTrackSize, maxTrackSize;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct NativeMonitorInfo
    {
        public int size;
        public NativeRect monitor, work;
        public uint flags;
    }

    [DllImport("user32.dll")]
    static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);

    [DllImport("user32.dll")]
    static extern IntPtr MonitorFromRect(ref NativeRect rect, uint flags);

    [DllImport("user32.dll")]
    static extern bool GetWindowPlacement(IntPtr hwnd, ref NativeWindowPlacement placement);

    [DllImport("user32.dll")]
    static extern bool GetMonitorInfo(IntPtr monitor, ref NativeMonitorInfo info);

    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y, int cx, int cy, uint flags);

    [DllImport("user32.dll")]
    static extern bool RedrawWindow(IntPtr hwnd, IntPtr rect, IntPtr region, uint flags);

    protected override void OnSourceInitialized(EventArgs e)
    {
        base.OnSourceInitialized(e);
        HwndSource.FromHwnd(new WindowInteropHelper(this).Handle)?.AddHook(WindowProc);
    }

    /// <summary>
    /// A frameless window maximises to the whole screen *plus* its resize border —
    /// measured here as 2574x1454 at (-7,-7) on a 2560x1440 screen — which puts
    /// the taskbar under the window. This answers with the monitor's work area
    /// instead, in physical pixels, so it is right at any scaling.
    /// </summary>
    IntPtr WindowProc(IntPtr hwnd, int message, IntPtr wParam, IntPtr lParam, ref bool handled)
    {
        if (message == WM_GETMINMAXINFO)
        {
            // Ask where the window normally lives, not where this message caught it.
            // Restoring from minimized calls this while the window is still at
            // (-32000, -32000); MonitorFromWindow then chooses the nearest monitor
            // to that point and its work area becomes the maximized size. With a
            // second monitor above the primary, that gave 1920x1040 at (0, 0) on
            // a 2560x1400 work area. The normal rectangle still names the monitor
            // the window was on.
            var placement = new NativeWindowPlacement { length = Marshal.SizeOf<NativeWindowPlacement>() };
            var monitor = GetWindowPlacement(hwnd, ref placement)
                ? MonitorFromRect(ref placement.normalPosition, MONITOR_DEFAULTTONEAREST)
                : MonitorFromWindow(hwnd, MONITOR_DEFAULTTONEAREST);
            if (monitor == IntPtr.Zero) return IntPtr.Zero;
            var info = new NativeMonitorInfo { size = Marshal.SizeOf<NativeMonitorInfo>() };
            if (!GetMonitorInfo(monitor, ref info)) return IntPtr.Zero;

            var mmi = Marshal.PtrToStructure<NativeMinMaxInfo>(lParam);
            var work = info.work;
            mmi.maxPosition.x = work.left - info.monitor.left;
            mmi.maxPosition.y = work.top - info.monitor.top;
            mmi.maxSize.x = work.right - work.left;
            mmi.maxSize.y = work.bottom - work.top;
            mmi.maxTrackSize = mmi.maxSize;
            Marshal.StructureToPtr(mmi, lParam, true);
            handled = true;
            return IntPtr.Zero;
        }

        // The compositor or the display changed under a window that has no frame of its
        // own: see RepairFrame. WPF applies the new scaling itself, so this is only a
        // request for afterwards — never `handled`, or the DPI change would be swallowed.
        // An RDP login sends several of these at once, so one repair is queued, not five.
        if (FrameMayHaveGone(message, wParam) && !_repairQueued)
        {
            _repairQueued = true;
            Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(RepairFrame));
        }
        return IntPtr.Zero;
    }

    static bool FrameMayHaveGone(int message, IntPtr wParam)
    {
        if (message is WM_DPICHANGED or WM_DISPLAYCHANGE or WM_DWMCOMPOSITIONCHANGED) return true;
        if (message != WM_POWERBROADCAST) return false;
        var why = wParam.ToInt64();
        return why == PBT_APMRESUMEAUTOMATIC || why == PBT_APMRESUMESUSPEND;
    }

    /// <summary>
    /// Put the frame back after sleep, an RDP session or a display change.
    ///
    /// This window has no frame of its own: `WindowChrome` removes the caption by answering
    /// `WM_NCCALCSIZE`, and measures its hit test — the 6px resize border and the 36px
    /// caption — in DIPs when the chrome is applied. A sleep, an RDP login or a resolution
    /// change replaces the compositor and may change the scaling, and Windows then keeps
    /// the frame it computed for the old scale: the caption comes back, the border stops
    /// answering the mouse, or the window paints as an empty surface (operator, 14 Dec:
    /// "it loses its draggable edge, or it becomes transparent").
    ///
    /// So the frame is asked for again in the three places it is remembered: the window's
    /// own non-client area, `WindowChrome`'s cached measurements, and the layout the
    /// WebView's child window is positioned from.
    /// </summary>
    void RepairFrame()
    {
        _repairQueued = false;
        var hwnd = new WindowInteropHelper(this).Handle;
        if (hwnd == IntPtr.Zero) return;
        try
        {
            // Re-applying the chrome first makes WindowChromeWorker measure the caption and
            // the border again, at the scale the window has now — and it is that measurement
            // the frame's next WM_NCCALCSIZE is answered from.
            var chrome = WindowChrome.GetWindowChrome(this);
            if (chrome != null)
            {
                WindowChrome.SetWindowChrome(this, null);
                WindowChrome.SetWindowChrome(this, chrome);
            }
            // Then ask Windows for the frame again: SWP_FRAMECHANGED re-runs WM_NCCALCSIZE,
            // which is what puts the client area back over the whole window when a caption
            // has reappeared.
            SetWindowPos(hwnd, IntPtr.Zero, 0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOZORDER | SWP_NOACTIVATE | SWP_FRAMECHANGED);
            // The page is laid out in DIPs and the WebView is a child window at those
            // coordinates: measure again, or it keeps the size it had at the old scale.
            InvalidateMeasure();
            View.InvalidateMeasure();
            UpdateLayout();
            // And the surface itself, children included: this is what makes a window that
            // came back blank draw its page again.
            RedrawWindow(hwnd, IntPtr.Zero, IntPtr.Zero,
                RDW_INVALIDATE | RDW_FRAME | RDW_ALLCHILDREN | RDW_UPDATENOW);
        }
        catch
        {
            // A frame that cannot be repaired is cosmetic; the page and the server are not.
        }
    }

    async Task BootAsync(string root)
    {
        var web = Path.Combine(root, "web");
        if (!Directory.Exists(web))
        {
            Fatal($"The interface folder is missing:\n{web}");
            return;
        }

        try
        {
            // The browser's profile goes under data\ like every other piece of
            // runtime state. Left alone WebView2 creates `<exe>.WebView2` beside the
            // executable, which would put a folder of Edge internals at the root and
            // make "one file" untrue.
            var profile = Path.Combine(root, "data", "webview2");
            Directory.CreateDirectory(profile);
            try
            {
                var environment = await CreateEnvironmentAsync(profile);
                await EnsureEnvironmentAsync(environment);
            }
            catch (COMException busy) when (busy.HResult == ResourceInUse)
            {
                // The profile can stay locked for a few seconds after the previous
                // Synapse closes for an update. The retries above cover the normal
                // case; a fresh profile is the fallback that still launches the app
                // rather than showing a dead window. The old profile is left alone.
                var fresh = Path.Combine(root, "data", $"webview2-{Environment.ProcessId}");
                Directory.CreateDirectory(fresh);
                _console.Append($"[app] the WebView2 profile was in use; using {fresh}{Environment.NewLine}");
                var environment = await CreateEnvironmentAsync(fresh);
                await EnsureEnvironmentAsync(environment);
            }
        }
        catch (Exception err)
        {
            // WebView2 missing is the one failure worth naming: it is a runtime the
            // target machine must have, and a stack trace would hide that. A busy
            // profile is the other: the operator can retry after closing the old
            // window instead of looking for an installer.
            Fatal("Synapse could not start its WebView2 window.\n\n" +
                  "The runtime may be missing, or another Synapse window may still be using its browser " +
                  "profile. Close every Synapse window and try again; on a new PC, install the Evergreen " +
                  "WebView2 runtime from Microsoft.\n\n" + err.Message);
            return;
        }

        var core = View.CoreWebView2;
        core.Settings.AreDevToolsEnabled = true;
        core.Settings.IsStatusBarEnabled = false;
        // No prefill and no saved-password offers: the operator does not want the browser's
        // memory of what was typed in this app, anywhere (13 Nov). The page also sets
        // autocomplete=off on every field; this is the switch that makes it stick.
        core.Settings.IsGeneralAutofillEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        // And no right-click: the page disables the event, and the host's own menu goes
        // with it.
        core.Settings.AreDefaultContextMenusEnabled = false;
        // Ctrl + wheel and Ctrl + plus/minus are the chat's text size, handled by the
        // page (web/chat-zoom.js). The browser's own zoom is off so the two never
        // fight: one gesture, one setting, and the rail and cards keep their size.
        core.Settings.IsZoomControlEnabled = false;
        // The page is a page, not a file: modules, fetch and storage behave the
        // way the app expects, and nothing leaves the machine.
        core.SetVirtualHostNameToFolderMapping("synapse.shell", web, CoreWebView2HostResourceAccessKind.Allow);
        core.WebMessageReceived += OnWebMessage;
        core.NavigationCompleted += OnNavigationCompleted;

        // The WebView's own windows exist by now, and Chromium may create more on a
        // navigation, so this is also run again from OnNavigationCompleted and from
        // the page's `ready` message.

        _server.Changed += OnServerChanged;

        View.CoreWebView2.Navigate(OfflineUrl);
        _at = OfflineUrl;
        _server.Start();
    }

    /// <summary>
    /// The profile is briefly held by the previous run's WebView2 processes after
    /// an update. Both calls can return it, so both wait and retry a few times
    /// before the fresh-profile fallback in BootAsync.
    /// </summary>
    const int ResourceInUse = unchecked((int)0x800700AA);

    static async Task<CoreWebView2Environment> CreateEnvironmentAsync(string profile)
    {
        // Notification sounds are the page's job, and they fire when nobody has
        // clicked: a question card, the screen lease, the finished-work chime.
        // Chromium otherwise blocks the first play until a gesture, and the page's
        // playSound deliberately swallows that rejection — silence with no error
        // (reported 24 Nov). This is the app's own window, not a web page, so the
        // autoplay policy is ours to set.
        var options = new CoreWebView2EnvironmentOptions
        {
            AdditionalBrowserArguments = "--autoplay-policy=no-user-gesture-required",
        };
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                return await CoreWebView2Environment.CreateAsync(null, profile, options);
            }
            catch (COMException err) when (err.HResult == ResourceInUse && attempt < 5)
            {
                await Task.Delay(750);
            }
        }
    }

    async Task EnsureEnvironmentAsync(CoreWebView2Environment environment)
    {
        for (var attempt = 0; ; attempt++)
        {
            try
            {
                await View.EnsureCoreWebView2Async(environment);
                return;
            }
            catch (COMException err) when (err.HResult == ResourceInUse && attempt < 5)
            {
                await Task.Delay(750);
            }
        }
    }

    void Fatal(string message)
    {
        ShellPrompt.Tell(this, "Synapse", message);
        Application.Current.Shutdown();
    }

    // ── server state ────────────────────────────────────────────────────

    void OnServerChanged(ServerState state, string reason)
    {
        // Raised from the child's exit thread or its stdout pump.
        Dispatcher.Invoke(() =>
        {
            var onApp = string.Equals(_at, _server.Url, StringComparison.OrdinalIgnoreCase);

            if (state == ServerState.Running)
            {
                if (!onApp) Go(_server.Url, "the server is up");
                else if (_needsReload)
                {
                    // Back from a stop: everything on the page was fetched from a
                    // server that no longer exists.
                    _needsReload = false;
                    _console.Append($"[app] reloading {_server.Url}{Environment.NewLine}");
                    View.CoreWebView2?.Reload();
                }
            }
            else if (onApp && state is ServerState.Stopped or ServerState.Failed)
            {
                // The page stays. The Runtime row goes red and the console is one
                // click away; swapping to the boot panel would take the operator's
                // screen away at the moment they most want to read it.
                _needsReload = true;
            }
            PostState(reason);
        });
    }

    /// <summary>
    /// Navigate, remembering what we asked for.
    ///
    /// The comparison is against our own intent, not <c>View.Source</c>: the
    /// source lags a navigation and reports the previous document, which is how a
    /// "go back to the panel" fallback can turn into a loop.
    /// </summary>
    void Go(string url, string because)
    {
        if (string.Equals(_at, url, StringComparison.OrdinalIgnoreCase)) return;
        _at = url;
        _console.Append($"[app] opening {url} — {because}{Environment.NewLine}");
        View.CoreWebView2?.Navigate(url);
    }

    void OnNavigationCompleted(object? sender, CoreWebView2NavigationCompletedEventArgs e)
    {
        var url = View.Source?.ToString() ?? string.Empty;

        // A navigation abandoned because another one started is not a failure.
        // WebView2 reports it against the *previous* document — usually about:blank
        // — with ConnectionAborted, and treating that as an error bounced the
        // window straight back to the panel every time the server came up.
        if (e.WebErrorStatus == CoreWebView2WebErrorStatus.ConnectionAborted) return;
        if (url.StartsWith("about:", StringComparison.OrdinalIgnoreCase)) return;

        if (e.IsSuccess)
        {
            _console.Append($"[app] loaded {url}{Environment.NewLine}");
            return;
        }

        _console.Append($"[app] could not load {url} ({e.WebErrorStatus}){Environment.NewLine}");
        // A page that failed to load cannot ask for anything, and the panel is the
        // only document guaranteed to be on disk — but only when it is not the one
        // that just failed, or the fallback would loop.
        if (!string.Equals(_at, OfflineUrl, StringComparison.OrdinalIgnoreCase)) Go(OfflineUrl, "the last page did not load");
    }

    // ── the window's own controls ───────────────────────────────────────

    /// <summary>
    /// Close is the window's Close, so it takes the same route as the frame's used
    /// to: hidden to the tray, server still running. Stopping the server is a
    /// deliberate act in the tray menu or the console, never a stray click here.
    /// </summary>
    void OnClose(object sender, RoutedEventArgs e) => Close();

    void OnMinimize(object sender, RoutedEventArgs e) => WindowState = WindowState.Minimized;

    /// <summary>
    /// Bring the window back from the tray in the state it had before it was minimized.
    /// Windows can restore a minimized window as Normal, and showing it through the
    /// shell must not lose that it was maximized. Normal is restored just as explicitly
    /// for a window that was not maximized.
    /// </summary>
    internal void ShowRemembered()
    {
        var state = _rememberedState;
        Show();
        if (WindowState != state) WindowState = state;
        Activate();
    }

    /// <summary>
    /// Open a project file the server resolved, from this foreground window.
    /// Explorer and the association viewer take the foreground right from us.
    /// </summary>
    internal void OpenPath(string path, bool select) => PathLauncher.Open(path, select);

    /// <summary>
    /// Maximise and restore share the button; only the glyph changes. The caption
    /// itself is WindowChrome's, so double-clicking the bar does this natively.
    /// </summary>
    void OnMaximize(object sender, RoutedEventArgs e)
        => WindowState = WindowState == WindowState.Maximized ? WindowState.Normal : WindowState.Maximized;

    protected override void OnStateChanged(EventArgs e)
    {
        base.OnStateChanged(e);
        if (WindowState != WindowState.Minimized) _rememberedState = WindowState;
        // E922 is the maximise mark, E923 the restore mark.
        MaxButton.Content = WindowState == WindowState.Maximized ? "\uE923" : "\uE922";
        MaxButton.ToolTip = WindowState == WindowState.Maximized ? "Restore" : "Maximize";
        SaveWindowState();
    }

    // ── messages ────────────────────────────────────────────────────────

    void OnWebMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs e)
    {
        try
        {
            using var doc = JsonDocument.Parse(e.WebMessageAsJson);
            var root = doc.RootElement;
            var kind = root.TryGetProperty("kind", out var k) ? k.GetString() : null;

            if (string.Equals(kind, "ready", StringComparison.Ordinal))
            {
                // The page has just loaded and knows nothing. The reason has to
                // survive the navigation it caused, or a failure reported as the
                // server died is blank by the time the panel can show it. The tail
                // is not sent here: the console asks for it when it opens.
                PostState(_reason);
                return;
            }
            if (string.Equals(kind, "server", StringComparison.Ordinal))
            {
                // The console's three buttons, which are the tray menu's three
                // actions. The shell is the only thing that starts or stops the
                // server, so these are requests to it, not commands to the API.
                var act = root.TryGetProperty("action", out var a) ? a.GetString() : null;
                _ = RunServerActionAsync(act);
                return;
            }
            if (string.Equals(kind, "console", StringComparison.Ordinal))
            {
                var offset = root.TryGetProperty("offset", out var o) && o.TryGetInt64(out var n) ? n : 0;
                SendTail(offset);
            }
        }
        catch
        {
            // A message we do not understand is not a failure; the page is ours but
            // a stale one may still be loaded.
        }
    }

    async Task RunServerActionAsync(string? action)
    {
        switch (action)
        {
            case "start":
                _server.Start();
                break;
            case "restart":
                if (Application.Current is App restartHost) await restartHost.RestartServerAsync();
                else await _server.RestartAsync();
                break;
            case "stop":
                // The tray and the console ask the same question in the same place,
                // so they cannot drift into two different warnings.
                if (Application.Current is App stopHost) await stopHost.StopServerAsync();
                break;
        }
    }

    void PostState(string reason)
    {
        _reason = reason ?? string.Empty;
        // The bar carries it too: this strip does not depend on the page below it,
        // which is exactly the state it is describing.
        var down = _server.State is ServerState.Stopped or ServerState.Failed;
        BarAlert.Visibility = down ? Visibility.Visible : Visibility.Collapsed;
        BarAlertText.Text = _server.State == ServerState.Failed ? "Server failed" : "Server stopped";
        Post(new
        {
            kind = "server",
            state = _server.State.ToString().ToLowerInvariant(),
            reason = _reason,
            url = _server.Url,
        });
    }

    void SendTail(long offset)
    {
        var (text, end, dropped) = _console.Tail(offset);
        Post(new { kind = "console", text, offset = end, dropped });
    }

    void Post(object payload)
    {
        try { View.CoreWebView2?.PostWebMessageAsJson(JsonSerializer.Serialize(payload)); }
        catch { /* the document is navigating away */ }
    }

    // ── the taskbar blink ──────────────────────────────────────────────
    // When the work ends and the window is not in front, its taskbar button flashes.
    // FLASHW_TIMERNOFG stops the flashing by itself the moment the operator comes
    // back, so a blink never outlives the attention it asks for (12 Nov).
    [StructLayout(LayoutKind.Sequential)]
    struct FLASHWINFO
    {
        public uint cbSize;
        public IntPtr hwnd;
        public uint dwFlags;
        public uint uCount;
        public uint dwTimeout;
    }

    [DllImport("user32.dll")]
    static extern bool FlashWindowEx(ref FLASHWINFO info);

    const uint FLASHW_ALL = 0x00000003;
    const uint FLASHW_TIMERNOFG = 0x0000000C;

    /// <summary>The work ended while the operator was looking at something else.</summary>
    internal void FlashTaskbar()
    {
        // Nothing to ask for when the window is already in front, and nothing to
        // blink when it is hidden in the tray (12 Nov).
        if (!IsVisible || IsActive) return;
        try
        {
            var info = new FLASHWINFO
            {
                cbSize = (uint)Marshal.SizeOf<FLASHWINFO>(),
                hwnd = new WindowInteropHelper(this).Handle,
                dwFlags = FLASHW_ALL | FLASHW_TIMERNOFG,
                uCount = 0,
                dwTimeout = 0,
            };
            FlashWindowEx(ref info);
        }
        catch { /* cosmetic: a missing flash never blocks a finish */ }
    }
}
