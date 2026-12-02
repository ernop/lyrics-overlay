using System.Globalization;
using System.Text.RegularExpressions;
using MediaColor = System.Windows.Media.Color;

namespace LyricsOverlayDesktop;

public readonly record struct BoxRect(double X, double Y, double Width, double Height)
{
    public double Right => X + Width;
    public double Bottom => Y + Height;
    public double CenterX => X + Width / 2.0;
    public double CenterY => Y + Height / 2.0;
}

public readonly record struct FractionalBox(double Cx, double Cy, double Width, double Height);

public sealed record MonitorInfo(
    int Index,
    double X,
    double Y,
    double Width,
    double Height,
    double WorkX,
    double WorkY,
    double WorkWidth,
    double WorkHeight,
    double Scale,
    bool Primary)
{
    public BoxRect WorkArea => new(WorkX, WorkY, WorkWidth, WorkHeight);
    public BoxRect FullArea => new(X, Y, Width, Height);
}

public sealed record RingSpec(double Width, double Em, bool Feathered);

public sealed record BorderSpecResult(
    IReadOnlyList<RingSpec> Rings,
    double TotalReach,
    bool Cloud,
    double AuraSpread,
    double AuraAlpha,
    bool FeatheredOuter,
    double ExtraPad);

public sealed record BackdropMetricsResult(double PadX, double PadY, double Radius);

public sealed record SnapResult(BoxRect Box, double[] GuidesX, double[] GuidesY);

public static class OverlayGeometry
{
    public const double MinBoxWidth = 160;
    public const double MinBoxHeight = 48;
    public const double MinGeometryWidth = 0.05;
    public const double MinGeometryHeight = 0.02;
    public const double FontSizeMin = 16;
    public const double FontSizeMax = 256;

    private static readonly Regex HexPattern = new("^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$", RegexOptions.IgnoreCase | RegexOptions.Compiled);

    private static readonly Dictionary<string, (double R, double G, double B)> NamedColors = new(StringComparer.OrdinalIgnoreCase)
    {
        ["white"] = (1.0, 1.0, 1.0),
        ["yellow"] = (1.0, 0.92, 0.0),
        ["orange"] = (1.0, 0.58, 0.0),
        ["red"] = (1.0, 0.23, 0.19),
        ["pink"] = (1.0, 0.43, 0.71),
        ["magenta"] = (1.0, 0.17, 0.84),
        ["purple"] = (0.71, 0.42, 1.0),
        ["blue"] = (0.24, 0.55, 1.0),
        ["cyan"] = (0.0, 0.9, 1.0),
        ["green"] = (0.19, 0.82, 0.35),
        ["black"] = (0.0, 0.0, 0.0),
    };

    private static readonly Dictionary<string, (double Em, double Min, bool Feathered)[]> BorderDefaults = new(StringComparer.Ordinal)
    {
        ["none"] = [],
        ["single"] = [(0.10, 1.5, false)],
        ["double"] = [(0.145, 2.0, false), (0.080, 2.0, false)],
        ["triple"] = [(0.125, 2.0, false), (0.080, 2.0, false), (0.060, 1.5, false)],
        ["quad"] = [(0.125, 2.0, false), (0.070, 2.0, false), (0.060, 1.5, false), (0.050, 1.5, false)],
        ["glow"] = [(0.145, 2.0, false), (0.105, 2.0, true)],
    };

    public static double Clamp(double value, double low, double high) => Math.Min(high, Math.Max(low, value));

    public static double ClampFontSize(double size) => Clamp(size, FontSizeMin, FontSizeMax);

    public static FractionalBox ClampGeometry(FractionalBox geometry)
    {
        var width = Clamp(geometry.Width, MinGeometryWidth, 1.0);
        var height = Clamp(geometry.Height, MinGeometryHeight, 1.0);
        return new FractionalBox(
            Clamp(geometry.Cx, width / 2.0, 1.0 - width / 2.0),
            Clamp(geometry.Cy, height / 2.0, 1.0 - height / 2.0),
            width,
            height);
    }

    public static BoxRect ClampBox(BoxRect box, BoxRect area)
    {
        var width = Clamp(box.Width, Math.Min(MinBoxWidth, area.Width), area.Width);
        var height = Clamp(box.Height, Math.Min(MinBoxHeight, area.Height), area.Height);
        var cx = box.CenterX;
        var cy = box.CenterY;
        return new BoxRect(
            Clamp(cx - width / 2.0, area.X, area.Right - width),
            Clamp(cy - height / 2.0, area.Y, area.Bottom - height),
            width,
            height);
    }

    public static BoxRect BoxFromGeometry(FractionalBox geometry, BoxRect area)
    {
        var width = geometry.Width * area.Width;
        var height = geometry.Height * area.Height;
        return ClampBox(
            new BoxRect(
                area.X + geometry.Cx * area.Width - width / 2.0,
                area.Y + geometry.Cy * area.Height - height / 2.0,
                width,
                height),
            area);
    }

