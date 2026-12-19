// window\AgentIDE.Window.exe: the app's own window. It shows the server's page in WebView2, the Edge engine that ships
// with Windows, so the app no longer opens as an Edge window. C# 5 (the csc.exe that ships with Windows).
//   AgentIDE.Window.exe --url=URL --data=DIR   show URL; keep the WebView2 profile and window size in DIR
//   AgentIDE.Window.exe                        (a taskbar pin points here) start AgentIDE.exe, which opens a window
// Exit codes: 0 closed; 3 no WebView2 Runtime; 4 WebView2 failed to start; 5 crashed; 6 WebView2's browser process ended.
// The server opens an Edge window instead when this exits with an error soon after it starts.
using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

[assembly: AssemblyTitle("Agent 아이-데")]
[assembly: AssemblyProduct("Agent 아이-데")]

static class AppWindow
{
    /// <summary>--bg and --panel in src/ui/styles.css: no white flash before the page paints, and a title bar that matches.</summary>
    static readonly Color Background = Color.FromArgb(0x0f, 0x11, 0x17);
    static readonly Color Caption = Color.FromArgb(0x15, 0x19, 0x22);

    static Form form;
    static WebView2 view;
    static string url, dataDir;
    static Uri origin;
    static int exitCode;

    [STAThread]
    static int Main(string[] args)
    {
        url = Common.Opt(args, "--url=");
        if (url == null) return StartApp();
        if (!Uri.TryCreate(url, UriKind.Absolute, out origin)) return 4;
        dataDir = Common.Opt(args, "--data=") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "agent-ide");
        try { Directory.CreateDirectory(dataDir); } catch { }

        string runtime = null;
        try { runtime = CoreWebView2Environment.GetAvailableBrowserVersionString(); }
        catch (Exception e) { Log("WebView2 Runtime이 없어요: " + e.Message); }
        if (string.IsNullOrEmpty(runtime)) return 3;

        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += delegate (object s, System.Threading.ThreadExceptionEventArgs e) { Die(e.Exception); };
        AppDomain.CurrentDomain.UnhandledException += delegate (object s, UnhandledExceptionEventArgs e) { Die(e.ExceptionObject as Exception); };
        Application.EnableVisualStyles();

        form = new Form();
        form.Text = Common.AppName;
        form.BackColor = Background;
        try { form.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        form.StartPosition = FormStartPosition.Manual;
        PlaceWindow();
        view = new WebView2();
        view.DefaultBackgroundColor = Background;
        view.Dock = DockStyle.Fill;
        form.Controls.Add(view);
        form.HandleCreated += delegate { StyleTitleBar(form.Handle); };
        form.Load += delegate { Init(); };
        form.Activated += delegate { if (view.CoreWebView2 != null) view.Focus(); };
        form.FormClosing += delegate { SaveBounds(); };
        Application.Run(form);
        return exitCode;
    }

