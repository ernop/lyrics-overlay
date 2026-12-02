using System.IO;
using System.Net.Http;
using System.Text;
using System.Text.Json;

namespace LyricsOverlayDesktop;

public sealed record LyricLinePayload(string Text, string Key);

public sealed record ServiceStatePayload(
    bool Active,
    bool Sounding,
    string Lyrics,
    string GenerationStatus,
    string GenerationStage,
    string GenerationMessage,
    bool GenerationPreviewing);

public sealed record BrowserCommandResult(bool Ok, string WindowTitle, string Error);

public sealed class OverlaySettings
{
    public bool OverlayEnabled { get; init; }
    public double FontSize { get; init; } = 48;
    public string FontFamily { get; init; } = "";
    public bool FontBold { get; init; } = true;
    public bool FontItalic { get; init; }
    public int LyricMaxLines { get; init; }
    public string TextColor { get; init; } = "white";
    public string TextCustomColor { get; init; } = "";
    public string TextBorder { get; init; } = "triple";
    public bool TextBorderCloud { get; init; }
    public string[] BorderColors { get; init; } = ["", "", "", ""];
    public double[] BorderWidths { get; init; } = [0, 0, 0, 0];
    public string TextBackdrop { get; init; } = "none";
    public string TextBackdropColor { get; init; } = "#000000";
    public double TextBackdropOpacity { get; init; } = 0.65;
    public string TextAlign { get; init; } = "center";
    public string Transition { get; init; } = "fade-in";
    public FractionalBox Box { get; init; } = new(0.5, 0.75, 0.6, 0.14);
    public int BoxMonitor { get; init; } = -1;
    public string PitchDock { get; init; } = "below";
    public bool PitchEnabled { get; init; }

    public static OverlaySettings FromJson(JsonElement root)
    {
        static bool GetBool(JsonElement e, string k, bool def) =>
            e.TryGetProperty(k, out var v) && (v.ValueKind == JsonValueKind.True || v.ValueKind == JsonValueKind.False) ? v.GetBoolean() : def;
        static double GetDouble(JsonElement e, string k, double def) =>
            e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetDouble() : def;
        static int GetInt(JsonElement e, string k, int def) =>
            e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.Number ? v.GetInt32() : def;
        static string GetString(JsonElement e, string k, string def) =>
            e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? def : def;

        var box = new FractionalBox(0.5, 0.75, 0.6, 0.14);
        if (root.TryGetProperty("box", out var b) && b.ValueKind == JsonValueKind.Object)
        {
            box = new FractionalBox(
                GetDouble(b, "cx", 0.5),
                GetDouble(b, "cy", 0.75),
                GetDouble(b, "width", 0.6),
                GetDouble(b, "height", 0.14));
        }

        return new OverlaySettings
        {
            OverlayEnabled = GetBool(root, "overlay-enabled", false),
            FontSize = GetDouble(root, "font-size", 48),
            FontFamily = GetString(root, "font-family", ""),
            FontBold = GetBool(root, "font-bold", true),
            FontItalic = GetBool(root, "font-italic", false),
            LyricMaxLines = GetInt(root, "lyric-max-lines", 0),
            TextColor = GetString(root, "text-color", "white"),
            TextCustomColor = GetString(root, "text-custom-color", ""),
            TextBorder = GetString(root, "text-border", "triple"),
            TextBorderCloud = GetBool(root, "text-border-cloud", false),
            BorderColors =
            [
                GetString(root, "text-border-1-color", ""),
                GetString(root, "text-border-2-color", ""),
                GetString(root, "text-border-3-color", ""),
                GetString(root, "text-border-4-color", ""),
            ],
            BorderWidths =
            [
                GetDouble(root, "text-border-1-width", 0),
                GetDouble(root, "text-border-2-width", 0),
                GetDouble(root, "text-border-3-width", 0),
                GetDouble(root, "text-border-4-width", 0),
            ],
            TextBackdrop = GetString(root, "text-backdrop", "none"),
            TextBackdropColor = GetString(root, "text-backdrop-color", "#000000"),
            TextBackdropOpacity = GetDouble(root, "text-backdrop-opacity", 0.65),
            TextAlign = GetString(root, "text-align", "center"),
            Transition = GetString(root, "transition", "fade-in"),
            Box = box,
            BoxMonitor = GetInt(root, "box-monitor", -1),
            PitchDock = GetString(root, "pitch-dock", "below"),
            PitchEnabled = GetBool(root, "pitch-enabled", false),
        };
    }
}

