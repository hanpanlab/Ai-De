// Ai-De.exe: starts the bundled Node server without a console window (the server opens the app window) and shows a small
// window meanwhile (Loading.cs), and removes the app with /uninstall.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Windows.Forms;
using Microsoft.Win32;

static class Launcher
{
    [STAThread]
    static int Main(string[] args)
    {
        Application.EnableVisualStyles();
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        if (args.Length > 0 && string.Equals(args[0], "/uninstall", StringComparison.OrdinalIgnoreCase)) return Uninstall(dir, args);

        string node = Path.Combine(dir, "runtime", "node.exe");
        string server = Path.Combine(dir, "app", "dist", "server.js");
        if (!File.Exists(node) || !File.Exists(server))
        {
            Ui.Ask(Common.AppName + " 파일이 없어요. 다시 설치해 주세요.\n" + dir, Common.AppName, Ui.Kind.Error, false);
            return 1;
        }
        List<string> all = new List<string>();
        all.Add(server);
        all.AddRange(args);
        ProcessStartInfo psi = new ProcessStartInfo(node, Common.JoinArgs(all));
        psi.UseShellExecute = false;
        psi.CreateNoWindow = true;
        // Not app\: anything that inherits it would stop the installer from swapping that folder on update.
        psi.WorkingDirectory = dir;
        // The user just started this, so it may bring a window forward; the hidden server it starts may not. Pass that on,
        // so the app window comes up in front instead of behind what is open.
        Ui.LetNextWindowForward();
        // An update that restarts the server under windows that stay open: nothing is opened, so nothing is waited for.
        bool opens = !Common.Has(args, "--no-open");
        // A double-click on the taskbar starts this twice: the first one's window is on its way already.
        bool first = true;
        Mutex one = opens ? new Mutex(true, LoadingName(dir), out first) : null;
        if (!first) return 0;
        // Open already: its window mostly comes forward before anyone wonders, and "starting" wouldn't be true.
        Loading loading = new Loading(!opens ? int.MaxValue : Common.AnyNodeIn(dir) ? 2000 : 0);
        loading.Released = delegate { if (one != null) one.Dispose(); one = null; };
        if (opens) psi.EnvironmentVariables[Loading.PipeVariable] = loading.PipeName;
        Process p;
        try { p = Process.Start(psi); }
        catch (Exception e) { return loading.Fail(e.Message); }
        int code = loading.Wait(p, opens);
        loading.Released();
        return code;
    }

    /// <summary>One for each install and data folder.</summary>
    static string LoadingName(string dir)
    {
        string of = (dir + "|" + Environment.GetEnvironmentVariable("AI_DE_DATA_DIR")).ToLowerInvariant();
        using (SHA256 sha = SHA256.Create())
            return @"Local\ai-de-loading-" + BitConverter.ToString(sha.ComputeHash(Encoding.UTF8.GetBytes(of)), 0, 12).Replace("-", "").ToLowerInvariant();
    }

    static int Uninstall(string dir, string[] args)
    {
        bool silent = Common.Has(args, "/S");
        string ini = Path.Combine(dir, "install.ini");
        // Only remove a folder the installer made: never wipe wherever a copied Ai-De.exe happens to sit.
        if (!File.Exists(ini) || !File.Exists(Path.Combine(dir, "app", "RELEASE.json")))
        {
            if (!silent) Ui.Ask("설치 폴더가 아니라서 제거할 수 없어요:\n" + dir, Common.AppName, Ui.Kind.Error, false);
            return 1;
        }
        if (!silent && !Ui.Ask(Common.AppName + "를 제거할까요?\n" + dir + "\n\n설정과 대화 기록(%APPDATA%\\Ai-De)은 남겨 둬요.", Common.AppName + " 제거", Ui.Kind.Question, true))
            return 1;

        Dictionary<string, string> info = Common.ReadIni(ini);
        Common.CloseWindowsIn(dir);
        Common.StopNodeIn(dir);
        string links;
        if (info.TryGetValue("shortcuts", out links))
            foreach (string l in links.Split('|'))
                try { if (l.Length > 0 && File.Exists(l)) File.Delete(l); } catch { }
        string reg;
        if (info.TryGetValue("regname", out reg) && reg.Length > 0)
            try { Registry.CurrentUser.DeleteSubKeyTree(@"Software\Microsoft\Windows\CurrentVersion\Uninstall\" + reg, false); } catch { }

        // This exe is running from the folder, so a short-lived cmd removes the known parts after it exits.
        string q = "\"" + dir + "\\";
        string cmd = "/d /c ping -n 3 127.0.0.1 >nul & rmdir /s /q " + q + "app\" & rmdir /s /q " + q + "runtime\" & rmdir /s /q " + q + "window\" & rmdir /s /q " + q + "tools\" & del /f /q " + q + "Ai-De.exe\" " + q + "install.ini\" & rmdir \"" + dir + "\"";
        ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", cmd);
        psi.CreateNoWindow = true;
        psi.UseShellExecute = false;
        psi.WorkingDirectory = Path.GetTempPath();
        // The message first: while it is open this exe still runs from the folder, so a delete started before it would
        // leave Ai-De.exe and the folder behind (and the uninstall entry is already gone).
        if (!silent) Ui.Ask(Common.AppName + "를 제거했어요.", Common.AppName, Ui.Kind.Info, false);
        Process.Start(psi);
        return 0;
    }
}
