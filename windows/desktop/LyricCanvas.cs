using System.Globalization;
using System.Windows;
using System.Windows.Media;
using MediaBrushes = System.Windows.Media.Brushes;
using MediaColor = System.Windows.Media.Color;
using MediaFontFamily = System.Windows.Media.FontFamily;
using MediaPen = System.Windows.Media.Pen;
using MediaPoint = System.Windows.Point;
using MediaSize = System.Windows.Size;

namespace LyricsOverlayDesktop;

public sealed record FittedLyric(
    FormattedText Formatted,
    Geometry Geometry,
    double DrawX,
    double DrawY,
    double Width,
    double Height,
    double RequiredHeight,
    double FontSize,
    BorderSpecResult Border,
    BoxRect InkBox);

public sealed class LyricCanvas : FrameworkElement
{
    private OverlaySettings _settings = new();
    private FittedLyric? _fitted;
    private string _statusText = "";
    private double _fadeAlpha = 1.0;
    private bool _isDragging;
    private double _dragWidthPx;
    private double[] _guidesX = [];
    private double[] _guidesY = [];
    private BoxRect _renderBox;

    public FittedLyric? Fitted => _fitted;
    public BoxRect? StatusPillBox { get; private set; }

    public double SingleLineHeight(OverlaySettings settings, double fontSize, double pixelsPerDip)
    {
        var border = OverlayGeometry.ComputeBorderSpec(settings.TextBorder, fontSize, settings.BorderWidths, settings.TextBorderCloud);
        var ft = BuildFormatted("Ag", settings, fontSize, 2000, pixelsPerDip);
        var pad = Math.Ceiling(border.TotalReach + border.ExtraPad) + 2.0;
        var backdropPad = settings.TextBackdrop != "none" ? OverlayGeometry.ComputeBackdropMetrics(fontSize).PadY : 0.0;
        return Math.Max(24.0, Math.Ceiling(ft.Height + 2.0 * Math.Max(pad, backdropPad)));
    }