public sealed class ServiceClient : IDisposable
{
    private readonly string _baseUrl;
    private readonly HttpClient _http;
    private readonly HttpClient _streamHttp;
    private readonly CancellationTokenSource _cts = new();

    public event Action<ServiceStatePayload, LyricLinePayload, OverlaySettings>? Initialized;
    public event Action<ServiceStatePayload>? StateChanged;
    public event Action<LyricLinePayload>? LineChanged;
    public event Action<OverlaySettings>? SettingsChanged;
    public event Action? Connected;
    public event Action? Disconnected;

    public ServiceClient(int port)
    {
        _baseUrl = $"http://127.0.0.1:{port}";
        _http = new HttpClient { Timeout = TimeSpan.FromSeconds(5) };
        _streamHttp = new HttpClient { Timeout = Timeout.InfiniteTimeSpan };
    }

    public void Start() => _ = Task.Run(() => RunEventLoopAsync(_cts.Token));

    public async Task PushMonitorsAsync(IReadOnlyList<MonitorInfo> monitors)
    {
        var payload = new
        {
            monitors = monitors.Select(m => new
            {
                x = Math.Round(m.X),
                y = Math.Round(m.Y),
                width = Math.Round(m.Width),
                height = Math.Round(m.Height),
                scale = m.Scale,
                primary = m.Primary,
            }).ToArray(),
        };
        await PostDesktopJsonAsync("/api/desktop/monitors", payload);
    }

    public async Task PushFontsAsync(IReadOnlyList<string> families)
    {
        await PostDesktopJsonAsync("/api/desktop/fonts", new { families });
    }

    public async Task UpdateSettingsAsync(Dictionary<string, object> changes)
    {
        await PostDesktopJsonAsync("/api/desktop/settings", new { changes });
    }

    public async Task<BrowserCommandResult> FocusSongAsync() =>
        await PostBrowserCommandAsync("/api/desktop/focus-song");

    public async Task<BrowserCommandResult> OpenSettingsAsync() =>
        await PostBrowserCommandAsync("/api/desktop/open-settings");

