using System.Diagnostics;
using System.Windows;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;
using MediaBrushes = System.Windows.Media.Brushes;
using WpfKeyEventArgs = System.Windows.Input.KeyEventArgs;
using WpfMouseEventArgs = System.Windows.Input.MouseEventArgs;

namespace LyricsOverlayDesktop;

public sealed class LyricOverlayWindow : Window
{
    private const double EdgeZone = 14.0;
    private const double MinEdgeInkWidth = 96.0;
    private const double SnapThreshold = 12.0;
    private const double ScrollStepRatio = 1.06;
    private const int ScrollCommitMs = 500;
    private const int FadeDurationMs = 150;

    private readonly LyricCanvas _canvas = new();
    private readonly Func<Task> _onClick;
    private readonly Func<Task> _onContextMenu;
    private readonly Func<Dictionary<string, object>, Task> _onSaveSettings;
    private readonly Func<IReadOnlyList<MonitorInfo>> _getMonitors;

    private OverlaySettings _settings = new();
    private LyricLinePayload _line = new("", "none");
    private LyricLinePayload? _pendingLine;
    private string _statusText = "";
    private bool _shown;
    private bool _suppressedByFullscreen;

    private double? _fontSizePreview;
    private readonly DispatcherTimer _scrollCommitTimer;
    private readonly DispatcherTimer _fadeTimer;
    private readonly Stopwatch _fadeWatch = new();
    private double _fadeAlpha = 1.0;

    private IReadOnlyList<MonitorInfo> _monitors = [];
    private int _monitorIndex;
    private BoxRect _box;
    private BoxRect _renderBox;
    private FittedLyric? _fitted;

    private enum DragKind { None, PendingMove, Move, PendingResize, Resize }
    private DragKind _dragKind = DragKind.None;
    private bool _resizeLeft;
    private bool _resizeRight;
    private System.Windows.Point _dragStartScreen;
    private BoxRect _dragStartBox;
    private int _dragStartMonitorIndex;
    private double[] _guidesX = [];
    private double[] _guidesY = [];

    private IntPtr _hwnd = IntPtr.Zero;
    private IntPtr _fgHook = IntPtr.Zero;
    private Win32Interop.WinEventDelegate? _fgDelegate;

    public LyricOverlayWindow(
        Func<Task> onClick,
        Func<Task> onContextMenu,
        Func<Dictionary<string, object>, Task> onSaveSettings,
        Func<IReadOnlyList<MonitorInfo>> getMonitors)
    {
        _onClick = onClick;
        _onContextMenu = onContextMenu;
        _onSaveSettings = onSaveSettings;
        _getMonitors = getMonitors;

        Title = "Lyrics overlay";
        WindowStyle = WindowStyle.None;
        AllowsTransparency = true;
        Background = MediaBrushes.Transparent;
        Topmost = true;
        ShowInTaskbar = false;
        ShowActivated = false;
        ResizeMode = ResizeMode.NoResize;
        Content = _canvas;

        _scrollCommitTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(ScrollCommitMs) };
        _scrollCommitTimer.Tick += (_, _) =>
        {
            _scrollCommitTimer.Stop();
            CommitFontSize();
        };