    public static FractionalBox GeometryFromBox(BoxRect box, BoxRect area) =>
        new(
            (box.CenterX - area.X) / area.Width,
            (box.CenterY - area.Y) / area.Height,
            box.Width / area.Width,
            box.Height / area.Height);

    public static string VerticalAnchorFor(double cy, string pitchDock = "below", bool pitchEnabled = false)
    {
        if (pitchEnabled && pitchDock == "below")
            return "bottom";
        if (pitchEnabled && pitchDock == "above")
            return "top";
        if (cy >= 0.58)
            return "bottom";
        if (cy <= 0.42)
            return "top";
        return "center";
    }

    public static BoxRect NormalizedLyricBox(FractionalBox geometry, BoxRect area, double contentHeight, string anchor)
    {
        var stored = BoxFromGeometry(geometry, area);
        var height = Clamp(Math.Max(1.0, Math.Ceiling(contentHeight)), 1.0, area.Height);
        double y = anchor switch
        {
            "bottom" => stored.Y + stored.Height - height,
            "top" => stored.Y,
            _ => stored.Y + (stored.Height - height) / 2.0,
        };
        y = Clamp(y, area.Y, area.Bottom - height);
        return new BoxRect(stored.X, y, stored.Width, height);
    }

    public static BoxRect ExpandedRenderBox(BoxRect box, double requiredHeight, string anchor, BoxRect area)
    {
        var height = Clamp(Math.Max(box.Height, Math.Ceiling(requiredHeight)), 1.0, area.Height);
        double y = anchor switch
        {
            "bottom" => box.Y + box.Height - height,
            "top" => box.Y,
            _ => box.Y + (box.Height - height) / 2.0,
        };
        y = Clamp(y, area.Y, area.Bottom - height);
        return new BoxRect(box.X, y, box.Width, height);
    }

    public static FractionalBox CommitLyricGeometry(BoxRect visibleBox, BoxRect area, double baseHeight, string pitchDock = "below", bool pitchEnabled = false)
    {
        var width = Clamp(visibleBox.Width, Math.Min(MinBoxWidth, area.Width), area.Width);
        var x = Clamp(visibleBox.X, area.X, area.Right - width);
        var visH = Clamp(Math.Max(1.0, visibleBox.Height), 1.0, area.Height);
        var visY = Clamp(visibleBox.Y, area.Y, area.Bottom - visH);
        var dropCy = (visY + visH / 2.0 - area.Y) / area.Height;
        var anchor = VerticalAnchorFor(dropCy, pitchDock, pitchEnabled);
        var minH = Math.Ceiling(MinGeometryHeight * area.Height);
        var h = Clamp(Math.Max(Math.Ceiling(baseHeight), minH), 1.0, area.Height);
        double y = anchor switch
        {
            "bottom" => visY + visH - h,
            "top" => visY,
            _ => visY + (visH - h) / 2.0,
        };
        y = Clamp(y, area.Y, area.Bottom - h);
        return ClampGeometry(GeometryFromBox(new BoxRect(x, y, width, h), area));
    }

    public static BoxRect EdgeResizedWidth(BoxRect start, bool resizeLeft, bool resizeRight, double dx, BoxRect area)
    {
        var x = start.X;
        var width = start.Width;
        if (resizeLeft)
        {
            var right = x + width;
            x = Clamp(x + dx, area.X, right - MinBoxWidth);
            width = right - x;
        }
        else if (resizeRight)
        {
            width = Clamp(width + dx, MinBoxWidth, area.Right - x);
        }
        return new BoxRect(x, start.Y, width, start.Height);
    }

    public static SnapResult SnapBox(BoxRect box, BoxRect area, double threshold)
    {
        var x = box.X;
        var y = box.Y;
        var width = box.Width;
        var height = box.Height;
        var guidesX = new List<double>();
        var guidesY = new List<double>();
        var centerX = area.CenterX;
        var centerY = area.CenterY;

        if (Math.Abs(x + width / 2.0 - centerX) <= threshold)
        {
            x = centerX - width / 2.0;
            guidesX.Add(centerX);
        }
        else if (Math.Abs(x - area.X) <= threshold)
        {
            x = area.X;
            guidesX.Add(area.X);
        }
        else if (Math.Abs(x + width - area.Right) <= threshold)
        {
            x = area.Right - width;
            guidesX.Add(area.Right);
        }

        if (Math.Abs(y + height / 2.0 - centerY) <= threshold)
        {
            y = centerY - height / 2.0;
            guidesY.Add(centerY);
        }
        else if (Math.Abs(y - area.Y) <= threshold)
        {
            y = area.Y;
            guidesY.Add(area.Y);
        }
        else if (Math.Abs(y + height - area.Bottom) <= threshold)
        {
            y = area.Bottom - height;
            guidesY.Add(area.Bottom);
        }

        var clampedW = Clamp(width, Math.Min(MinBoxWidth, area.Width), area.Width);
        var clampedH = Clamp(height, 1.0, area.Height);
        return new SnapResult(
            new BoxRect(
                Clamp(x, area.X, area.Right - clampedW),
                Clamp(y, area.Y, area.Bottom - clampedH),
                clampedW,
                clampedH),
            guidesX.ToArray(),
            guidesY.ToArray());
    }

