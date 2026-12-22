// The small window Ai-De.exe shows from the click on the icon until the app's window is there. C# 5 (the csc.exe that
// ships with Windows).
using System;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Windows.Forms;
using Timer = System.Windows.Forms.Timer;

/// <summary>
/// Waits for a server that was just started, and says so. Whoever opens the app's window connects to PipeName once that
/// window shows (installer/Window.cs, or the server for an Edge window: src/server/index.ts), and this one goes away. A
/// server that ends before that, or never gets a window open, leaves the reason here instead of nothing on the screen.
/// </summary>
class Loading : Form
{
    /// <summary>What tells the server the pipe's name; it takes it out of its environment again.</summary>
    public const string PipeVariable = "AI_DE_LOADING";

    /// <summary>Longer than this says that it goes on; the server itself gives up 90 s after it started without a window.</summary>
    const int SlowMs = 10000, GiveUpMs = 120000;

    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr hwnd, int attr, ref int value, int size);

    readonly NamedPipeServerStream pipe;
    readonly string pipeName = "ai-de-loading-" + Guid.NewGuid().ToString("N");
    readonly Stopwatch since = Stopwatch.StartNew();
    readonly Timer tick = new Timer();
    readonly float s;
    readonly int waitFirst;

    Process server;
    bool opens = true;
    int up;
    volatile bool open;
    bool slow, failed, away;
    string logs;
    Image picture;
    Label title, sub;
    Panel track, bar;

    /// <summary>Set once the user has to know something, or put the window away: a new start may then show its own.</summary>
    public Action Released = delegate { };
    public int Result;
    public string PipeName { get { return pipeName; } }

    /// <param name="waitFirst">Milliseconds before it shows: an app that is open already comes to the front sooner.</param>
    public Loading(int waitFirst)
    {
        this.waitFirst = waitFirst;
        pipe = new NamedPipeServerStream(pipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
        pipe.BeginWaitForConnection(delegate (IAsyncResult r)
        {
            try { pipe.EndWaitForConnection(r); open = true; } catch { /* closed first */ }
        }, null);

        Text = Common.AppName;
        FormBorderStyle = FormBorderStyle.None;
        ShowInTaskbar = false;
        StartPosition = FormStartPosition.Manual;
        AutoScaleMode = AutoScaleMode.None;
        BackColor = Ui.Panel;
        ForeColor = Ui.Text;
        Font = new Font("Malgun Gothic", 9.5f);
        DoubleBuffered = true;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
        s = Ui.Scale(this);
        Rectangle work = Screen.FromPoint(Cursor.Position).WorkingArea;
        Size = new Size(Ui.Px(s, 372), Ui.Px(s, 230));
        Location = new Point(work.Left + (work.Width - Width) / 2, work.Top + (work.Height - Height) / 2);
        picture = Picture("hello.png");

        title = Line(Common.AppName + "를 켜고 있어요", 11.25f, FontStyle.Bold, Ui.Text, 138, 26);
        sub = Line("잠깐만 기다려 주세요", 9.5f, FontStyle.Regular, Ui.Text2, 163, 22);
        track = new Panel();
        track.BackColor = Ui.Panel2;
        track.SetBounds((Width - Ui.Px(s, 220)) / 2, Ui.Px(s, 198), Ui.Px(s, 220), Ui.Px(s, 5));
        bar = new Panel();
        bar.BackColor = Ui.Accent;
        bar.SetBounds(-Ui.Px(s, 60), 0, Ui.Px(s, 60), track.Height);
        track.Controls.Add(bar);
        Controls.Add(track);

        tick.Interval = 20;
        tick.Tick += delegate { Step(); };
        Shown += delegate
        {
            Ui.BringToFront(this);
            // This window has the foreground now, so it is this program that can pass it on.
            Ui.LetNextWindowForward();
        };
    }

    Label Line(string text, float size, FontStyle style, Color color, int top, int height)
    {
        Label l = new Label();
        l.Text = text;
        l.Font = new Font("Malgun Gothic", size, style);
        l.ForeColor = color;
        l.TextAlign = ContentAlignment.MiddleCenter;
        l.SetBounds(Ui.Px(s, 12), Ui.Px(s, top), Width - Ui.Px(s, 24), Ui.Px(s, height));
        Controls.Add(l);
        return l;
    }

    static Image Picture(string name)
    {
        try { return Image.FromStream(Assembly.GetExecutingAssembly().GetManifestResourceStream(name)); }
        catch { return null; }
    }

    /// <summary>
    /// Runs until the app's window is there, or the user has read why it isn't. Returns the exit code. `opensWindow` false:
    /// the server opens none, so it only has to stay up for some seconds.
    /// </summary>
    public int Wait(Process started, bool opensWindow)
    {
        server = started;
        opens = opensWindow;
        // The handle, for the timer's messages; the window itself shows when its time has come.
        IntPtr h = Handle;
        tick.Start();
        Application.Run();
        return Result;
    }

    /// <summary>The server couldn't even be started.</summary>
    public int Fail(string why)
    {
        Failed(Common.AppName + "를 시작하지 못했어요", why);
        Application.Run();
        return Result;
    }

    const string MaybeLogged = "app.log에 이유가 있을 수 있어요";
    int ticks;

    void Step()
    {
        if (failed) return;
        if (open) { End(0); return; }
        int ms = (int)since.ElapsedMilliseconds;
        if (!Visible && !away && ms >= waitFirst) Show();
        int x = bar.Left + Math.Max(2, track.Width / 90);
        bar.Left = x > track.Width ? -bar.Width : x;
        if (!slow && ms >= SlowMs)
        {
            slow = true;
            title.Text = "조금 오래 걸리고 있어요";
            sub.Text = "PC를 막 켰거나 업데이트한 뒤에는 더 걸릴 수 있어요";
        }
        // The rest looks at files and the process: five times a second is enough.
        if (++ticks % 10 != 0) return;
        if (logs == null)
        {
            string note = Common.NoteOf(server.Id, "server.json");
            if (note != null) logs = Path.Combine(Path.GetDirectoryName(note), "logs");
        }
        else if (!opens && ++up > 25) { End(0); return; }
        if (server.HasExited)
        {
            // It may have ended because its work was done, a moment after the window said so.
            if (open) { End(0); return; }
            // 0 from one that never was the app's server: the app was open already, and that one shows its window.
            if (server.ExitCode == 0 && (logs == null || !opens)) { End(0); return; }
            if (server.ExitCode == 0) { Failed(Common.AppName + " 창을 열지 못했어요", MaybeLogged); return; }
            string mark = Common.NoteOf(server.Id, Common.RunningMark);
            if (mark != null) logs = Path.GetDirectoryName(mark);
            Failed(Common.AppName + "를 시작하지 못했어요 (코드 " + server.ExitCode + ")", null);
        }
        else if (ms >= GiveUpMs)
        {
            if (opens) Failed(Common.AppName + " 창이 아직 열리지 않았어요", MaybeLogged);
            else End(0);
        }
    }

    void End(int code)
    {
        Result = code;
        tick.Stop();
        if (!IsDisposed) Hide();
        Application.ExitThread();
    }

    /// <summary>The same window, now with the reason and a way to the log. `why`: null when the log has it.</summary>
    void Failed(string what, string why)
    {
        failed = true;
        tick.Stop();
        Result = 1;
        Released();
        picture = Picture("look.png");
        Controls.Remove(track);
        title.Text = what;
        title.Top = Ui.Px(s, 126);
        sub.Text = why ?? (logs != null ? "이유는 app.log에 적혀 있어요" : "기록이 있다면 %APPDATA%\\Ai-De\\logs 폴더에 있어요");
        sub.Top = Ui.Px(s, 150);
        // A long reason (Windows' own words) takes the lines it needs.
        int more = Math.Max(0, TextRenderer.MeasureText(sub.Text, sub.Font, new Size(sub.Width, 0), TextFormatFlags.WordBreak).Height + Ui.Px(s, 4) - sub.Height);
        sub.Height += more;
        Height += more;
        FlowLayoutPanel row = new FlowLayoutPanel();
        row.AutoSize = true;
        row.AutoSizeMode = AutoSizeMode.GrowAndShrink;
        row.WrapContents = false;
        Button close = Ui.NewButton("닫기", logs == null, s);
        close.Click += delegate { End(1); };
        if (logs != null)
        {
            Button folder = Ui.NewButton("로그 폴더 열기", true, s);
            folder.Click += delegate
            {
                try { Process.Start("explorer.exe", "\"" + logs + "\""); } catch { }
                End(1);
            };
            row.Controls.Add(folder);
            AcceptButton = folder;
        }
        else AcceptButton = close;
        row.Controls.Add(close);
        CancelButton = close;
        Controls.Add(row);
        row.Location = new Point((Width - row.Width - Ui.Px(s, 8)) / 2, sub.Bottom + Ui.Px(s, 10));
        ShowInTaskbar = true;
        if (Visible) Ui.BringToFront(this);
        else Show();
        ((Control)AcceptButton).Focus();
        Invalidate();
    }

    protected override CreateParams CreateParams
    {
        get
        {
            CreateParams p = base.CreateParams;
            p.ClassStyle |= 0x20000; // CS_DROPSHADOW
            return p;
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        try
        {
            int round = 2, line = Ui.Line2.R | (Ui.Line2.G << 8) | (Ui.Line2.B << 16);
            DwmSetWindowAttribute(Handle, 33 /* DWMWA_WINDOW_CORNER_PREFERENCE */, ref round, 4);
            DwmSetWindowAttribute(Handle, 34 /* DWMWA_BORDER_COLOR */, ref line, 4);
        }
        catch { /* square corners */ }
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        // Windows 10 draws no border around a window like this one.
        if (Environment.OSVersion.Version.Build < 22000)
            using (Pen p = new Pen(Ui.Line2)) e.Graphics.DrawRectangle(p, 0, 0, Width - 1, Height - 1);
        if (picture == null) return;
        int h = Ui.Px(s, 104), w = h * picture.Width / picture.Height;
        e.Graphics.InterpolationMode = InterpolationMode.HighQualityBicubic;
        e.Graphics.PixelOffsetMode = PixelOffsetMode.HighQuality;
        e.Graphics.DrawImage(picture, new Rectangle((Width - w) / 2, Ui.Px(s, failed ? 16 : 26), w, h));
    }

    protected override bool ProcessDialogKey(Keys key)
    {
        if (key == Keys.Escape && !failed) { Close(); return true; }
        return base.ProcessDialogKey(key);
    }

    /// <summary>Esc and Alt+F4 put only this window away: the app goes on starting, and a failure still shows.</summary>
    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        base.OnFormClosing(e);
        if (failed || e.CloseReason == CloseReason.WindowsShutDown) return;
        e.Cancel = true;
        away = true;
        Released();
        Hide();
    }

    protected override void OnFormClosed(FormClosedEventArgs e)
    {
        base.OnFormClosed(e);
        End(1);
    }
}
