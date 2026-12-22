// window\Ai-De.Window.exe: the app's own window. It shows the server's page in WebView2, the Edge engine that ships
// with Windows, so the app no longer opens as an Edge window. C# 5 (the csc.exe that ships with Windows).
//   Ai-De.Window.exe --url=URL --data=DIR   show URL; keep the WebView2 profile and window size in DIR
//     --loading=PIPE                        and connect to PIPE once the window shows: Ai-De.exe's small one goes then (Loading.cs)
//   Ai-De.Window.exe                        (a taskbar pin points here) start Ai-De.exe, which opens a window
// Closing the last window hides it behind an icon by the clock (the page decides: src/ui/App.tsx, askClose), so the server
// and its work go on. The next start then shows that window again instead of a new one.
// Exit codes: 0 closed; 3 no WebView2 Runtime; 4 WebView2 failed to start; 5 crashed; 6 WebView2's browser process ended.
// The server opens an Edge window instead when this exits with an error soon after it starts.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using Timer = System.Windows.Forms.Timer;

[assembly: AssemblyTitle("Ai-De")]
[assembly: AssemblyProduct("Ai-De")]

/// <summary>The close button and Alt+F4 (SC_CLOSE) ask the page first. A plain WM_CLOSE, which setup sends, closes at once.</summary>
class AppForm : Form
{
    const int WM_SYSCOMMAND = 0x0112, SC_CLOSE = 0xF060, WM_ENDSESSION = 0x0016;

    /// <summary>Until the page has something to show, there is nothing to look at but an empty dark window.</summary>
    public bool Held = true;

    protected override void SetVisibleCore(bool value)
    {
        if (Held && value) value = false;
        base.SetVisibleCore(value);
    }

    protected override void WndProc(ref Message m)
    {
        if (m.Msg == WM_SYSCOMMAND && ((int)m.WParam.ToInt64() & 0xFFF0) == SC_CLOSE && AppWindow.AskPage("close?")) return;
        // Not when only this program is to close (ENDSESSION_CLOSEAPP), for someone's setup: the server goes on then.
        if (m.Msg == WM_ENDSESSION && m.WParam != IntPtr.Zero && (m.LParam.ToInt64() & 1) == 0) AppWindow.SessionEnds();
        base.WndProc(ref m);
    }
}

static class AppWindow
{
    /// <summary>--bg and --panel in src/ui/styles.css: no white flash before the page paints, and a title bar that matches.</summary>
    static readonly Color Background = Color.FromArgb(0x0f, 0x11, 0x17);
    static readonly Color Caption = Color.FromArgb(0x15, 0x19, 0x22);

    static AppForm form;
    static WebView2 view;
    static string url, dataDir, loading;
    static Uri origin;
    static int exitCode;