    public FittedLyric? FitText(string text, OverlaySettings settings, double fontSize, double boxWidth, double pixelsPerDip)
    {
        if (string.IsNullOrWhiteSpace(text))
            return null;

        var chosenSize = OverlayGeometry.ClampFontSize(fontSize);
        var border = OverlayGeometry.ComputeBorderSpec(settings.TextBorder, chosenSize, settings.BorderWidths, settings.TextBorderCloud);
        var backdrop = settings.TextBackdrop != "none" ? OverlayGeometry.ComputeBackdropMetrics(chosenSize) : new BackdropMetricsResult(0, 0, 0);
        var padX = Math.Ceiling(Math.Max(border.TotalReach + border.ExtraPad, backdrop.PadX)) + 2.0;
        var padY = Math.Ceiling(Math.Max(border.TotalReach + border.ExtraPad, backdrop.PadY)) + 2.0;
        var availW = Math.Max(40.0, boxWidth - 2.0 * padX);

        // Optional max-lines cap gently shrinks down to max(18, 56% of fontSize).
        if (settings.LyricMaxLines > 0)
        {
            var minSize = Math.Max(18.0, chosenSize * 0.56);
            while (chosenSize > minSize)
            {
                var probe = BuildFormatted(text, settings, chosenSize, availW, pixelsPerDip);
                var single = BuildFormatted("Ag", settings, chosenSize, 2000, pixelsPerDip);
                var lines = Math.Max(1, (int)Math.Round(probe.Height / Math.Max(1.0, single.Height)));
                if (lines <= settings.LyricMaxLines)
                    break;
                chosenSize = Math.Max(minSize, chosenSize - 2.0);
                border = OverlayGeometry.ComputeBorderSpec(settings.TextBorder, chosenSize, settings.BorderWidths, settings.TextBorderCloud);
                backdrop = settings.TextBackdrop != "none" ? OverlayGeometry.ComputeBackdropMetrics(chosenSize) : new BackdropMetricsResult(0, 0, 0);
                padX = Math.Ceiling(Math.Max(border.TotalReach + border.ExtraPad, backdrop.PadX)) + 2.0;
                padY = Math.Ceiling(Math.Max(border.TotalReach + border.ExtraPad, backdrop.PadY)) + 2.0;
                availW = Math.Max(40.0, boxWidth - 2.0 * padX);
            }
        }

        // Balanced multi-line wrap width so 2-line lyrics split evenly.
        var singleH = Math.Max(1.0, BuildFormatted("Ag", settings, chosenSize, 2000, pixelsPerDip).Height);
        var balancedW = OverlayGeometry.BalancedWrapWidth(availW, w =>
        {
            var probe = BuildFormatted(text, settings, chosenSize, w, pixelsPerDip);
            return Math.Max(1, (int)Math.Round(probe.Height / singleH));
        });

        var ft = BuildFormatted(text, settings, chosenSize, balancedW, pixelsPerDip);
        var textW = Math.Min(availW, Math.Ceiling(ft.WidthIncludingTrailingWhitespace));
        var textH = Math.Ceiling(ft.Height);
        var requiredH = Math.Ceiling(textH + 2.0 * padY);

        double drawX = settings.TextAlign switch
        {
            "left" => padX,
            "right" => Math.Max(padX, boxWidth - padX - balancedW),
            _ => Math.Max(padX, (boxWidth - balancedW) / 2.0),
        };
        var drawY = padY;

        var geom = ft.BuildGeometry(new MediaPoint(drawX, drawY));
        geom.Freeze();
        var gb = geom.Bounds;
        double inkX, inkY, inkW, inkH;
        if (gb.IsEmpty)
        {
            inkX = drawX;
            inkY = drawY;
            inkW = Math.Max(1.0, textW);
            inkH = Math.Max(1.0, textH);
        }
        else
        {
            var expand = border.TotalReach;
            inkX = Math.Max(0, gb.X - expand);
            inkY = Math.Max(0, gb.Y - expand);
            inkW = Math.Min(boxWidth - inkX, gb.Width + 2.0 * expand);
            inkH = gb.Height + 2.0 * expand;
        }
        if (settings.TextBackdrop == "pill")
        {
            inkX = Math.Max(0, inkX - backdrop.PadX * 0.5);
            inkY = Math.Max(0, inkY - backdrop.PadY * 0.5);
            inkW = Math.Min(boxWidth - inkX, inkW + backdrop.PadX);
            inkH += backdrop.PadY;
        }
        else if (settings.TextBackdrop == "box")
        {
            inkX = 0;
            inkY = 0;
            inkW = boxWidth;
            inkH = requiredH;
        }

        return new FittedLyric(
            ft,
            geom,
            drawX,
            drawY,
            boxWidth,
            requiredH,
            requiredH,
            chosenSize,
            border,
            new BoxRect(inkX, inkY, Math.Max(1.0, inkW), Math.Max(1.0, inkH)));
    }

    public void UpdateVisual(
        OverlaySettings settings,
        FittedLyric? fitted,
        string statusText,
        double fadeAlpha,
        bool isDragging,
        BoxRect renderBox,
        double[] guidesX,
        double[] guidesY)
    {
        _settings = settings;
        _fitted = fitted;
        _statusText = statusText;
        _fadeAlpha = OverlayGeometry.Clamp(fadeAlpha, 0.0, 1.0);
        _isDragging = isDragging;
        _renderBox = renderBox;
        _dragWidthPx = Math.Round(renderBox.Width);
        _guidesX = guidesX;
        _guidesY = guidesY;
        InvalidateVisual();
    }