        _fadeTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(16) };
        _fadeTimer.Tick += (_, _) => StepFade();

        SourceInitialized += (_, _) =>
        {
            _hwnd = new WindowInteropHelper(this).Handle;
            Win32Interop.SetToolWindowNoActivate(_hwnd);
            _fgDelegate = (_, _, _, _, _, _, _) => Dispatcher.BeginInvoke(RefreshFullscreenSuppression);
            _fgHook = Win32Interop.HookForegroundChanges(_fgDelegate);
        };

        Closed += (_, _) =>
        {
            Win32Interop.UnhookEvent(_fgHook);
            _fgHook = IntPtr.Zero;
            _fadeTimer.Stop();
            _scrollCommitTimer.Stop();
        };

        MouseLeftButtonDown += OnMouseLeftDown;
        MouseRightButtonDown += OnMouseRightDown;
        MouseMove += OnMouseMoveHandler;
        MouseLeftButtonUp += OnMouseLeftUp;
        MouseWheel += OnMouseWheelHandler;
        KeyDown += OnKeyDownHandler;
        LostMouseCapture += (_, _) =>
        {
            if (_dragKind != DragKind.None)
                CancelDrag();
        };

        RefreshMonitors();
    }

    public double CurrentFontSize => _fontSizePreview ?? _settings.FontSize;

    public void RefreshMonitors()
    {
        _monitors = _getMonitors();
        PlaceBox();
        RefreshFullscreenSuppression();
    }

    public void ApplySettings(OverlaySettings settings)
    {
        _settings = settings;
        if (_dragKind == DragKind.None)
            PlaceBox();
        SyncVisibility();
    }

    public void SetShown(bool shown)
    {
        if (_shown == shown)
            return;
        _shown = shown;
        SyncVisibility();
    }

    public void SetLine(LyricLinePayload line)
    {
        if (_dragKind != DragKind.None)
        {
            _pendingLine = line;
            return;
        }
        var keyChanged = !string.Equals(line.Key, _line.Key, StringComparison.Ordinal);
        var textChanged = !string.Equals(line.Text, _line.Text, StringComparison.Ordinal);
        _line = line;
        if (keyChanged || textChanged)
        {
            RefitText();
            if (keyChanged && !string.IsNullOrWhiteSpace(line.Text) && _settings.Transition == "fade-in")
                StartFade();
            else
                StopFade();
        }
        SyncVisibility();
    }

    public void SetStatus(string text)
    {
        if (string.Equals(_statusText, text, StringComparison.Ordinal))
            return;
        _statusText = text;
        Redraw();
        SyncVisibility();
    }

    private MonitorInfo CurrentMonitor(int index)
    {
        if (_monitors.Count == 0)
            return new MonitorInfo(0, 0, 0, 1920, 1080, 0, 0, 1920, 1040, 1.0, true);
        if (index >= 0 && index < _monitors.Count)
            return _monitors[index];
        return _monitors.FirstOrDefault(m => m.Primary) ?? _monitors[0];
    }

    private int ResolveMonitorIndex()
    {
        if (_monitors.Count == 0)
            return 0;
        if (_settings.BoxMonitor >= 0 && _settings.BoxMonitor < _monitors.Count)
            return _settings.BoxMonitor;
        var primaryIdx = _monitors.ToList().FindIndex(m => m.Primary);
        return primaryIdx >= 0 ? primaryIdx : 0;
    }

    private double PixelsPerDip()
    {
        try
        {
            return VisualTreeHelper.GetDpi(this).PixelsPerDip;
        }
        catch
        {
            return CurrentMonitor(_monitorIndex).Scale;
        }
    }

    private void PlaceBox()
    {
        _monitorIndex = ResolveMonitorIndex();
        var mon = CurrentMonitor(_monitorIndex);
        var area = mon.WorkArea;
        var anchor = OverlayGeometry.VerticalAnchorFor(_settings.Box.Cy, _settings.PitchDock, _settings.PitchEnabled);
        var baseH = _canvas.SingleLineHeight(_settings, CurrentFontSize, PixelsPerDip());
        _box = OverlayGeometry.NormalizedLyricBox(_settings.Box, area, baseH, anchor);
        RefitText();
    }

    private void RefitText()
    {
        var mon = CurrentMonitor(_monitorIndex);
        var area = mon.WorkArea;
        _fitted = _canvas.FitText(_line.Text, _settings, CurrentFontSize, _box.Width, PixelsPerDip());
        var anchor = OverlayGeometry.VerticalAnchorFor((_box.CenterY - area.Y) / area.Height, _settings.PitchDock, _settings.PitchEnabled);
        var requiredH = _fitted?.RequiredHeight ?? _box.Height;
        ApplyRenderBox(OverlayGeometry.ExpandedRenderBox(_box, requiredH, anchor, area));
        Redraw();
    }

    private void ApplyRenderBox(BoxRect renderBox)
    {
        _renderBox = renderBox;
        Left = Math.Round(renderBox.X);
        Top = Math.Round(renderBox.Y);
        Width = Math.Max(1.0, Math.Round(renderBox.Width));
        Height = Math.Max(1.0, Math.Round(renderBox.Height));
    }

    private void Redraw()
    {
        _canvas.UpdateVisual(
            _settings,
            _fitted,
            _statusText,
            _fadeAlpha,
            _dragKind == DragKind.Move || _dragKind == DragKind.Resize,
            _renderBox,
            _guidesX,
            _guidesY);
    }

    private void RefreshFullscreenSuppression()
    {
        var mon = CurrentMonitor(_monitorIndex);
        var suppressed = _hwnd != IntPtr.Zero && Win32Interop.IsForegroundFullscreenOnMonitor(mon, _hwnd);
        if (suppressed != _suppressedByFullscreen)
        {
            _suppressedByFullscreen = suppressed;
            SyncVisibility();
        }
    }

    private void SyncVisibility()
    {
        var hasContent = _fitted is not null || !string.IsNullOrWhiteSpace(_statusText) || _dragKind != DragKind.None;
        var shouldShow = _shown && hasContent && !_suppressedByFullscreen;
        if (shouldShow)
        {
            if (!IsVisible)
            {
                Show();
                Topmost = true;
            }
            Redraw();
        }
        else if (IsVisible)
        {
            Hide();
        }
    }

    private void StartFade()
    {
        _fadeAlpha = 0.0;
        _fadeWatch.Restart();
        _fadeTimer.Start();
        Redraw();
    }

    private void StopFade()
    {
        _fadeTimer.Stop();
        _fadeAlpha = 1.0;
    }

    private void StepFade()
    {
        var t = Math.Min(1.0, _fadeWatch.Elapsed.TotalMilliseconds / FadeDurationMs);
        var inv = 1.0 - t;
        _fadeAlpha = 1.0 - inv * inv;
        if (t >= 1.0)
            _fadeTimer.Stop();
        Redraw();
    }

    private void OnMouseLeftDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ClickCount > 1)
            return;

        var ctrl = (Keyboard.Modifiers & ModifierKeys.Control) != 0;
        if (!ctrl)
        {
            e.Handled = true;
            _ = _onClick();
            return;
        }

        // Ctrl+drag: determine whether on left/right edge of ink or body move.
        var localPos = e.GetPosition(this);
        var screenPos = PointToScreenDip(localPos);
        _dragStartScreen = screenPos;
        _dragStartBox = _renderBox;
        _dragStartMonitorIndex = _monitorIndex;
        _guidesX = [];
        _guidesY = [];

        var ink = _fitted?.InkBox ?? _canvas.StatusPillBox;
        _resizeLeft = false;
        _resizeRight = false;
        if (ink.HasValue && ink.Value.Width >= MinEdgeInkWidth)
        {
            if (localPos.X - ink.Value.X <= EdgeZone)
                _resizeLeft = true;
            else if (ink.Value.Right - localPos.X <= EdgeZone)
                _resizeRight = true;
        }

        _dragKind = (_resizeLeft || _resizeRight) ? DragKind.PendingResize : DragKind.PendingMove;
        CaptureMouse();
        e.Handled = true;
    }

    private void OnMouseRightDown(object sender, MouseButtonEventArgs e)
    {
        if (e.ClickCount > 1)
            return;
        e.Handled = true;
        _ = _onContextMenu();
    }

    private void OnMouseMoveHandler(object sender, WpfMouseEventArgs e)
    {
        if (_dragKind == DragKind.None)
            return;

        if (Win32Interop.IsEscapePressed())
        {
            CancelDrag();
            return;
        }

        var screenPos = PointToScreenDip(e.GetPosition(this));
        var dx = screenPos.X - _dragStartScreen.X;
        var dy = screenPos.Y - _dragStartScreen.Y;
        if ((_dragKind == DragKind.PendingMove || _dragKind == DragKind.PendingResize)
            && Math.Abs(dx) < SystemParameters.MinimumHorizontalDragDistance
            && Math.Abs(dy) < SystemParameters.MinimumVerticalDragDistance)
        {
            return;
        }

        if (_dragKind == DragKind.PendingMove)
            _dragKind = DragKind.Move;
        else if (_dragKind == DragKind.PendingResize)
            _dragKind = DragKind.Resize;

        var bypassSnap = (Keyboard.Modifiers & ModifierKeys.Shift) != 0;
        if (_dragKind == DragKind.Move)
        {
            // Find monitor under pointer for cross-monitor drag.
            var monIdx = MonitorIndexAtPoint(screenPos);
            if (monIdx != _monitorIndex)
            {
                var prevArea = CurrentMonitor(_monitorIndex).WorkArea;
                var nextArea = CurrentMonitor(monIdx).WorkArea;
                var widthFrac = _dragStartBox.Width / Math.Max(1.0, prevArea.Width);
                var scaledW = OverlayGeometry.Clamp(widthFrac * nextArea.Width, Math.Min(OverlayGeometry.MinBoxWidth, nextArea.Width), nextArea.Width);
                _monitorIndex = monIdx;
                _dragStartBox = _dragStartBox with { Width = scaledW };
            }
            var area = CurrentMonitor(_monitorIndex).WorkArea;
            var candidate = new BoxRect(_dragStartBox.X + dx, _dragStartBox.Y + dy, _dragStartBox.Width, _dragStartBox.Height);
            if (bypassSnap)
            {
                _guidesX = [];
                _guidesY = [];
                ApplyRenderBox(new BoxRect(
                    OverlayGeometry.Clamp(candidate.X, area.X, area.Right - candidate.Width),
                    OverlayGeometry.Clamp(candidate.Y, area.Y, area.Bottom - candidate.Height),
                    candidate.Width,
                    candidate.Height));
            }
            else
            {
                var snapped = OverlayGeometry.SnapBox(candidate, area, SnapThreshold);
                _guidesX = snapped.GuidesX;
                _guidesY = snapped.GuidesY;
                ApplyRenderBox(snapped.Box);
            }
            Redraw();
        }
        else if (_dragKind == DragKind.Resize)
        {
            var area = CurrentMonitor(_monitorIndex).WorkArea;
            var resized = OverlayGeometry.EdgeResizedWidth(_dragStartBox, _resizeLeft, _resizeRight, dx, area);
            _guidesX = [];
            _guidesY = [];
            _box = resized;
            RefitText();
        }
    }

    private void OnMouseLeftUp(object sender, MouseButtonEventArgs e)
    {
        if (_dragKind == DragKind.None)
            return;

        var wasActiveDrag = _dragKind == DragKind.Move || _dragKind == DragKind.Resize;
        var finalBox = _renderBox;
        var finalMon = _monitorIndex;

        _dragKind = DragKind.None;
        _guidesX = [];
        _guidesY = [];
        ReleaseMouseCapture();

        if (wasActiveDrag)
        {
            var area = CurrentMonitor(finalMon).WorkArea;
            var baseH = _canvas.SingleLineHeight(_settings, CurrentFontSize, PixelsPerDip());
            var geom = OverlayGeometry.CommitLyricGeometry(finalBox, area, baseH, _settings.PitchDock, _settings.PitchEnabled);
            var primaryIdx = _monitors.ToList().FindIndex(m => m.Primary);
            var savedMon = finalMon == primaryIdx ? -1 : finalMon;
            _ = _onSaveSettings(new Dictionary<string, object>
            {
                ["box"] = new Dictionary<string, double>
                {
                    ["cx"] = geom.Cx,
                    ["cy"] = geom.Cy,
                    ["width"] = geom.Width,
                    ["height"] = geom.Height,
                },
                ["box-monitor"] = savedMon,
            });
        }

        FlushPendingLine();
        Redraw();
        SyncVisibility();
    }

    private void OnKeyDownHandler(object sender, WpfKeyEventArgs e)
    {
        if (e.Key == Key.Escape && _dragKind != DragKind.None)
        {
            CancelDrag();
            e.Handled = true;
        }
    }

    private void CancelDrag()
    {
        _dragKind = DragKind.None;
        _guidesX = [];
        _guidesY = [];
        if (IsMouseCaptured)
            ReleaseMouseCapture();
        _monitorIndex = _dragStartMonitorIndex;
        PlaceBox();
        FlushPendingLine();
        Redraw();
        SyncVisibility();
    }

    private void FlushPendingLine()
    {
        if (_pendingLine is null)
            return;
        var queued = _pendingLine;
        _pendingLine = null;
        SetLine(queued);
    }

    private void OnMouseWheelHandler(object sender, MouseWheelEventArgs e)
    {
        if ((Keyboard.Modifiers & ModifierKeys.Control) == 0)
            return;
        var next = e.Delta > 0
            ? CurrentFontSize * ScrollStepRatio
            : CurrentFontSize / ScrollStepRatio;
        _fontSizePreview = Math.Round(OverlayGeometry.ClampFontSize(next));
        PlaceBox();
        _scrollCommitTimer.Stop();
        _scrollCommitTimer.Start();
        e.Handled = true;
    }

    private void CommitFontSize()
    {
        if (!_fontSizePreview.HasValue)
            return;
        var size = _fontSizePreview.Value;
        _fontSizePreview = null;
        _ = _onSaveSettings(new Dictionary<string, object> { ["font-size"] = size });
    }

    private System.Windows.Point PointToScreenDip(System.Windows.Point localPoint) =>
        new(Left + localPoint.X, Top + localPoint.Y);

    private int MonitorIndexAtPoint(System.Windows.Point dipPoint)
    {
        for (var i = 0; i < _monitors.Count; i++)
        {
            var f = _monitors[i].FullArea;
            if (dipPoint.X >= f.X && dipPoint.X < f.Right && dipPoint.Y >= f.Y && dipPoint.Y < f.Bottom)
                return i;
        }
        return _monitorIndex;
    }
}
