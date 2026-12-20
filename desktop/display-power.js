// Watches GNOME Mutter's org.gnome.Mutter.DisplayConfig PowerSaveMode property
// so XWayland windows pause redraws and animations while monitors are off.
// Stays cleanly inactive (suspended = false) on desktops without DisplayConfig.

import Gio from 'gi://Gio';

const DISPLAY_BUS_NAME = 'org.gnome.Mutter.DisplayConfig';
const DISPLAY_OBJECT_PATH = '/org/gnome/Mutter/DisplayConfig';
const DISPLAY_INTERFACE = 'org.gnome.Mutter.DisplayConfig';

export class DisplayPowerMonitor {
    constructor(connection = Gio.DBus.session) {
        this._connection = connection;
        this._powerSaveMode = 0;
        this._listeners = new Set();
        this._proxy = null;
        this._proxyPropId = 0;
        this._cancellable = null;
        this._destroyed = false;

        this._watchId = Gio.bus_watch_name_on_connection(
            this._connection,
            DISPLAY_BUS_NAME,
            Gio.BusNameWatcherFlags.NONE,
            () => this._connectProxy(),
            () => this._disconnectProxy(),
        );
    }

    get powerSaveMode() {
        return this._powerSaveMode;
    }

    get suspended() {
        return this._powerSaveMode !== 0;
    }

    /** @returns {() => void} disconnect function */
    onChanged(callback) {
        this._listeners.add(callback);
        return () => this._listeners.delete(callback);
    }

    destroy() {
        this._destroyed = true;
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        this._disconnectProxy();
        this._listeners.clear();
    }

    _connectProxy() {
        if (this._destroyed)
            return;
        this._disconnectProxy();
        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        Gio.DBusProxy.new(
            this._connection,
            Gio.DBusProxyFlags.NONE,
            null,
            DISPLAY_BUS_NAME,
            DISPLAY_OBJECT_PATH,
            DISPLAY_INTERFACE,
            cancellable,
            (_source, result) => {
                if (this._cancellable === cancellable)
                    this._cancellable = null;
                let proxy;
                try {
                    proxy = Gio.DBusProxy.new_finish(result);
                } catch (error) {
                    if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        printerr(`lyrics-overlay-desktop: DisplayConfig proxy failed: ${error.message}`);
                    return;
                }
                if (this._destroyed)
                    return;
                this._proxy = proxy;
                this._proxyPropId = proxy.connect('g-properties-changed', (_p, changed) => {
                    const props = changed.recursiveUnpack();
                    if (Object.hasOwn(props, 'PowerSaveMode'))
                        this._setPowerSaveMode(props.PowerSaveMode);
                });
                const initial = proxy.get_cached_property('PowerSaveMode');
                if (initial)
                    this._setPowerSaveMode(initial.recursiveUnpack());
            },
        );
    }

    _disconnectProxy() {
        if (this._cancellable) {
            this._cancellable.cancel();
            this._cancellable = null;
        }
        if (this._proxy && this._proxyPropId) {
            this._proxy.disconnect(this._proxyPropId);
            this._proxyPropId = 0;
        }
        this._proxy = null;
        this._setPowerSaveMode(0);
    }

    _setPowerSaveMode(rawMode) {
        if (!Number.isInteger(rawMode))
            throw new TypeError(`lyrics-overlay-desktop: PowerSaveMode must be an integer, got ${typeof rawMode}`);
        if (rawMode === this._powerSaveMode)
            return;
        const wasSuspended = this.suspended;
        this._powerSaveMode = rawMode;
        if (this.suspended !== wasSuspended) {
            for (const listener of [...this._listeners])
                listener(this.suspended, this._powerSaveMode);
        }
    }
}
