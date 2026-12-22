using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Synapse;

public enum ServerState
{
    Stopped,
    Starting,
    Running,
    Stopping,
    Failed,
}

/// <summary>
/// The server process: started, watched and stopped, and never matched by name.
///
/// The shell holds a handle to its child; that handle is the only thing allowed to
/// stop it. The engine is the child's own child, so the fallback kill takes the
/// whole tree — the handle-safe version of `taskkill /T`, and the reason nothing
/// here needs a process name or a pid file.
///
/// Exit codes are the contract with the server (see <c>src/index.js</c>):
///
///   2          "restart me"      -> start a new one
///   3          "close the app"   -> an update helper is waiting to replace files
///   0          stopped on purpose -> stay stopped
///   anything   it died           -> report, and do NOT respawn in a loop
/// </summary>
public sealed class ServerHost : IDisposable
{
    public const int ExitRestart = 2;
    public const int ExitQuit = 3;

    readonly string _root;
    readonly ConsoleStore _console;
    readonly object _gate = new();
    Process? _child;
    bool _stopping;

    public ServerHost(string root, ConsoleStore console)
    {
        _root = root;
        _console = console;
        Url = ConfiguredUrl(root);
    }

    /// <summary>(state, plain-English reason). May be raised off the UI thread.</summary>
    public event Action<ServerState, string>? Changed;

    /// <summary>The server asked the whole app to close for an update. UI thread
    ///  should shut down; the helper outside is waiting for this process.</summary>
    public event Action? QuitRequested;

    /// <summary>The page asked the window to blink: the work ended while the
    /// operator was looking elsewhere. The marker line is the channel the shell
    /// already reads.</summary>
    public event Action<string>? Attention;

    /// <summary>The server resolved a project file and asks the shell to open it
    /// (or reveal it in Explorer). The shell is foreground when the operator
    /// clicks, so launching from here gives the viewer the foreground right the
    /// hidden server and a background helper cannot.</summary>
    public event Action<string, bool>? OpenPath;

    public ServerState State { get; private set; } = ServerState.Stopped;

    /// <summary>Why the server refused the last stop, in its own words. Empty when
    ///  the stop was allowed or nothing has been asked.</summary>
    public string LastStopRefusal { get; private set; } = string.Empty;

    /// <summary>Where the UI will be served once the server is up.</summary>
    public string Url { get; private set; }

    /// <summary>Which node was used, for the tray tooltip and the console.</summary>
    public string Runtime { get; private set; } = string.Empty;

    public bool IsBusy => State is ServerState.Starting or ServerState.Stopping;

    // ── what a previous run left behind ─────────────────────────────────

    /// <summary>
    /// Stop the server and the engine a crashed run left running.
    ///
    /// Measured: killing the app from Task Manager left the server, the engine and four
    /// MCP children holding both ports, so the next launch showed a boot panel the operator
    /// reads as a broken app. Both pids are written by Synapse itself; a pid is only acted
    /// on when the process still carrying it is *provably ours*, which is the executable
    /// living inside this folder. A recycled pid belongs to somebody else and is left alone.
    /// </summary>
    void StopLeftovers(int waitMs = 5000)
    {
        // The server first: its tree holds the engine, and the engine holds the MCP
        // children, so one kill takes the lot.
        KillIfOurs(Path.Combine(_root, "data", "synapse.pid"), "server", waitMs);
        KillIfOurs(Path.Combine(_root, "data", "engine.pid"), "engine", waitMs);
    }

    void KillIfOurs(string pidFile, string what, int waitMs = 5000)
    {
        int pid;
        try
        {
            if (!File.Exists(pidFile)) return;
            if (!int.TryParse(File.ReadAllText(pidFile).Trim(), out pid) || pid <= 0) return;
        }
        catch { return; }

        Process proc;
        try { proc = Process.GetProcessById(pid); }
        catch { return; }              // already gone, which is the common case and not news

        try
        {
            using (proc)
            {
                if (proc.HasExited) return;

                string path;
                try { path = proc.MainModule?.FileName ?? string.Empty; }
                catch { return; }      // not ours to inspect: another user, another session
                if (!IsOurs(path)) return;

                _console.Append($"[app] stopping a {what} left by a previous run (pid {pid}){Environment.NewLine}");
                proc.Kill(entireProcessTree: true);
                if (waitMs > 0) proc.WaitForExit(waitMs);
            }
        }
        catch (Exception err)
        {
            _console.Append($"[app] could not stop the {what} left by a previous run ({err.Message}){Environment.NewLine}");
        }
    }

