using System.Diagnostics;
using System.IO;
using System.Text.Json;
using System.Windows;
using System.Windows.Forms;
using System.Windows.Media;
using Microsoft.Win32;
using WpfApplication = System.Windows.Application;

namespace LyricsOverlayDesktop;

public partial class App : WpfApplication
{
    private const string MutexName = "Local\\LyricsOverlayDesktop";

    private Mutex? _instanceMutex;
    private ServiceClient? _client;
    private LyricOverlayWindow? _window;
    private NotifyIcon? _tray;
    private System.Drawing.Icon? _iconEnabled;
    private System.Drawing.Icon? _iconDisabled;

    private int _port = 8792;
    private OverlaySettings _settings = new();
    private ServiceStatePayload _state = new(false, false, "none", "", "", "", false);

    protected override void OnStartup(StartupEventArgs e)
    {
        base.OnStartup(e);

        _instanceMutex = new Mutex(true, MutexName, out var createdNew);
        if (!createdNew)
        {
            Shutdown(0);
            return;
        }

        _port = ResolvePort(e.Args);
        _iconEnabled = Win32Interop.CreateTrayIcon(true);
        _iconDisabled = Win32Interop.CreateTrayIcon(false);

        _tray = new NotifyIcon
        {
            Icon = _iconDisabled,
            Text = "Lyrics overlay",
            Visible = false,
        };
        _tray.MouseUp += (_, args) =>
        {
            if (args.Button == MouseButtons.Left)
                Dispatcher.BeginInvoke(ToggleOverlayEnabled);
            else if (args.Button == MouseButtons.Right)
                Dispatcher.BeginInvoke(OpenSettingsAsync);
        };

        _window = new LyricOverlayWindow(
            FocusSongAsync,
            OpenSettingsAsync,
            SaveSettingsAsync,
            Win32Interop.GetOrderedMonitors);

        _client = new ServiceClient(_port);
        _client.Connected += () => Dispatcher.BeginInvoke(PushDesktopMetadataAsync);
        _client.Disconnected += () => Dispatcher.BeginInvoke(HandleDisconnected);
        _client.Initialized += (state, line, settings) => Dispatcher.BeginInvoke(() =>
        {
            _settings = settings;
            _state = state;
            _window.ApplySettings(settings);
            _window.SetLine(line);
            ApplyStateAndTray();
        });
        _client.StateChanged += state => Dispatcher.BeginInvoke(() =>
        {
            _state = state;
            ApplyStateAndTray();
        });
        _client.LineChanged += line => Dispatcher.BeginInvoke(() => _window.SetLine(line));
        _client.SettingsChanged += settings => Dispatcher.BeginInvoke(() =>
        {
            _settings = settings;
            _window.ApplySettings(settings);
            ApplyStateAndTray();
        });

        SystemEvents.DisplaySettingsChanged += OnDisplaySettingsChanged;
        _client.Start();
    }

    protected override void OnExit(ExitEventArgs e)
    {
        SystemEvents.DisplaySettingsChanged -= OnDisplaySettingsChanged;
        _client?.Dispose();
        if (_tray is not null)
        {
            _tray.Visible = false;
            _tray.Dispose();
        }
        _iconEnabled?.Dispose();
        _iconDisabled?.Dispose();
        _window?.Close();
        _instanceMutex?.ReleaseMutex();
        _instanceMutex?.Dispose();
        base.OnExit(e);
    }

    private void OnDisplaySettingsChanged(object? sender, EventArgs e)
    {
        Dispatcher.BeginInvoke(() =>
        {
            _window?.RefreshMonitors();
            _ = PushDesktopMetadataAsync();
        });
    }

    private async Task PushDesktopMetadataAsync()
    {
        if (_client is null)
            return;
        var monitors = Win32Interop.GetOrderedMonitors();
        var families = Fonts.SystemFontFamilies
            .Select(f => f.Source)
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(name => name, StringComparer.OrdinalIgnoreCase)
            .ToArray();
        await _client.PushMonitorsAsync(monitors);
        await _client.PushFontsAsync(families);
    }

    private void HandleDisconnected()
    {
        _state = new ServiceStatePayload(false, false, "none", "", "", "", false);
        _window?.SetShown(false);
        if (_tray is not null)
            _tray.Visible = false;
    }

    private void ApplyStateAndTray()
    {
        if (_tray is not null)
        {
            _tray.Icon = _settings.OverlayEnabled ? _iconEnabled : _iconDisabled;
            _tray.Text = _settings.OverlayEnabled ? "Lyrics overlay (on)" : "Lyrics overlay (off)";
            _tray.Visible = _state.Active;
        }
        if (_window is null)
            return;

        var statusText = "";
        if (_state.Lyrics == "generating" && !_state.GenerationPreviewing && !string.IsNullOrWhiteSpace(_state.GenerationMessage))
            statusText = _state.GenerationMessage;

        _window.SetStatus(statusText);
        _window.SetShown(_state.Active && _settings.OverlayEnabled);
    }

    private void ToggleOverlayEnabled()
    {
        _ = SaveSettingsAsync(new Dictionary<string, object> { ["overlay-enabled"] = !_settings.OverlayEnabled });
    }

    private async Task SaveSettingsAsync(Dictionary<string, object> changes)
    {
        if (_client is not null)
            await _client.UpdateSettingsAsync(changes);
    }

    private async Task FocusSongAsync()
    {
        if (_client is null)
            return;
        var result = await _client.FocusSongAsync();
        if (result.Ok)
            Win32Interop.RaiseFirefoxWindow(result.WindowTitle);
    }

    private async Task OpenSettingsAsync()
    {
        var settingsUrl = $"http://localhost:{_port}/settings";
        if (_client is not null)
        {
            var result = await _client.OpenSettingsAsync();
            if (result.Ok)
            {
                Win32Interop.RaiseFirefoxWindow(result.WindowTitle);
                return;
            }
            var reason = string.IsNullOrWhiteSpace(result.Error) ? "browser add-on did not answer" : result.Error;
            _tray?.ShowBalloonTip(4000, "Lyrics overlay", $"Could not open {settingsUrl}: {reason}", ToolTipIcon.Warning);
            return;
        }
        _tray?.ShowBalloonTip(4000, "Lyrics overlay", $"Service unavailable ({settingsUrl})", ToolTipIcon.Warning);
    }

    private static int ResolvePort(string[] args)
    {
        for (var i = 0; i < args.Length - 1; i++)
        {
            if (args[i] == "--port" && int.TryParse(args[i + 1], out var cliPort) && cliPort > 0)
                return cliPort;
        }
        // Look for settings.json in repository root above the executable.
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        for (var depth = 0; depth < 6 && dir is not null; depth++, dir = dir.Parent)
        {
            var candidate = Path.Combine(dir.FullName, "settings.json");
            if (!File.Exists(candidate))
                continue;
            try
            {
                using var doc = JsonDocument.Parse(File.ReadAllText(candidate));
                if (doc.RootElement.TryGetProperty("port", out var p) && p.TryGetInt32(out var port) && port > 0)
                    return port;
            }
            catch
            {
                // Ignore malformed settings.json and fall back to default port.
            }
        }
        return 8792;
    }
}
