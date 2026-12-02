using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

namespace LyricsOverlayDesktop;

public static class Win32Interop
{
    private const int GwlExStyle = -20;
    private const int WsExToolWindow = 0x00000080;
    private const int WsExNoActivate = 0x08000000;
    private const int SwRestore = 9;
    private const uint MonitorDefaultToNearest = 2;
    private const int MdtEffectiveDpi = 0;
    public const uint EventSystemForeground = 0x0003;
    public const uint EventObjectLocationChange = 0x800B;
    private const uint WinEventOutOfContext = 0x0000;
    private const uint WinEventSkipOwnProcess = 0x0002;

    public delegate void WinEventDelegate(
        IntPtr hWinEventHook,
        uint eventType,
        IntPtr hwnd,
        int idObject,
        int idChild,
        uint dwEventThread,
        uint dwmsEventTime);

    private delegate bool EnumWindowsProc(IntPtr hwnd, IntPtr lParam);

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left;
        public int Top;
        public int Right;
        public int Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct PointStruct
    {
        public int X;
        public int Y;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int GetWindowLong(IntPtr hWnd, int nIndex);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern int SetWindowLong(IntPtr hWnd, int nIndex, int dwNewLong);

    [DllImport("user32.dll")]
    private static extern IntPtr GetForegroundWindow();

    [DllImport("user32.dll")]
    private static extern bool GetWindowRect(IntPtr hWnd, out Rect lpRect);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);

    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);

    [DllImport("user32.dll")]
    private static extern int GetWindowTextLength(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsWindowVisible(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool IsIconic(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool BringWindowToTop(IntPtr hWnd);

    [DllImport("user32.dll")]
    private static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);

    [DllImport("user32.dll")]
    private static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);

    [DllImport("kernel32.dll")]
    private static extern uint GetCurrentThreadId();

    [DllImport("user32.dll")]
    private static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);

    [DllImport("user32.dll")]
    private static extern IntPtr MonitorFromPoint(PointStruct pt, uint dwFlags);

    [DllImport("shcore.dll")]
    private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

    [DllImport("user32.dll")]
    private static extern IntPtr SetWinEventHook(
        uint eventMin,
        uint eventMax,
        IntPtr hmodWinEventProc,
        WinEventDelegate lpfnWinEventProc,
        uint idProcess,
        uint idThread,
        uint dwFlags);

    [DllImport("user32.dll")]
    private static extern bool UnhookWinEvent(IntPtr hWinEventHook);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool DestroyIcon(IntPtr hIcon);

    [DllImport("user32.dll")]
    private static extern short GetAsyncKeyState(int vKey);

    public static bool IsEscapePressed() => (GetAsyncKeyState(0x1B) & 0x8000) != 0;

    public static void SetToolWindowNoActivate(IntPtr hwnd)
    {
        var style = GetWindowLong(hwnd, GwlExStyle);
        SetWindowLong(hwnd, GwlExStyle, style | WsExToolWindow | WsExNoActivate);
    }

    public static IntPtr HookForegroundChanges(WinEventDelegate callback) =>
        SetWinEventHook(
            EventSystemForeground,
            EventSystemForeground,
            IntPtr.Zero,
            callback,
            0,
            0,
            WinEventOutOfContext | WinEventSkipOwnProcess);

    public static void UnhookEvent(IntPtr hook)
    {
        if (hook != IntPtr.Zero)
            UnhookWinEvent(hook);
    }

    public static List<MonitorInfo> GetOrderedMonitors()
    {
        var raw = new List<(double X, double Y, double W, double H, double WX, double WY, double WW, double WH, double Scale, bool Primary)>();
        foreach (var screen in Screen.AllScreens)
        {
            var pt = new PointStruct
            {
                X = screen.Bounds.Left + screen.Bounds.Width / 2,
                Y = screen.Bounds.Top + screen.Bounds.Height / 2,
            };
            var hmon = MonitorFromPoint(pt, MonitorDefaultToNearest);
            double scale = 1.0;
            if (hmon != IntPtr.Zero && GetDpiForMonitor(hmon, MdtEffectiveDpi, out var dpiX, out _) == 0 && dpiX > 0)
                scale = dpiX / 96.0;

            raw.Add((
                screen.Bounds.Left / scale,
                screen.Bounds.Top / scale,
                screen.Bounds.Width / scale,
                screen.Bounds.Height / scale,
                screen.WorkingArea.Left / scale,
                screen.WorkingArea.Top / scale,
                screen.WorkingArea.Width / scale,
                screen.WorkingArea.Height / scale,
                scale,
                screen.Primary));
        }

        if (raw.Count == 0)
            raw.Add((0, 0, 1920, 1080, 0, 0, 1920, 1040, 1.0, true));

        raw.Sort((a, b) =>
        {
            var c = a.X.CompareTo(b.X);
            if (c != 0)
                return c;
            c = a.Y.CompareTo(b.Y);
            if (c != 0)
                return c;
            return b.Primary.CompareTo(a.Primary);
        });

        var ordered = new List<MonitorInfo>(raw.Count);
        for (var i = 0; i < raw.Count; i++)
        {
            var m = raw[i];
            ordered.Add(new MonitorInfo(i, m.X, m.Y, m.W, m.H, m.WX, m.WY, m.WW, m.WH, m.Scale, m.Primary));
        }
        return ordered;
    }

    public static bool IsForegroundFullscreenOnMonitor(MonitorInfo monitor, IntPtr ownHwnd)
    {
        var fg = GetForegroundWindow();
        if (fg == IntPtr.Zero || fg == ownHwnd)
            return false;
        var cls = ReadClassName(fg);
        if (cls is "Progman" or "WorkerW" or "Shell_TrayWnd" or "Shell_SecondaryTrayWnd")
            return false;
        if (!GetWindowRect(fg, out var r))
            return false;
        var left = monitor.X * monitor.Scale;
        var top = monitor.Y * monitor.Scale;
        var right = (monitor.X + monitor.Width) * monitor.Scale;
        var bottom = (monitor.Y + monitor.Height) * monitor.Scale;
        const double tolerance = 2.0;
        return r.Left <= left + tolerance
            && r.Top <= top + tolerance
            && r.Right >= right - tolerance
            && r.Bottom >= bottom - tolerance;
    }

    public static bool RaiseFirefoxWindow(string? windowTitle)
    {
        var wanted = (windowTitle ?? string.Empty).Trim();
        var candidates = new List<(IntPtr Hwnd, string Title, bool IsFirefox)>();
        EnumWindows((hwnd, _) =>
        {
            if (!IsWindowVisible(hwnd))
                return true;
            var len = GetWindowTextLength(hwnd);
            if (len <= 0)
                return true;
            var sb = new StringBuilder(len + 1);
            GetWindowText(hwnd, sb, sb.Capacity);
            var title = sb.ToString();
            var cls = ReadClassName(hwnd);
            var isFirefox = cls.Equals("MozillaWindowClass", StringComparison.OrdinalIgnoreCase)
                || title.EndsWith("Mozilla Firefox", StringComparison.OrdinalIgnoreCase);
            candidates.Add((hwnd, title, isFirefox));
            return true;
        }, IntPtr.Zero);

        IntPtr target = IntPtr.Zero;
        if (!string.IsNullOrEmpty(wanted))
        {
            target = candidates.FirstOrDefault(c => c.IsFirefox && c.Title.Equals(wanted, StringComparison.Ordinal)).Hwnd;
            if (target == IntPtr.Zero)
                target = candidates.FirstOrDefault(c => c.IsFirefox && c.Title.StartsWith(wanted, StringComparison.Ordinal)).Hwnd;
            if (target == IntPtr.Zero)
                target = candidates.FirstOrDefault(c => c.Title.Equals(wanted, StringComparison.Ordinal)).Hwnd;
            if (target == IntPtr.Zero)
                target = candidates.FirstOrDefault(c => c.IsFirefox && c.Title.Contains(wanted, StringComparison.OrdinalIgnoreCase)).Hwnd;
        }
        if (target == IntPtr.Zero)
            target = candidates.FirstOrDefault(c => c.IsFirefox).Hwnd;
        if (target == IntPtr.Zero)
            return false;

        if (IsIconic(target))
            ShowWindow(target, SwRestore);

        var fg = GetForegroundWindow();
        var fgThread = fg != IntPtr.Zero ? GetWindowThreadProcessId(fg, out _) : 0;
        var targetThread = GetWindowThreadProcessId(target, out _);
        var currentThread = GetCurrentThreadId();
        var attachedFg = false;
        var attachedTarget = false;
        try
        {
            if (fgThread != 0 && fgThread != currentThread)
                attachedFg = AttachThreadInput(currentThread, fgThread, true);
            if (targetThread != 0 && targetThread != currentThread)
                attachedTarget = AttachThreadInput(currentThread, targetThread, true);
            BringWindowToTop(target);
            SetForegroundWindow(target);
        }
        finally
        {
            if (attachedTarget)
                AttachThreadInput(currentThread, targetThread, false);
            if (attachedFg)
                AttachThreadInput(currentThread, fgThread, false);
        }
        return true;
    }

    public static Icon CreateTrayIcon(bool enabled)
    {
        const int size = 32;
        using var bmp = new Bitmap(size, size);
        using var g = Graphics.FromImage(bmp);
        g.SmoothingMode = SmoothingMode.AntiAlias;
        g.Clear(Color.Transparent);

        var color = enabled ? Color.White : Color.FromArgb(190, 210, 218, 226);
        var strokeWidth = enabled ? 2.6f : 1.7f;
        using var pen = new Pen(color, strokeWidth) { StartCap = LineCap.Round, EndCap = LineCap.Round };
        using var brush = new SolidBrush(color);

        // Musical eighth note on the left half
        var noteHead = new RectangleF(3.5f, 20.5f, 8.5f, 6.2f);
        if (enabled)
            g.FillEllipse(brush, noteHead);
        else
            g.DrawEllipse(pen, noteHead);
        g.DrawLine(pen, 11.5f, 23.0f, 11.5f, 6.5f);
        g.DrawLine(pen, 11.5f, 6.5f, 16.5f, 9.5f);

        // Three lyric lines on the right half
        g.DrawLine(pen, 17.5f, 12.5f, 28.5f, 12.5f);
        g.DrawLine(pen, 17.5f, 18.5f, 28.5f, 18.5f);
        g.DrawLine(pen, 17.5f, 24.5f, 25.5f, 24.5f);

        var hIcon = bmp.GetHicon();
        try
        {
            return (Icon)Icon.FromHandle(hIcon).Clone();
        }
        finally
        {
            DestroyIcon(hIcon);
        }
    }

    private static string ReadClassName(IntPtr hwnd)
    {
        var sb = new StringBuilder(128);
        GetClassName(hwnd, sb, sb.Capacity);
        return sb.ToString();
    }
}