    protected override void OnRender(DrawingContext dc)
    {
        base.OnRender(dc);
        var width = ActualWidth;
        var height = ActualHeight;
        if (width <= 0 || height <= 0)
            return;

        StatusPillBox = null;

        // Active Ctrl+drag frame and width badge (never drawn on plain hover).
        if (_isDragging)
        {
            var frameFill = new SolidColorBrush(MediaColor.FromArgb(46, 56, 189, 248));
            var frameStroke = new MediaPen(new SolidColorBrush(MediaColor.FromArgb(220, 56, 189, 248)), 1.5)
            {
                DashStyle = DashStyles.Dash,
            };
            dc.DrawRoundedRectangle(frameFill, frameStroke, new Rect(1, 1, Math.Max(1, width - 2), Math.Max(1, height - 2)), 6, 6);

            // Snap guides inside window bounds
            var guidePen = new MediaPen(new SolidColorBrush(MediaColor.FromArgb(220, 250, 204, 21)), 1.5);
            foreach (var gx in _guidesX)
            {
                var localX = gx - _renderBox.X;
                if (localX >= -1 && localX <= width + 1)
                    dc.DrawLine(guidePen, new MediaPoint(localX, 0), new MediaPoint(localX, height));
            }
            foreach (var gy in _guidesY)
            {
                var localY = gy - _renderBox.Y;
                if (localY >= -1 && localY <= height + 1)
                    dc.DrawLine(guidePen, new MediaPoint(0, localY), new MediaPoint(width, localY));
            }

            // Width readout badge
            var dpi = VisualTreeHelper.GetDpi(this).PixelsPerDip;
            var badgeFt = new FormattedText(
                $"{_dragWidthPx:0} px",
                CultureInfo.CurrentUICulture,
                System.Windows.FlowDirection.LeftToRight,
                new Typeface(new MediaFontFamily("Segoe UI"), FontStyles.Normal, FontWeights.SemiBold, FontStretches.Normal),
                12,
                MediaBrushes.White,
                dpi);
            var bw = badgeFt.Width + 12;
            var bh = badgeFt.Height + 4;
            var bx = Math.Max(4, width - bw - 6);
            var by = 4.0;
            dc.DrawRoundedRectangle(new SolidColorBrush(MediaColor.FromArgb(200, 17, 24, 39)), null, new Rect(bx, by, bw, bh), 4, 4);
            dc.DrawText(badgeFt, new MediaPoint(bx + 6, by + 2));
        }

        if (_fitted is not null)
        {
            dc.PushOpacity(_fadeAlpha);
            DrawLyric(dc, _fitted, width, height);
            dc.Pop();
        }
        else if (!string.IsNullOrWhiteSpace(_statusText))
        {
            DrawStatusPill(dc, _statusText, width, height);
        }
    }

    private void DrawLyric(DrawingContext dc, FittedLyric fitted, double width, double height)
    {
        var backdropMetrics = OverlayGeometry.ComputeBackdropMetrics(fitted.FontSize);
        if (_settings.TextBackdrop == "box" || _settings.TextBackdrop == "pill")
        {
            var bgRgb = OverlayGeometry.ParseHexColor(_settings.TextBackdropColor) ?? (0.0, 0.0, 0.0);
            var bgBrush = new SolidColorBrush(OverlayGeometry.ToMediaColor(bgRgb, _settings.TextBackdropOpacity));
            var rect = _settings.TextBackdrop == "box"
                ? new Rect(0, 0, width, height)
                : new Rect(fitted.InkBox.X, fitted.InkBox.Y, fitted.InkBox.Width, fitted.InkBox.Height);
            dc.DrawRoundedRectangle(bgBrush, null, rect, backdropMetrics.Radius, backdropMetrics.Radius);
        }

        var fillRgb = OverlayGeometry.ResolveTextColor(_settings.TextColor, _settings.TextCustomColor);
        var ringColors = OverlayGeometry.ResolveRingColors(fillRgb, fitted.Border.Rings.Count, _settings.BorderColors);

        // Optional soft dark backing cloud (layered translucent widened strokes).
        if (fitted.Border.Cloud && fitted.Border.AuraSpread > 0)
        {
            var baseReach = fitted.Border.TotalReach;
            for (var step = 3; step >= 1; step--)
            {
                var frac = step / 3.0;
                var strokeW = 2.0 * (baseReach + fitted.Border.AuraSpread * frac);
                var alpha = fitted.Border.AuraAlpha * (0.28 / step);
                var pen = new MediaPen(new SolidColorBrush(MediaColor.FromArgb((byte)Math.Round(alpha * 255), 0, 0, 0)), strokeW)
                {
                    LineJoin = PenLineJoin.Round,
                    StartLineCap = PenLineCap.Round,
                    EndLineCap = PenLineCap.Round,
                };
                dc.DrawGeometry(null, pen, fitted.Geometry);
            }
        }

        // Paint concentric border rings outermost -> innermost using cumulative thickness.
        if (fitted.Border.Rings.Count > 0)
        {
            var cumulative = new double[fitted.Border.Rings.Count];
            double acc = 0;
            for (var i = 0; i < fitted.Border.Rings.Count; i++)
            {
                acc += fitted.Border.Rings[i].Width;
                cumulative[i] = acc;
            }

            for (var i = fitted.Border.Rings.Count - 1; i >= 0; i--)
            {
                var ring = fitted.Border.Rings[i];
                var col = ringColors[i];
                if (ring.Feathered)
                {
                    for (var step = 3; step >= 1; step--)
                    {
                        var r = cumulative[i] + ring.Width * 0.2 * (step - 1);
                        var alpha = 0.24 * (4 - step) / 3.0;
                        var pen = new MediaPen(new SolidColorBrush(OverlayGeometry.ToMediaColor(col, alpha)), 2.0 * r)
                        {
                            LineJoin = PenLineJoin.Round,
                            StartLineCap = PenLineCap.Round,
                            EndLineCap = PenLineCap.Round,
                        };
                        dc.DrawGeometry(null, pen, fitted.Geometry);
                    }
                }
                else
                {
                    var pen = new MediaPen(new SolidColorBrush(OverlayGeometry.ToMediaColor(col, 1.0)), 2.0 * cumulative[i])
                    {
                        LineJoin = PenLineJoin.Round,
                        StartLineCap = PenLineCap.Round,
                        EndLineCap = PenLineCap.Round,
                    };
                    dc.DrawGeometry(null, pen, fitted.Geometry);
                }
            }
        }

        // Fill crisp letters on top.
        var fillBrush = new SolidColorBrush(OverlayGeometry.ToMediaColor(fillRgb, 1.0));
        dc.DrawGeometry(fillBrush, null, fitted.Geometry);
    }

