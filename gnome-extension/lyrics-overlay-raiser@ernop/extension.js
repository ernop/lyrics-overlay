// GNOME Shell companion for lyrics-overlay-desktop:
// - Raises the matching Firefox window inside the compositor over Wayland
//   (RaiseWindow), where external clients cannot bypass focus-stealing rules.
// - Hosts the native PanelMenu.Button status indicator at the front of
//   centerBox (index 0) when driven by lyrics-overlay-desktop over D-Bus,
//   recoloring symbolic icons automatically and preventing overlap with bar widgets.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Meta from 'gi://Meta';
import St from 'gi://St';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import {Extension} from 'resource:///org/gnome/shell/extensions/extension.js';

const BUS_NAME = 'net.fuseki.LyricsOverlayRaiser';
const OBJECT_PATH = '/net/fuseki/LyricsOverlayRaiser';
const INDICATOR_ROLE = 'lyrics-overlay-indicator';
const IFACE_XML = `<node>
  <interface name="net.fuseki.LyricsOverlayRaiser1">
    <method name="RaiseWindow">
      <arg type="s" direction="in" name="title"/>
      <arg type="s" direction="out" name="result"/>
    </method>
    <method name="SetTrayState">
      <arg type="b" direction="in" name="visible"/>
      <arg type="b" direction="in" name="enabled"/>
      <arg type="s" direction="out" name="state"/>
    </method>
    <method name="GetTrayState">
      <arg type="s" direction="out" name="state"/>
    </method>
    <signal name="TrayAction">
      <arg type="s" name="action"/>
    </signal>
  </interface>
</node>`;

// The browser can retitle its window a moment after tabs.update() resolves.
const RETITLE_WAIT_MS = 1000;
const FIREFOX_SUFFIX = / [\u2014-] Mozilla Firefox$/u;

function reply(invocation, value) {
    invocation.return_value(new GLib.Variant('(s)', [JSON.stringify(value)]));
}

function normalWindows() {
    return global.display.list_all_windows().filter(
        window => !window.is_skip_taskbar() && window.get_window_type() === Meta.WindowType.NORMAL,
    );
}

function isFirefoxWindow(window) {
    const wmClass = window.get_wm_class() ?? '';
    const wmInstance = window.get_wm_class_instance() ?? '';
    return /firefox/iu.test(wmClass) || /firefox/iu.test(wmInstance);
}

function matchByTitle(title) {
    const windows = normalWindows();
    const exact = windows.filter(window => window.get_title() === title);
    if (exact.length > 0) {
        const exactFirefox = exact.filter(isFirefoxWindow);
        return exactFirefox.length > 0 ? exactFirefox : exact;
    }
    const stripped = title.replace(FIREFOX_SUFFIX, '');
    return windows.filter(window => isFirefoxWindow(window)
        && (window.get_title() ?? '').replace(FIREFOX_SUFFIX, '') === stripped);
}

function pickMostRecent(windows) {
    const stacked = global.display.sort_windows_by_stacking(windows);
    let chosen = stacked[stacked.length - 1];
    let bestTime = chosen.get_user_time();
    for (const window of stacked) {
        const userTime = window.get_user_time();
        if (userTime > bestTime) {
            bestTime = userTime;
            chosen = window;
        }
    }
    return chosen;
}

function raiseFallbackFirefox() {
    const windows = normalWindows().filter(isFirefoxWindow);
    if (windows.length === 0)
        return {ok: false, reason: 'not-found'};
    if (windows.length === 1) {
        Main.activateWindow(windows[0]);
        return {ok: true, matched: 'firefox-single'};
    }
    Main.activateWindow(pickMostRecent(windows));
    console.log('lyrics-overlay-raiser: no window title reported; raised most recent Firefox window');
    return {ok: true, matched: 'firefox-mru'};
}

export default class LyricsOverlayRaiserExtension extends Extension {
    enable() {
        if (this._exported || this._nameOwnerId || this._pending || this._indicator)
            this.disable();
        try {
            this._pending = null;
            this._trayVisible = false;
            this._trayEnabled = false;
            this._trayClientSender = '';
            this._trayClientWatchId = 0;

            this._icons = {
                on: Gio.FileIcon.new(this.dir.get_child('lyrics-on-symbolic.svg')),
                off: Gio.FileIcon.new(this.dir.get_child('lyrics-off-symbolic.svg')),
            };

            Main.panel.statusArea[INDICATOR_ROLE]?.destroy();
            this._indicator = new PanelMenu.Button(0.0, 'Lyrics overlay', true);
            this._indicator.accessible_name = 'Lyrics overlay';
            this._icon = new St.Icon({
                gicon: this._icons.off,
                style_class: 'system-status-icon',
                y_align: Clutter.ActorAlign.CENTER,
            });
            this._indicator.add_child(this._icon);

            const addClick = (button, action) => {
                const gesture = new Clutter.ClickGesture({
                    required_button: button,
                    recognize_on_press: true,
                });
                gesture.connect('recognize', () => this._emitTrayAction(action));
                this._indicator.add_action(gesture);
            };
            addClick(Clutter.BUTTON_PRIMARY, 'toggle');
            addClick(Clutter.BUTTON_SECONDARY, 'focus-song');
            addClick(Clutter.BUTTON_MIDDLE, 'open-settings');

            Main.panel.addToStatusArea(INDICATOR_ROLE, this._indicator, 0, 'center');
            this._applyTrayState(false, false);

            this._exported = Gio.DBusExportedObject.wrapJSObject(IFACE_XML, {
                RaiseWindowAsync: (params, invocation) => this._raiseWindow(params, invocation),
                SetTrayStateAsync: (params, invocation) => this._setTrayState(params, invocation),
                GetTrayState: () => JSON.stringify(this._traySnapshot()),
            });
            this._exported.export(Gio.DBus.session, OBJECT_PATH);
            this._nameOwnerId = Gio.bus_own_name(
                Gio.BusType.SESSION,
                BUS_NAME,
                Gio.BusNameOwnerFlags.ALLOW_REPLACEMENT | Gio.BusNameOwnerFlags.REPLACE,
                null,
                () => this._emitTrayAction('ready'),
                null,
            );
        } catch (error) {
            this.disable();
            throw error;
        }
    }