    /// <summary>
    /// Provably ours: inside this folder, and never the operator's OpenCode desktop app,
    /// whose install path contains `@opencode` and once cost several rounds of blame.
    /// </summary>
    bool IsOurs(string path)
    {
        if (string.IsNullOrWhiteSpace(path)) return false;
        string full;
        try { full = Path.GetFullPath(path); }
        catch { return false; }
        if (!full.StartsWith(_root, StringComparison.OrdinalIgnoreCase)) return false;
        return !full.Contains("@opencodedesktop", StringComparison.OrdinalIgnoreCase)
            && !full.Contains("ai.opencode.desktop", StringComparison.OrdinalIgnoreCase);
    }

    /// <summary>
    /// Remove the build files a previous launch moved aside.
    ///
    /// Windows will not replace a running exe, so a build renames it to
    /// `Synapse.exe.old-*` and puts the new one in its place. The old window keeps
    /// the old image until it exits; after that the file is only litter. The same is
    /// true of `bin\browser-host.old-*`. This runs at startup, before the new window
    /// loads, and quietly leaves anything still held by a dying process for the next
    /// launch.
    /// </summary>
    void CleanOldBuilds()
    {
        try
        {
            foreach (var file in Directory.GetFiles(_root, "Synapse.exe.old-*"))
            {
                try { File.Delete(file); } catch { /* still held; the next launch tries again */ }
            }
        }
        catch { /* an unreadable root is not a reason to fail the start */ }

        var bin = Path.Combine(_root, "bin");
        try
        {
            foreach (var dir in Directory.GetDirectories(bin, "browser-host.old-*"))
            {
                try { Directory.Delete(dir, true); } catch { /* a host still holds it */ }
            }
        }
        catch { /* no bin folder, or nothing to clean */ }
    }

    /// <summary>
    /// Take over a server a previous shell left running, instead of killing it.
    ///
    /// A force-killed window leaves the server and its engine alive. The old start
    /// path called them leftovers and killed them, which is how a shell restart took
    /// a live turn with it. A server that is still answering is not a leftover: it is
    /// the work, and the new window can serve its page and watch it.
    ///
    /// The pid is trusted only when its executable is provably inside this folder,
    /// and only when `/api/status` answers. A stale pid or a half-started server
    /// falls through to the normal cleanup.
    /// </summary>
    bool TryAdopt()
    {
        var pidFile = Path.Combine(_root, "data", "synapse.pid");
        int pid;
        try
        {
            if (!File.Exists(pidFile)) return false;
            if (!int.TryParse(File.ReadAllText(pidFile).Trim(), out pid) || pid <= 0) return false;
        }
        catch { return false; }

        Process? proc = null;
        try
        {
            proc = Process.GetProcessById(pid);
            if (proc.HasExited) { proc.Dispose(); return false; }
            string path;
            try { path = proc.MainModule?.FileName ?? string.Empty; }
            catch { proc.Dispose(); return false; }
            if (!IsOurs(path)) { proc.Dispose(); return false; }
            if (!Answers(Url)) { proc.Dispose(); return false; }

            proc.EnableRaisingEvents = true;
            proc.Exited += (_, _) => OnExited(proc);
            lock (_gate) _child = proc;
            _console.Append($"[app] adopted the server left running (pid {pid}); its work continues{Environment.NewLine}");
            Set(ServerState.Running);
            return true;
        }
        catch
        {
            try { proc?.Dispose(); } catch { /* already gone */ }
            return false;
        }
    }