    [STAThread]
    static int Main(string[] args)
    {
        url = Common.Opt(args, "--url=");
        if (url == null) return StartApp();
        if (!Uri.TryCreate(url, UriKind.Absolute, out origin)) return 4;
        loading = Common.Opt(args, "--loading=");
        dataDir = Common.Opt(args, "--data=") ?? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData), "Ai-De");
        try { Directory.CreateDirectory(dataDir); } catch { }
        // This page is open already, in a window that hides: that one comes back.
        EventWaitHandle hidden;
        if (EventWaitHandle.TryOpenExisting(ShowName(), out hidden))
        {
            Ui.LetNextWindowForward();
            hidden.Set();
            hidden.Dispose();
            SayShown();
            return 0;
        }

        string runtime = null;
        try { runtime = CoreWebView2Environment.GetAvailableBrowserVersionString(); }
        catch (Exception e) { Log("WebView2 Runtime이 없어요: " + e.Message); }
        if (string.IsNullOrEmpty(runtime)) return 3;

        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.CatchException);
        Application.ThreadException += delegate (object s, System.Threading.ThreadExceptionEventArgs e) { Die(e.Exception); };
        AppDomain.CurrentDomain.UnhandledException += delegate (object s, UnhandledExceptionEventArgs e) { Die(e.ExceptionObject as Exception); };
        Application.EnableVisualStyles();

        form = new AppForm();
        form.Text = Common.AppName;
        form.BackColor = Background;
        try { form.Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        form.StartPosition = FormStartPosition.Manual;
        PlaceWindow();
        view = new WebView2();
        view.DefaultBackgroundColor = Background;
        view.Dock = DockStyle.Fill;
        form.Controls.Add(view);
        form.HandleCreated += delegate
        {
            Ui.StyleTitleBar(form.Handle, Caption);
            Common.MarkWindow(form.Handle);
        };
        // A new window comes up in front of what is open, not behind it (the hidden server starts it).
        form.Shown += delegate
        {
            Ui.BringToFront(form);
            SayShown();
        };
        form.Activated += delegate { if (view.CoreWebView2 != null) view.Focus(); };
        form.FormClosing += delegate { SaveBounds(); };
        form.FormClosed += delegate { DropTray(); };
        // The page loads in the window before it shows, at the size it will have.
        IntPtr handle = form.Handle;
        form.PerformLayout();
        ShowWithin(20000);
        form.BeginInvoke((MethodInvoker)Init);
        Application.Run(form);
        return exitCode;
    }

    // ------------------------------------------------------------ the first look

    static Timer showBy;

    /// <summary>The window shows by then at the latest, whatever became of the page.</summary>
    static void ShowWithin(int ms)
    {
        if (!form.Held) return;
        if (showBy == null)
        {
            showBy = new Timer();
            showBy.Tick += delegate { ShowNow(); };
        }
        showBy.Stop();
        showBy.Interval = ms;
        showBy.Start();
    }

    static void ShowNow()
    {
        if (showBy != null) showBy.Dispose();
        showBy = null;
        if (!form.Held || form.IsDisposed) return;
        form.Held = false;
        // Or Windows Forms picks the page as if with the Tab key, which puts a ring around its first button.
        form.ActiveControl = view;
        form.Show();
    }

    static void SayShown()
    {
        if (loading == null) return;
        try { using (NamedPipeClientStream c = new NamedPipeClientStream(".", loading, PipeDirection.Out)) c.Connect(100); }
        catch { /* put away by the user, or gone */ }
        loading = null;
    }

    static bool ending;

    /// <summary>
    /// Windows shuts down or the user logs off, for sure now. It ends the server without a word (a program without a
    /// window isn't told), so this takes away the mark that would make the next start call that a crash.
    /// </summary>
    public static void SessionEnds()
    {
        ending = true;
        try { File.Delete(Path.Combine(dataDir, Common.RunningMark)); } catch { }
    }

    static Timer closeWait;

    /// <summary>
    /// The page knows what isn't saved and what is running. It answers "wait" at once, then "close", or "asking" while its
    /// question is up; one that doesn't answer (stuck, or an error page) doesn't keep the window open. False: there is no
    /// page to ask.
    /// "close?" is the window's close button, which the page may also answer with "hide"; "quit?" is 종료 by the clock.
    /// </summary>
    public static bool AskPage(string question)
    {
        if (closeWait != null) return true;
        if (view == null || view.CoreWebView2 == null) return false;
        try { view.CoreWebView2.PostWebMessageAsString(question); }
        catch { return false; }
        closeWait = new Timer();
        closeWait.Interval = 2000;
        closeWait.Tick += delegate { StopCloseWait(); form.Close(); };
        closeWait.Start();
        return true;
    }

    static void StopCloseWait()
    {
        if (closeWait == null) return;
        closeWait.Dispose();
        closeWait = null;
    }

    // ------------------------------------------------------------ hidden, with an icon by the clock

    static NotifyIcon tray;
    static ContextMenuStrip trayMenu;
    static EventWaitHandle showSignal;
    static RegisteredWaitHandle showWait;

    /// <summary>What a second start signals while this window is hidden: one name for each page and data folder.</summary>
    static string ShowName()
    {
        using (SHA256 sha = SHA256.Create())
        {
            byte[] h = sha.ComputeHash(Encoding.UTF8.GetBytes(Path.GetFullPath(dataDir).ToLowerInvariant() + "|" + url));
            return @"Local\ai-de-show-" + BitConverter.ToString(h, 0, 12).Replace("-", "").ToLowerInvariant();
        }
    }

    /// <summary>
    /// The page stays loaded and connected, so the server goes on and its notifications still come. `tell`: the first
    /// time, say where the app went. Without the icon there would be no way back, so then the window closes.
    /// </summary>
    static void Hide(bool tell)
    {
        if (tray != null) return;
        SaveBounds();
        try
        {
            // One menu for good: the icon comes and goes with the window, and would leave a menu behind each time.
            if (trayMenu == null)
            {
                trayMenu = Ui.NewMenu();
                trayMenu.Items.Add(Common.AppName + " 열기", null, delegate { ShowAgain(); });
                trayMenu.Items.Add("종료", null, delegate { if (!AskPage("quit?")) form.Close(); });
            }
            tray = new NotifyIcon();
            tray.Icon = form.Icon;
            tray.Text = TrayText();
            tray.ContextMenuStrip = trayMenu;
            tray.MouseClick += delegate (object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) ShowAgain(); };
            tray.BalloonTipClicked += delegate { ShowAgain(); };
            tray.Visible = true;
            showSignal = new EventWaitHandle(false, EventResetMode.AutoReset, ShowName());
            showWait = ThreadPool.RegisterWaitForSingleObject(showSignal, delegate
            {
                try { form.BeginInvoke((MethodInvoker)ShowAgain); } catch { /* closing */ }
            }, null, Timeout.Infinite, false);
        }
        catch (Exception e)
        {
            Log("창을 숨기지 못해서 닫아요: " + e.Message);
            form.Close();
            return;
        }
        // First the page: hiding the form alone doesn't tell it, and it would go on drawing (the mascot, the seconds).
        view.Visible = false;
        form.Hide();
        Memory(CoreWebView2MemoryUsageTargetLevel.Low);
        if (tell) tray.ShowBalloonTip(10000, Common.AppName + "는 계속 돌고 있어요", "작업 표시줄 오른쪽 끝(^ 안에 있을 수 있어요)의 아이콘을 누르면 다시 열려요. 끝내려면 오른쪽 클릭해서 「종료」를 눌러 주세요.", ToolTipIcon.None);
    }

    static void ShowAgain()
    {
        if (tray == null) return;
        DropTray();
        Memory(CoreWebView2MemoryUsageTargetLevel.Normal);
        form.Show();
        view.Visible = true;
        Ui.BringToFront(form);
        view.Focus();
    }

    static void DropTray()
    {
        if (showWait != null) showWait.Unregister(null);
        if (showSignal != null) showSignal.Dispose();
        if (tray != null)
        {
            tray.Visible = false;
            tray.Dispose();
        }
        showWait = null;
        showSignal = null;
        tray = null;
    }

    /// <summary>The window's title, which counts what the user hasn't seen: "(2) Ai-De". An icon takes 63 characters.</summary>
    static string TrayText()
    {
        return form.Text.Length > 63 ? form.Text.Substring(0, 63) : form.Text;
    }

    static void Memory(CoreWebView2MemoryUsageTargetLevel level)
    {
        try { view.CoreWebView2.MemoryUsageTargetLevel = level; } catch { /* an older runtime */ }
    }

    /// <summary>A pinned taskbar button starts this exe with no page: start the app the usual way instead.</summary>
    static int StartApp()
    {
        string launcher = Path.GetFullPath(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "..", "Ai-De.exe"));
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
        // WebView2's own pop-ups (menus, the download list, dialogs) in dark, like the page.
        try { core.Profile.PreferredColorScheme = CoreWebView2PreferredColorScheme.Dark; } catch { }
        core.DocumentTitleChanged += delegate
        {
            string t = core.DocumentTitle;
            form.Text = string.IsNullOrEmpty(t) ? Common.AppName : t;
            if (tray != null) tray.Text = TrayText();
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
            if (msg == "ready") ShowNow();
            else if (msg == "focus")
            {
                if (tray != null) ShowAgain();
                else Ui.BringToFront(form);
            }
            // Its question can only be answered in a window that shows.
            else if (msg == "asking") { StopCloseWait(); ShowAgain(); }
            // It is there, and asks the server what is running: that takes longer while the PC is busy.
            else if (msg == "wait") { if (closeWait != null) closeWait.Interval = 10000; }
            else if (msg == "hide" || msg == "hide first") { StopCloseWait(); Hide(msg != "hide"); }
            else if (msg == "close") { StopCloseWait(); form.Close(); }
            // The server is gone for good: an icon that stays would say that the app still runs.
            else if (msg == "lost") { if (tray != null) form.Close(); }
            // The page is about to have the server open another program's window (Explorer, an editor, the updater):
            // this window has the foreground now, so it lets that one come up in front.
            else if (msg == "outside") Ui.LetNextWindowForward();
        };
        // The page says "ready" itself once it has something to show. One that can't still has to be seen: WebView2's
        // error page, or a page that broke.
        core.NavigationCompleted += delegate (object s, CoreWebView2NavigationCompletedEventArgs e)
        {
            if (e.IsSuccess) ShowWithin(5000);
            else ShowNow();
        };
        core.ProcessFailed += delegate (object s, CoreWebView2ProcessFailedEventArgs e)
        {
            string what = "WebView2 프로세스 문제: " + e.ProcessFailedKind + ", " + e.Reason + ", 코드 " + e.ExitCode;
            Log(what);
            // A page that dies again and again would be loaded for ever: the window gives up, as it does without a browser.
            bool pageDied = e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited;
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited || (pageDied && DiedTooOften()))
            {
                Crashed(what);
                exitCode = 6;
                form.Close();
            }
            else if (pageDied)
            {
                try { core.Reload(); } catch { }
            }
            else if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessUnresponsive) ReloadIfStuck(core);
        };
        // Granted before the page loads, as the Edge window's profile had it: the page notifies only once permission is
        // granted, and asks for it only when the bell is pressed.
        try { await core.Profile.SetPermissionStateAsync(CoreWebView2PermissionKind.Notifications, origin.GetLeftPart(UriPartial.Authority), CoreWebView2PermissionState.Allow); }
        catch (Exception e) { Log("알림 권한을 미리 줄 수 없어요: " + e.Message); }
        core.Navigate(url);
    }

    static readonly List<DateTime> pageDeaths = new List<DateTime>();

    /// <summary>The third time within a minute.</summary>
    static bool DiedTooOften()
    {
        DateTime now = DateTime.UtcNow;
        pageDeaths.RemoveAll(delegate (DateTime t) { return (now - t).TotalSeconds > 60; });
        pageDeaths.Add(now);
        return pageDeaths.Count >= 3;
    }

    static bool stuckWait;

    // A page that is busy for some seconds comes back by itself, and a reload would lose what was typed in the editor: only
    // one that still runs nothing after this long is loaded again.
    static async void ReloadIfStuck(CoreWebView2 core)
    {
        if (stuckWait) return;
        stuckWait = true;
        try
        {
            Task answer = core.ExecuteScriptAsync("1");
            if (await Task.WhenAny(answer, Task.Delay(45000)) != answer)
            {
                Log("창이 응답하지 않아서 새로고침해요");
                core.Reload();
            }
        }
        catch (Exception e) { Log("응답하지 않는 창을 새로고침하지 못했어요: " + e.Message); }
        stuckWait = false;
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
        // Closed before it showed: it never had a size of its own.
        if (form.Held) return;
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
            string file = Path.Combine(Directory.CreateDirectory(Path.Combine(dataDir, "logs")).FullName, "window.log");
            if (File.Exists(file) && new FileInfo(file).Length > 256 * 1024) File.Delete(file);
            File.AppendAllText(file, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss", CultureInfo.InvariantCulture) + " " + line + Environment.NewLine);
        }
        catch { }
    }

    /// <summary>For the next start, which tells the user that the window broke (src/server/lastrun.ts).</summary>
    static void Crashed(string why)
    {
        if (ending) return;
        try { File.WriteAllText(Path.Combine(dataDir, "logs", "window-crash.txt"), why); } catch { }
    }

    static void Die(Exception e)
    {
        Log("창이 멈췄어요: " + e);
        Crashed(e == null ? "알 수 없는 오류" : e.GetType().Name + ": " + e.Message);
        try { DropTray(); } catch { }
        Environment.Exit(5);
    }
}