    public static double BalancedWrapWidth(double maxWidth, Func<double, int> lineCountAt)
    {
        var lines = lineCountAt(maxWidth);
        if (lines <= 1)
            return maxWidth;
        double low = 1.0;
        double high = maxWidth;
        while (high - low > 2.0)
        {
            var mid = (low + high) / 2.0;
            if (lineCountAt(mid) <= lines)
                high = mid;
            else
                low = mid;
        }
        return high;
    }

    public static (double R, double G, double B)? ParseHexColor(string? hex)
    {
        if (string.IsNullOrWhiteSpace(hex))
            return null;
        var m = HexPattern.Match(hex.Trim());
        if (!m.Success)
            return null;
        return (
            int.Parse(m.Groups[1].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0,
            int.Parse(m.Groups[2].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0,
            int.Parse(m.Groups[3].Value, NumberStyles.HexNumber, CultureInfo.InvariantCulture) / 255.0);
    }

    public static (double R, double G, double B) ResolveTextColor(string name, string? customHex)
    {
        var parsed = ParseHexColor(customHex);
        if (parsed.HasValue)
            return parsed.Value;
        return NamedColors.TryGetValue(name, out var preset) ? preset : (1.0, 1.0, 1.0);
    }

    public static List<(double R, double G, double B)> ResolveRingColors((double R, double G, double B) fill, int count, string?[] customHexes)
    {
        static double Linear(double c) => c <= 0.04045 ? c / 12.92 : Math.Pow((c + 0.055) / 1.055, 2.4);
        var lum = 0.2126 * Linear(fill.R) + 0.7152 * Linear(fill.G) + 0.0722 * Linear(fill.B);
        var inner = Math.Pow(lum + 0.05, 2) > 0.0525 ? (0.0, 0.0, 0.0) : (1.0, 1.0, 1.0);
        var outer = inner == (0.0, 0.0, 0.0) ? (1.0, 1.0, 1.0) : (0.0, 0.0, 0.0);
        var isChromatic = Math.Max(fill.R, Math.Max(fill.G, fill.B)) - Math.Min(fill.R, Math.Min(fill.G, fill.B)) > 0.12;
        var defaults = count == 4 && isChromatic
            ? new[] { inner, outer, fill, inner }
            : new[] { inner, outer, inner, outer };
        var result = new List<(double R, double G, double B)>(count);
        for (var i = 0; i < count; i++)
        {
            var custom = i < customHexes.Length ? ParseHexColor(customHexes[i]) : null;
            result.Add(custom ?? defaults[i]);
        }
        return result;
    }

    public static MediaColor ToMediaColor((double R, double G, double B) rgb, double alpha = 1.0) =>
        MediaColor.FromArgb(
            (byte)Math.Round(Clamp(alpha, 0.0, 1.0) * 255.0),
            (byte)Math.Round(Clamp(rgb.R, 0.0, 1.0) * 255.0),
            (byte)Math.Round(Clamp(rgb.G, 0.0, 1.0) * 255.0),
            (byte)Math.Round(Clamp(rgb.B, 0.0, 1.0) * 255.0));

    public static BorderSpecResult ComputeBorderSpec(string border, double fontSize, double[] customWidths, bool cloudEnabled)
    {
        if (!BorderDefaults.TryGetValue(border, out var defs))
            defs = BorderDefaults["triple"];
        var rings = new List<RingSpec>(defs.Length);
        double totalReach = 0;
        for (var i = 0; i < defs.Length; i++)
        {
            var customEm = i < customWidths.Length ? customWidths[i] : 0;
            var em = customEm > 0 ? Clamp(customEm, 0.01, 0.35) : defs[i].Em;
            var width = Math.Max(customEm > 0 ? 1.0 : defs[i].Min, fontSize * em);
            rings.Add(new RingSpec(width, em, defs[i].Feathered));
            totalReach += width;
        }
        var featheredOuter = rings.Count > 0 && rings[^1].Feathered;
        var cloud = cloudEnabled && rings.Count > 0;
        var auraSpread = cloud ? Math.Max(8.0, fontSize * (featheredOuter ? 0.42 : 0.48)) : 0.0;
        var auraAlpha = cloud ? (featheredOuter ? 0.65 : 0.88) : 0.0;
        var featherPad = featheredOuter ? rings[^1].Width * 0.6 : 0.0;
        return new BorderSpecResult(rings, totalReach, cloud, auraSpread, auraAlpha, featheredOuter, Math.Ceiling(Math.Max(featherPad, auraSpread)));
    }

    public static BackdropMetricsResult ComputeBackdropMetrics(double fontSize) =>
        new(
            Math.Max(10.0, Math.Round(fontSize * 0.34)),
            Math.Max(6.0, Math.Round(fontSize * 0.20)),
            Math.Max(6.0, Math.Round(fontSize * 0.22)));
}
