using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;

namespace Synapse;

/// <summary>
/// Open a path the server already resolved inside a project, from the shell process.
///
/// Explorer and the association's viewer are started by the hidden server, or by a
/// PowerShell helper that server spawns, Windows does not give them the foreground:
/// the picture lands behind Synapse. The shell owns the foreground when the operator
/// clicks Open, so launching here and handing over the foreground right is the
/// reliable route. The server still owns the project fence and path resolution.
/// </summary>
internal static class PathLauncher
{
    const uint ASFW_ANY = 0xFFFFFFFF;
    [DllImport("user32.dll")] static extern bool AllowSetForegroundWindow(uint dwProcessId);

    internal static void Open(string path, bool select)
    {
        try
        {
            if (string.IsNullOrWhiteSpace(path) || !Path.IsPathRooted(path)) return;
            var isDir = Directory.Exists(path);
            if (!isDir && !File.Exists(path)) return;

            // Explorer is the operator's own double-click path; launching the file
            // directly through PowerShell's association left Photos spinning (16 Dec).
            var explorer = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe");
            // The viewer is another process. Let it claim the foreground while the
            // click that asked for it is still this window's; SetForegroundWindow
            // from the background server or helper is refused by Windows.
            try { AllowSetForegroundWindow(ASFW_ANY); } catch { /* no foreground right to hand over */ }

            var psi = new ProcessStartInfo { FileName = explorer, UseShellExecute = false };
            // One argument on purpose: Explorer reads a separated `/select,` as
            // "open the folder" and selects nothing.
            psi.ArgumentList.Add(select && !isDir ? "/select," + path : path);
            using var child = Process.Start(psi);
        }
        catch
        {
            // A vanished file or a broken association is the operator's Explorer
            // problem; refusing to throw keeps the window that asked alive.
        }
    }
}