    disable() {
        this._cancelPending('disabled');
        this._unwatchTrayClient();
        if (this._indicator) {
            this._indicator.destroy();
            this._indicator = null;
        }
        Main.panel.statusArea[INDICATOR_ROLE]?.destroy();
        this._icon = null;
        this._icons = null;
        this._trayVisible = false;
        this._trayEnabled = false;
        if (this._nameOwnerId) {
            Gio.bus_unown_name(this._nameOwnerId);
            this._nameOwnerId = 0;
        }
        if (this._exported) {
            this._exported.unexport();
            this._exported = null;
        }
    }

    _unwatchTrayClient() {
        if (this._trayClientWatchId) {
            Gio.bus_unwatch_name(this._trayClientWatchId);
            this._trayClientWatchId = 0;
        }
        this._trayClientSender = '';
    }

    _applyTrayState(visible, enabled) {
        this._trayVisible = Boolean(visible);
        this._trayEnabled = Boolean(enabled);
        if (this._icon && this._icons)
            this._icon.gicon = this._trayEnabled ? this._icons.on : this._icons.off;
        if (this._indicator) {
            this._indicator.visible = this._trayVisible;
            if (this._indicator.container && this._indicator.container !== this._indicator)
                this._indicator.container.visible = this._trayVisible;
        }
    }

    _traySnapshot() {
        if (!this._indicator || !this._trayVisible)
            return {visible: false, enabled: Boolean(this._trayEnabled), box: null};
        const target = this._indicator.container ?? this._indicator;
        const [x, y] = target.get_transformed_position();
        const [width, height] = target.get_transformed_size();
        return {
            visible: true,
            enabled: Boolean(this._trayEnabled),
            box: width > 0 && height > 0 ? {x, y, width, height} : null,
        };
    }

    _setTrayState([visible, enabled], invocation) {
        const sender = invocation.get_sender();
        if (sender && sender !== this._trayClientSender) {
            this._unwatchTrayClient();
            this._trayClientSender = sender;
            this._trayClientWatchId = Gio.bus_watch_name(
                Gio.BusType.SESSION,
                sender,
                Gio.BusNameWatcherFlags.NONE,
                null,
                () => {
                    this._unwatchTrayClient();
                    this._applyTrayState(false, false);
                },
            );
        }
        this._applyTrayState(visible, enabled);
        reply(invocation, this._traySnapshot());
    }

    _emitTrayAction(action) {
        this._exported?.emit_signal('TrayAction', new GLib.Variant('(s)', [action]));
    }

    _cancelPending(reason) {
        const pending = this._pending;
        if (!pending)
            return;
        this._pending = null;
        pending.cleanup();
        reply(pending.invocation, {ok: false, reason});
    }

    _raiseWindow([rawTitle], invocation) {
        this._cancelPending('replaced');
        const title = typeof rawTitle === 'string' ? rawTitle : '';
        if (!title) {
            reply(invocation, raiseFallbackFirefox());
            return;
        }

        const tryResolve = () => {
            const matches = matchByTitle(title);
            if (matches.length === 1) {
                Main.activateWindow(matches[0]);
                return {ok: true, matched: 'title'};
            }
            if (matches.length > 1) {
                Main.activateWindow(pickMostRecent(matches));
                console.log(`lyrics-overlay-raiser: ${matches.length} windows match "${title}"; raised most recent`);
                return {ok: true, matched: 'title-mru'};
            }
            return null;
        };

        const immediate = tryResolve();
        if (immediate) {
            reply(invocation, immediate);
            return;
        }

        const watched = new Set();
        let timeoutId = 0;
        const token = {};
        const cleanup = () => {
            if (timeoutId) {
                GLib.source_remove(timeoutId);
                timeoutId = 0;
            }
            global.display.disconnectObject(token);
            for (const window of watched)
                window.disconnectObject(token);
            watched.clear();
        };
        const finish = result => {
            if (this._pending?.token !== token)
                return;
            this._pending = null;
            cleanup();
            reply(invocation, result);
        };
        const watchWindow = window => {
            if (watched.has(window) || window.is_skip_taskbar() || window.get_window_type() !== Meta.WindowType.NORMAL)
                return;
            watched.add(window);
            window.connectObject('notify::title', () => {
                const resolved = tryResolve();
                if (resolved)
                    finish(resolved);
            }, token);
        };

        this._pending = {token, invocation, cleanup};
        for (const window of normalWindows())
            watchWindow(window);
        global.display.connectObject('window-created', (_display, window) => {
            watchWindow(window);
            const resolved = tryResolve();
            if (resolved)
                finish(resolved);
        }, token);
        timeoutId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, RETITLE_WAIT_MS, () => {
            timeoutId = 0;
            console.log(`lyrics-overlay-raiser: no window is titled "${title}"`);
            finish({ok: false, reason: 'not-found'});
            return GLib.SOURCE_REMOVE;
        });
    }
}