    /// <summary>Does the server at this address answer its own status route?</summary>
    static bool Answers(string url)
    {
        try
        {
            var check = Task.Run(async () =>
            {
                using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(2) };
                using var response = await http.GetAsync($"{url}/api/status");
                return response.IsSuccessStatusCode;
            });
            return check.Wait(2500) && check.Result;
        }
        catch { return false; }
    }

    public void Start()
    {
        lock (_gate)
        {
            if (_child is { HasExited: false }) return;
        }
        _stopping = false;
        CleanOldBuilds();

        // A window that was force-closed leaves the server alive. Adopt it before
        // the cleanup below, or the next launch kills the turn the operator is
        // waiting on.
        if (TryAdopt()) return;

        // Before anything is spawned: a crash leaves the last server, the engine and the
        // engine's MCP children alive, still holding 8700 and 8720. The next start then
        // fails with EADDRINUSE, which reads as "Synapse is broken".
        StopLeftovers();

        var entry = Path.Combine(_root, "src", "index.js");
        if (!File.Exists(entry))
        {
            Set(ServerState.Failed, $"The server is missing: {entry}");
            return;
        }

        // The runtime that travels with the app first, always: that is what makes a
        // copied folder work on a machine with nothing installed. A machine node is
        // a fallback for a dev checkout, and the console says which one ran so the
        // difference is never a mystery.
        var node = Path.Combine(_root, "bin", "node", "node.exe");
        var viaPath = false;
        if (!File.Exists(node))
        {
            node = "node";
            viaPath = true;
        }
        Runtime = viaPath ? "node (this machine's PATH)" : node;

        var psi = new ProcessStartInfo
        {
            FileName = node,
            Arguments = "src\\index.js",
            WorkingDirectory = _root,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            // Redirected *and closed below*: the server asks a question on stdin
            // when it cannot find npm, and an inherited console would let it block
            // forever on a window nobody can see.
            RedirectStandardInput = true,
            StandardOutputEncoding = new UTF8Encoding(false),
            StandardErrorEncoding = new UTF8Encoding(false),
        };
        psi.Environment["SYNAPSE_SUPERVISED"] = "1";
        // Only a shell that knows the open-path marker opts in. A new server under
        // an older shell must keep the fallback helper rather than print a line
        // that shell would only show in the console.
        psi.Environment["SYNAPSE_SHELL_OPEN"] = "1";

        var child = new Process { StartInfo = psi, EnableRaisingEvents = true };
        child.OutputDataReceived += (_, e) => { if (e.Data != null) OnLine(e.Data); };
        child.ErrorDataReceived += (_, e) => { if (e.Data != null) OnLine(e.Data); };
        child.Exited += (_, _) => OnExited(child);

        try
        {
            child.Start();
        }
        catch (Exception err)
        {
            child.Dispose();
            Set(ServerState.Failed, $"Could not start {node}: {err.Message}");
            return;
        }

        child.StandardInput.Close();
        child.BeginOutputReadLine();
        child.BeginErrorReadLine();

        lock (_gate) _child = child;
        _console.Append($"[app] starting the server with {Runtime}{Environment.NewLine}");
        Set(ServerState.Starting);
    }

    /// <summary>
    /// Ask the server to stop, then make sure it did.
    ///
    /// Graceful first, because a kill would leave the engine — the server's own
    /// child — orphaned. Eight seconds is long for a graceful stop and short enough
    /// that a hung child does not look like a hung app.
    /// </summary>
    public async Task<bool> StopAsync()
    {
        Process? child;
        lock (_gate) child = _child;
        if (child == null || SafeHasExited(child))
        {
            Set(ServerState.Stopped);
            return true;
        }

        _stopping = true;
        Set(ServerState.Stopping);
        try
        {
            using var http = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
            using var body = new StringContent(string.Empty, Encoding.UTF8, "application/json");
            using var response = await http.PostAsync($"{Url}/api/shutdown", body);
            var text = await response.Content.ReadAsStringAsync();
            if (Refused(response, text))
            {
                // The server is guarding live work. This is not a failed request to
                // retry with a kill: put the state back and report what it said.
                LastStopRefusal = ErrorText(text, "Synapse is working; nothing was stopped.");
                _stopping = false;
                Set(ServerState.Running);
                return false;
            }
        }
        catch
        {
            // The fallback below is the point of trying this first.
        }

        using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8)))
        {
            try
            {
                await child.WaitForExitAsync(timeout.Token);
                return true;
            }
            catch (OperationCanceledException)
            {
                // Fall through to the tree kill.
            }
        }

        try { child.Kill(entireProcessTree: true); } catch { /* already gone */ }
        _console.Append($"[app] the server did not stop in time; its process tree was ended{Environment.NewLine}");
        try { await child.WaitForExitAsync(new CancellationTokenSource(TimeSpan.FromSeconds(3)).Token); } catch { }
        Set(ServerState.Stopped);
        return true;
    }

    public async Task<bool> RestartAsync()
    {
        if (!await StopAsync()) return false;
        Start();
        return true;
    }

    /// <summary>
    /// Stop the ComfyUI wrapper Synapse itself launched, identified by the marker its
    /// launch wrote. A renderer the operator started by hand has no marker and is left
    /// alone. The hidden wrapper waits on its launcher, so killing its tree also ends
    /// the cmd and python/ComfyUI processes below it.
    /// </summary>
    void StopSpawnedComfy()
    {
        var marker = Path.Combine(_root, "data", "comfy", "spawned.json");
        if (!File.Exists(marker)) return;
        int pid = 0;
        long at = 0;
        try
        {
            using var doc = JsonDocument.Parse(File.ReadAllText(marker));
            if (doc.RootElement.ValueKind == JsonValueKind.Object)
            {
                if (doc.RootElement.TryGetProperty("pid", out var p) && p.TryGetInt32(out var n)) pid = n;
                if (doc.RootElement.TryGetProperty("at", out var a) && a.TryGetInt64(out var ticks)) at = ticks;
            }
        }
        catch { /* an unreadable marker identifies nothing to stop */ }

        try
        {
            if (pid > 0)
            {
                Process? proc = null;
                try { proc = Process.GetProcessById(pid); } catch { /* already gone */ }
                if (proc != null)
                {
                    using (proc)
                    {
                        if (!SafeHasExited(proc))
                        {
                            string path = string.Empty;
                            try { path = proc.MainModule?.FileName ?? string.Empty; } catch { /* not ours to inspect */ }
                            var wrapper = string.Equals(Path.GetFileName(path), "wscript.exe", StringComparison.OrdinalIgnoreCase);
                            var fresh = at > 0;
                            if (fresh)
                            {
                                try
                                {
                                    var started = proc.StartTime.ToUniversalTime();
                                    var recorded = DateTimeOffset.FromUnixTimeMilliseconds(at).UtcDateTime;
                                    fresh = Math.Abs((started - recorded).TotalSeconds) < 60;
                                }
                                catch { fresh = false; }
                            }
                            if (wrapper && fresh)
                            {
                                _console.Append($"[app] stopping the ComfyUI Synapse started (pid {pid}){Environment.NewLine}");
                                proc.Kill(entireProcessTree: true);
                                proc.WaitForExit(2500);
                            }
                        }
                    }
                }
            }
        }
        catch { /* Exit never shows an error for cleanup */ }
        try { File.Delete(marker); } catch { /* stale marker is harmless */ }
    }

    /// <summary>
     /// Emergency exit: do not ask the server, wait for a turn boundary or give a
     /// wedged child time to co-operate. Kill the server's whole process tree (the
     /// engine and every project/tool process below it), then clean up any engine
     /// pid it left and any ComfyUI wrapper Synapse launched, and return immediately
     /// for the app to quit.
     /// </summary>
    public void ForceStop()
    {
        Process? child;
        lock (_gate)
        {
            child = _child;
            _child = null;
            _stopping = true;
        }
        if (child != null)
        {
            try
            {
                if (!SafeHasExited(child)) child.Kill(entireProcessTree: true);
            }
            catch { /* already gone; the pid fallback below still runs */ }
            try { child.Dispose(); } catch { /* exiting */ }
        }
        // A detached/orphaned engine from an earlier UI is still ours when its pid
        // names a binary inside this install folder. No process-name matching.
        StopLeftovers(0);
        StopSpawnedComfy();
    }

    /// <summary>Did the server answer "not while work is live"?</summary>
    static bool Refused(HttpResponseMessage response, string text)
    {
        if (response.StatusCode == HttpStatusCode.Conflict) return true;
        try
        {
            using var doc = JsonDocument.Parse(text);
            return doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("ok", out var ok)
                && ok.ValueKind == JsonValueKind.False;
        }
        catch { return false; }
    }

    /// <summary>The server's sentence from its refusal, not a raw JSON blob.</summary>
    static string ErrorText(string text, string fallback)
    {
        try
        {
            using var doc = JsonDocument.Parse(text);
            if (doc.RootElement.ValueKind == JsonValueKind.Object
                && doc.RootElement.TryGetProperty("error", out var error)
                && error.ValueKind == JsonValueKind.String)
            {
                return error.GetString() ?? fallback;
            }
        }
        catch { /* a refusal that is not JSON is still worth showing */ }
        return string.IsNullOrWhiteSpace(text) ? fallback : text.Trim();
    }

    void OnLine(string line)
    {
        // The server resolved a path inside a project and asks the foreground shell
        // to launch it. JSON keeps a path (which may contain anything) on one line;
        // this is control, not console output.
        const string opener = "[[open-path]]";
        if (line.StartsWith(opener, StringComparison.Ordinal))
        {
            try
            {
                using var doc = JsonDocument.Parse(line[opener.Length..]);
                var root = doc.RootElement;
                var path = root.TryGetProperty("path", out var p) && p.ValueKind == JsonValueKind.String
                    ? p.GetString() : null;
                var select = root.TryGetProperty("select", out var s) && s.ValueKind == JsonValueKind.True;
                if (!string.IsNullOrWhiteSpace(path)) OpenPath?.Invoke(path!, select);
            }
            catch { /* a malformed request is not console output */ }
            return;
        }

        // "[[attention]] <what>" is the page asking for the taskbar. It is not console
        // output, so it is not shown in the console store (12 Nov).
        const string marker = "[[attention]]";
        if (line.StartsWith(marker, StringComparison.Ordinal))
        {
            Attention?.Invoke(line[marker.Length..].Trim());
            return;
        }

        // The server asks for a console purge when a project is made private: the
        // shell owns console.log, so the server cannot edit it. The request is not
        // console output and never reaches the ring.
        const string purge = "[[purge-console]]";
        if (line.StartsWith(purge, StringComparison.Ordinal))
        {
            try
            {
                var needles = JsonSerializer.Deserialize<string[]>(line[purge.Length..]);
                if (needles is { Length: > 0 }) _console.Purge(needles);
            }
            catch { /* a malformed request is not console output */ }
            return;
        }

        _console.Append(line + Environment.NewLine);

        // The one line that says the UI is being served. Everything else about the
        // boot is the tail: showing it is the boot panel's job, not a rule here.
        if (line.Contains("UI ready at ", StringComparison.Ordinal))
        {
            var at = line.IndexOf("http://", StringComparison.Ordinal);
            if (at >= 0) Url = line[at..].Trim().TrimEnd('.');
            if (State is ServerState.Starting or ServerState.Stopping) Set(ServerState.Running);
        }
    }

    void OnExited(Process child)
    {
        int code;
        try { code = child.ExitCode; }
        catch { code = -1; }

        lock (_gate)
        {
            if (ReferenceEquals(_child, child)) _child = null;
        }

        if (_stopping)
        {
            _stopping = false;
            Set(ServerState.Stopped);
            return;
        }

        if (code == ExitRestart)
        {
            _console.Append($"[app] restarting, as the server asked{Environment.NewLine}");
            // The page was served by the process that just left: report Stopped
            // first, as RestartAsync does, so MainWindow reloads it when the
            // replacement is up. Without this the window keeps the JavaScript it
            // loaded and a UI fix is not live until Ctrl+R.
            Set(ServerState.Stopped);
            Start();
            return;
        }

        if (code == ExitQuit)
        {
            _console.Append($"[app] closing for an update, as the server asked{Environment.NewLine}");
            Set(ServerState.Stopped);
            try { QuitRequested?.Invoke(); } catch { /* the app is already closing */ }
            return;
        }

        if (code == 0)
        {
            Set(ServerState.Stopped);
            return;
        }

        // A death, not a request. No respawn loop: a port that is taken would be
        // retried forever and the operator would watch a window that never settles.
        var problem = _console.LastProblem();
        Set(ServerState.Failed, string.IsNullOrWhiteSpace(problem)
            ? $"The server stopped without saying why (exit code {code}). The console below is everything it wrote."
            : problem);
    }

    static bool SafeHasExited(Process p)
    {
        try { return p.HasExited; } catch { return true; }
    }

    void Set(ServerState state, string reason = "")
    {
        State = state;
        try { Changed?.Invoke(state, reason); } catch { /* a listener's problem */ }
    }

    /// <summary>
    /// The address the server will bind, read from the config before it starts.
    ///
    /// The fallback must match `DEFAULTS.server` in `src/config.js` — that is the
    /// one number that is written down twice, because the app has to know where to
    /// look before the thing that owns the number is running. The moment the server
    /// prints "UI ready at", its own answer replaces this one.
    /// </summary>
    static string ConfiguredUrl(string root)
    {
        const string fallback = "http://127.0.0.1:8700";
        try
        {
            var file = Path.Combine(root, "config", "synapse.config.json");
            if (!File.Exists(file)) return fallback;
            using var doc = JsonDocument.Parse(File.ReadAllText(file));
            if (!doc.RootElement.TryGetProperty("server", out var server)) return fallback;
            var host = server.TryGetProperty("host", out var h) ? h.GetString() : null;
            var port = server.TryGetProperty("port", out var p) && p.TryGetInt32(out var n) ? n : 0;
            return port > 0 ? $"http://{host ?? "127.0.0.1"}:{port}" : fallback;
        }
        catch
        {
            // An unreadable config is the server's problem to report, not the
            // shell's reason to refuse to start.
            return fallback;
        }
    }

    public void Dispose()
    {
        Process? child;
        lock (_gate)
        {
            child = _child;
            _child = null;
        }
        if (child == null) return;
        try
        {
            if (!SafeHasExited(child)) child.Kill(entireProcessTree: true);
        }
        catch { /* exiting */ }
        try { child.Dispose(); } catch { /* exiting */ }
    }
}