    private async Task<BrowserCommandResult> PostBrowserCommandAsync(string endpoint)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, _baseUrl + endpoint);
            req.Headers.Add("X-Lyrics-Desktop", "1");
            req.Content = new StringContent("{}", Encoding.UTF8, "application/json");
            using var res = await _http.SendAsync(req, _cts.Token);
            var body = await res.Content.ReadAsStringAsync(_cts.Token);
            using var doc = JsonDocument.Parse(body);
            var root = doc.RootElement;
            var ok = root.TryGetProperty("ok", out var okEl) && okEl.ValueKind == JsonValueKind.True;
            var title = root.TryGetProperty("windowTitle", out var tEl) && tEl.ValueKind == JsonValueKind.String ? tEl.GetString() ?? "" : "";
            var error = root.TryGetProperty("error", out var eEl) && eEl.ValueKind == JsonValueKind.String ? eEl.GetString() ?? "" : "";
            return new BrowserCommandResult(ok, title, error);
        }
        catch (Exception ex)
        {
            return new BrowserCommandResult(false, "", ex.Message);
        }
    }

    private async Task PostDesktopJsonAsync(string endpoint, object payload)
    {
        try
        {
            using var req = new HttpRequestMessage(HttpMethod.Post, _baseUrl + endpoint);
            req.Headers.Add("X-Lyrics-Desktop", "1");
            req.Content = new StringContent(JsonSerializer.Serialize(payload), Encoding.UTF8, "application/json");
            using var res = await _http.SendAsync(req, _cts.Token);
        }
        catch
        {
            // Service reconnect loop handles transient outages cleanly.
        }
    }

    private async Task RunEventLoopAsync(CancellationToken ct)
    {
        var backoffMs = 500;
        while (!ct.IsCancellationRequested)
        {
            try
            {
                using var req = new HttpRequestMessage(HttpMethod.Get, _baseUrl + "/api/desktop/events");
                req.Headers.Add("X-Lyrics-Desktop", "1");
                using var res = await _streamHttp.SendAsync(req, HttpCompletionOption.ResponseHeadersRead, ct);
                res.EnsureSuccessStatusCode();
                backoffMs = 500;
                Connected?.Invoke();

                await using var stream = await res.Content.ReadAsStreamAsync(ct);
                using var reader = new StreamReader(stream, Encoding.UTF8);
                string? currentEvent = null;
                var dataBuilder = new StringBuilder();
                while (!ct.IsCancellationRequested)
                {
                    var line = await reader.ReadLineAsync(ct);
                    if (line is null)
                        break;
                    if (line.Length == 0)
                    {
                        if (currentEvent is not null && dataBuilder.Length > 0)
                            DispatchEvent(currentEvent, dataBuilder.ToString());
                        currentEvent = null;
                        dataBuilder.Clear();
                        continue;
                    }
                    if (line.StartsWith(':'))
                        continue;
                    if (line.StartsWith("event:", StringComparison.Ordinal))
                        currentEvent = line[6..].Trim();
                    else if (line.StartsWith("data:", StringComparison.Ordinal))
                    {
                        if (dataBuilder.Length > 0)
                            dataBuilder.Append('\n');
                        dataBuilder.Append(line[5..].TrimStart());
                    }
                }
            }
            catch (OperationCanceledException)
            {
                break;
            }
            catch
            {
                // Retry with bounded backoff until service answers.
            }

            Disconnected?.Invoke();
            try
            {
                await Task.Delay(backoffMs, ct);
            }
            catch (OperationCanceledException)
            {
                break;
            }
            backoffMs = Math.Min(3000, backoffMs + 500);
        }
    }

    private void DispatchEvent(string eventName, string json)
    {
        using var doc = JsonDocument.Parse(json);
        var root = doc.RootElement;
        switch (eventName)
        {
            case "init":
                Initialized?.Invoke(
                    ParseState(root.GetProperty("state")),
                    ParseLine(root.GetProperty("line")),
                    OverlaySettings.FromJson(root.GetProperty("settings")));
                break;
            case "state":
                StateChanged?.Invoke(ParseState(root));
                break;
            case "line":
                LineChanged?.Invoke(ParseLine(root));
                break;
            case "settings":
                SettingsChanged?.Invoke(OverlaySettings.FromJson(root));
                break;
        }
    }

    private static LyricLinePayload ParseLine(JsonElement el)
    {
        var text = el.TryGetProperty("text", out var t) && t.ValueKind == JsonValueKind.String ? t.GetString() ?? "" : "";
        var key = el.TryGetProperty("key", out var k) && k.ValueKind == JsonValueKind.String ? k.GetString() ?? "none" : "none";
        return new LyricLinePayload(text, key);
    }

    private static ServiceStatePayload ParseState(JsonElement el)
    {
        static bool GetBool(JsonElement e, string k) => e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.True;
        static string GetStr(JsonElement e, string k) => e.TryGetProperty(k, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() ?? "" : "";

        var genStatus = "";
        var genStage = "";
        var genMsg = "";
        var genPreview = false;
        if (el.TryGetProperty("generation", out var g) && g.ValueKind == JsonValueKind.Object)
        {
            genStatus = GetStr(g, "status");
            genStage = GetStr(g, "stage");
            genMsg = GetStr(g, "message");
            genPreview = GetBool(g, "previewing");
        }
        return new ServiceStatePayload(
            GetBool(el, "active"),
            GetBool(el, "sounding"),
            GetStr(el, "lyrics"),
            genStatus,
            genStage,
            genMsg,
            genPreview);
    }

    public void Dispose()
    {
        _cts.Cancel();
        _http.Dispose();
        _streamHttp.Dispose();
        _cts.Dispose();
    }
}