    private void DrawStatusPill(DrawingContext dc, string text, double width, double height)
    {
        var dpi = VisualTreeHelper.GetDpi(this).PixelsPerDip;
        var ft = new FormattedText(
            text,
            CultureInfo.CurrentUICulture,
            System.Windows.FlowDirection.LeftToRight,
            new Typeface(new MediaFontFamily("Segoe UI"), FontStyles.Normal, FontWeights.Bold, FontStretches.Normal),
            15,
            MediaBrushes.White,
            dpi);
        const double padX = 14.0;
        const double padY = 7.0;
        var pw = Math.Min(width - 4, ft.Width + 2.0 * padX);
        var ph = ft.Height + 2.0 * padY;
        var px = _settings.TextAlign switch
        {
            "left" => 2.0,
            "right" => Math.Max(2.0, width - pw - 2.0),
            _ => Math.Max(2.0, (width - pw) / 2.0),
        };
        var py = Math.Max(2.0, (height - ph) / 2.0);
        StatusPillBox = new BoxRect(px, py, pw, ph);

        var bg = new SolidColorBrush(MediaColor.FromArgb(196, 17, 24, 39));
        var borderPen = new MediaPen(new SolidColorBrush(MediaColor.FromArgb(90, 255, 255, 255)), 1.0);
        dc.DrawRoundedRectangle(bg, borderPen, new Rect(px, py, pw, ph), ph / 2.0, ph / 2.0);
        dc.DrawText(ft, new MediaPoint(px + padX, py + padY));
    }

    private static FormattedText BuildFormatted(string text, OverlaySettings settings, double fontSize, double maxWidth, double pixelsPerDip)
    {
        var familyName = string.IsNullOrWhiteSpace(settings.FontFamily) ? "Segoe UI" : settings.FontFamily;
        var typeface = new Typeface(
            new MediaFontFamily(familyName),
            settings.FontItalic ? FontStyles.Italic : FontStyles.Normal,
            settings.FontBold ? FontWeights.Bold : FontWeights.Normal,
            FontStretches.Normal);
        var ft = new FormattedText(
            text,
            CultureInfo.CurrentUICulture,
            System.Windows.FlowDirection.LeftToRight,
            typeface,
            fontSize,
            MediaBrushes.White,
            pixelsPerDip)
        {
            MaxTextWidth = Math.Max(20.0, maxWidth),
            TextAlignment = settings.TextAlign switch
            {
                "left" => TextAlignment.Left,
                "right" => TextAlignment.Right,
                _ => TextAlignment.Center,
            },
            Trimming = TextTrimming.None,
        };
        return ft;
    }
}
