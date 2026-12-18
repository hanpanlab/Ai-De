// AgentIDE.exe: starts the bundled Node server without a console window (the server opens the Edge app window),
// and removes the app with /uninstall.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Windows.Forms;
using Microsoft.Win32;

static class Launcher
{
    [STAThread]
    static int Main(string[] args)
    {
        string dir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        if (args.Length > 0 && string.Equals(args[0], "/uninstall", StringComparison.OrdinalIgnoreCase)) return Uninstall(dir, args);

        string node = Path.Combine(dir, "runtime", "node.exe");
        string server = Path.Combine(dir, "app", "dist", "server.js");
        if (!File.Exists(node) || !File.Exists(server))
        {
            MessageBox.Show("AgentIDE 파일이 없어. 다시 설치해 줘.\n" + dir, Common.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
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
        try { Process.Start(psi); }
        catch (Exception e)
        {
            MessageBox.Show("AgentIDE를 시작하지 못했어: " + e.Message, Common.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        return 0;
    }

    static int Uninstall(string dir, string[] args)
    {
        bool silent = Common.Has(args, "/S");
        string ini = Path.Combine(dir, "install.ini");
        // Only remove a folder the installer made: never wipe wherever a copied AgentIDE.exe happens to sit.
        if (!File.Exists(ini) || !File.Exists(Path.Combine(dir, "app", "RELEASE.json")))
        {
            if (!silent) MessageBox.Show("설치 폴더가 아니라서 제거할 수 없어:\n" + dir, Common.AppName, MessageBoxButtons.OK, MessageBoxIcon.Error);
            return 1;
        }
        if (!silent && MessageBox.Show("AgentIDE를 제거할까?\n" + dir + "\n\n설정과 대화 기록(%APPDATA%\\agent-ide)은 남겨 둬.", "AgentIDE 제거", MessageBoxButtons.YesNo, MessageBoxIcon.Question) != DialogResult.Yes)
            return 1;

        Dictionary<string, string> info = Common.ReadIni(ini);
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
        string cmd = "/d /c ping -n 3 127.0.0.1 >nul & rmdir /s /q " + q + "app\" & rmdir /s /q " + q + "runtime\" & del /f /q " + q + "AgentIDE.exe\" " + q + "install.ini\" & rmdir \"" + dir + "\"";
        ProcessStartInfo psi = new ProcessStartInfo("cmd.exe", cmd);
        psi.CreateNoWindow = true;
        psi.UseShellExecute = false;
        psi.WorkingDirectory = Path.GetTempPath();
        Process.Start(psi);
        if (!silent) MessageBox.Show("AgentIDE를 제거했어.", Common.AppName, MessageBoxButtons.OK, MessageBoxIcon.Information);
        return 0;
    }
}