    /// <summary>A pinned taskbar button starts this exe with no page: start the app the usual way instead.</summary>
    static int StartApp()
    {
        string launcher = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "AgentIDE.exe"));
        if (!File.Exists(launcher)) return 1;
        ProcessStartInfo psi = new ProcessStartInfo(launcher);
        psi.UseShellExecute = false;
        psi.WorkingDirectory = Path.GetDirectoryName(launcher);
        try { Process.Start(psi); } catch { return 1; }
        return 0;
    }

    static async void Init()
    {
        try
        {
            CoreWebView2Environment env = await CoreWebView2Environment.CreateAsync(null, Path.Combine(dataDir, "webview2"), null);
            await view.EnsureCoreWebView2Async(env);
        }
        catch (Exception e)
        {
            Log("WebView2를 시작하지 못했어요: " + e);
            exitCode = 4;
            form.Close();
            return;
        }
        CoreWebView2 core = view.CoreWebView2;
        // The settings hold API keys: don't offer to remember what is typed into them.
        core.Settings.IsGeneralAutofillEnabled = false;
        core.Settings.IsPasswordAutosaveEnabled = false;
        core.DocumentTitleChanged += delegate
        {
            string t = core.DocumentTitle;
            form.Text = string.IsNullOrEmpty(t) ? Common.AppName : t;
        };
        // A window without an address bar has nowhere to ask, and the page only notifies about its own room.
        core.PermissionRequested += delegate (object s, CoreWebView2PermissionRequestedEventArgs e)
        {
            if (e.PermissionKind == CoreWebView2PermissionKind.Notifications && SameOrigin(e.Uri)) e.State = CoreWebView2PermissionState.Allow;
        };
        // Links in chat are agent output: they open in the default browser, never inside the app window.
        core.NewWindowRequested += delegate (object s, CoreWebView2NewWindowRequestedEventArgs e)
        {
            e.Handled = true;
            OpenOutside(e.Uri);
        };
        core.NavigationStarting += delegate (object s, CoreWebView2NavigationStartingEventArgs e)
        {
            if (SameOrigin(e.Uri)) return;
            e.Cancel = true;
            OpenOutside(e.Uri);
        };
        // A clicked notification asks for the window: a page can't bring its own window to the front.
        core.WebMessageReceived += delegate (object s, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!SameOrigin(e.Source)) return;
            string msg = null;
            try { msg = e.TryGetWebMessageAsString(); } catch { }
            if (msg == "focus") Raise();
        };
        core.ProcessFailed += delegate (object s, CoreWebView2ProcessFailedEventArgs e)
        {
            Log("WebView2 프로세스 문제: " + e.ProcessFailedKind);
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited)
            {
                exitCode = 6;
                form.Close();
            }
            else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited || e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
            {
                try { core.Reload(); } catch { }
            }
        };
        // Granted before the page loads, as the Edge window's profile had it: the page notifies only once permission is
        // granted, and asks for it only when the bell is pressed.
        try { await core.Profile.SetPermissionStateAsync(CoreWebView2PermissionKind.Notifications, origin.GetLeftPart(UriPartial.Authority), CoreWebView2PermissionState.Allow); }
        catch (Exception e) { Log("알림 권한을 미리 줄 수 없어요: " + e.Message); }
        core.Navigate(url);
    }

    static bool SameOrigin(string u)
    {
        Uri x;
        return Uri.TryCreate(u, UriKind.Absolute, out x) && x.Scheme == origin.Scheme && string.Equals(x.Host, origin.Host, StringComparison.OrdinalIgnoreCase) && x.Port == origin.Port;
    }

    static void OpenOutside(string u)
    {
        Uri x;
        if (!Uri.TryCreate(u, UriKind.Absolute, out x) || (x.Scheme != Uri.UriSchemeHttp && x.Scheme != Uri.UriSchemeHttps)) return;
        try
        {
            ProcessStartInfo psi = new ProcessStartInfo(x.AbsoluteUri);
            psi.UseShellExecute = true;
            Process.Start(psi);
        }
        catch (Exception e) { Log("링크를 열지 못했어요: " + e.Message); }
    }

    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr hwnd, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

    static void Raise()
    {
        if (form.WindowState == FormWindowState.Minimized) ShowWindow(form.Handle, 9 /* SW_RESTORE */);
        form.Activate();
        SetForegroundWindow(form.Handle);
    }

    /// <summary>Dark title bar in the header's colour. Windows versions without these attributes keep their own.</summary>
    static void StyleTitleBar(IntPtr hwnd)
    {
        try
        {
            int on = 1;
            DwmSetWindowAttribute(hwnd, 20 /* DWMWA_USE_IMMERSIVE_DARK_MODE */, ref on, 4);
            int colorref = Caption.R | (Caption.G << 8) | (Caption.B << 16);
            DwmSetWindowAttribute(hwnd, 35 /* DWMWA_CAPTION_COLOR */, ref colorref, 4);
        }
        catch { }
    }

    // ------------------------------------------------------------ size and place, kept between runs

    static string BoundsFile { get { return Path.Combine(dataDir, "window.txt"); } }

    static void PlaceWindow()
    {
        Rectangle work = Screen.FromPoint(Cursor.Position).WorkingArea;
        float scale = 1f;
        try { using (Graphics g = Graphics.FromHwnd(IntPtr.Zero)) scale = g.DpiX / 96f; } catch { }
        form.MinimumSize = new Size((int)(640 * scale), (int)(420 * scale));
        int w = Math.Min((int)(1440 * scale), work.Width * 92 / 100);
        int h = Math.Min((int)(920 * scale), work.Height * 92 / 100);
        Rectangle r = new Rectangle(work.Left + (work.Width - w) / 2, work.Top + (work.Height - h) / 2, w, h);
        bool max = false;
        try
        {
            string[] p = File.ReadAllText(BoundsFile).Trim().Split(',');
            if (p.Length == 5)
            {
                Rectangle saved = new Rectangle(Int(p[0]), Int(p[1]), Int(p[2]), Int(p[3]));
                if (saved.Width >= form.MinimumSize.Width && saved.Height >= form.MinimumSize.Height && Visible(saved)) { r = saved; max = p[4] == "1"; }
            }
        }
        catch { /* no saved size yet */ }
        form.Bounds = r;
        if (max) form.WindowState = FormWindowState.Maximized;
    }

    static int Int(string s) { return int.Parse(s, NumberStyles.Integer, CultureInfo.InvariantCulture); }

    /// <summary>Enough of the window is on some screen to grab it (a monitor may have been unplugged since).</summary>
    static bool Visible(Rectangle r)
    {
        foreach (Screen s in Screen.AllScreens)
        {
            Rectangle i = Rectangle.Intersect(s.WorkingArea, r);
            if (i.Width >= 200 && i.Height >= 100) return true;
        }
        return false;
    }

    static void SaveBounds()
    {
        try
        {
            Rectangle r = form.WindowState == FormWindowState.Normal ? form.Bounds : form.RestoreBounds;
            string max = form.WindowState == FormWindowState.Maximized ? "1" : "0";
            File.WriteAllText(BoundsFile, string.Join(",", new string[] { r.X.ToString(CultureInfo.InvariantCulture), r.Y.ToString(CultureInfo.InvariantCulture), r.Width.ToString(CultureInfo.InvariantCulture), r.Height.ToString(CultureInfo.InvariantCulture), max }));
        }
        catch { }
    }

    // ------------------------------------------------------------ errors

    static void Log(string line)
    {
        if (dataDir == null) return;
        try
        {
            string file = Path.Combine(dataDir, "window.log");
            if (File.Exists(file) && new FileInfo(file).Length > 256 * 1024) File.Delete(file);
            File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + " " + line + Environment.NewLine);
        }
        catch { }
    }

    static void Die(Exception e)
    {
        Log("창이 멈췄어요: " + e);
        Environment.Exit(5);
    }
}
