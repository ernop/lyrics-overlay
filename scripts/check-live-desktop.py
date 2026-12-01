#!/usr/bin/env python3
"""Reports whether the tray indicator and the lyric line are drawn on the
live desktop. Read-only: nothing is shown, clicked or captured, and no lyric
text is printed. Queries the XWayland desktop frontend's D-Bus status method
(net.fuseki.LyricsOverlayDesktop). Exits 1 when the frontend is unreachable or
the service has a song but no indicator is visible."""

import json
import sys
import urllib.request

import gi

gi.require_version('Gio', '2.0')
from gi.repository import Gio  # noqa: E402

STATE_URL = 'http://127.0.0.1:8792/api/state'
DESKTOP_BUS = 'net.fuseki.LyricsOverlayDesktop'
DESKTOP_PATH = '/net/fuseki/LyricsOverlayDesktop'
DESKTOP_IFACE = 'net.fuseki.LyricsOverlayDesktop1'


def query_standalone_desktop():
    bus = Gio.bus_get_sync(Gio.BusType.SESSION, None)
    try:
        result = bus.call_sync(
            DESKTOP_BUS,
            DESKTOP_PATH,
            DESKTOP_IFACE,
            'GetStatus',
            None,
            None,
            Gio.DBusCallFlags.NO_AUTO_START,
            2000,
            None,
        )
    except Exception:
        return None
    return json.loads(result.unpack()[0])


def describe_box(label, visible, box):
    if not visible or not box:
        return f'{label}: not drawn'
    return (f"{label}: drawn at x={round(box['x'])} y={round(box['y'])}, "
            f"{round(box['width'])}x{round(box['height'])}")


def main():
    with urllib.request.urlopen(STATE_URL, timeout=5) as response:
        state = json.load(response)['state']
    song = 'a song is playing' if state['active'] else 'no song'
    print(f"service: {song}, lyrics {state.get('lyrics')}")

    status = query_standalone_desktop()
    if status is None:
        print('lyrics-overlay-desktop is not running on session D-Bus.', file=sys.stderr)
        return 1

    print(f"frontend: standalone XWayland desktop (tray-mode={status['trayMode']}, "
          f"monitors={status['monitorCount']})")
    print(describe_box('tray button', status['trayButtonVisible'], status['trayButtonBox']))
    print(f"tray SNI: {'registered' if status['traySniActive'] else 'inactive'} "
          f"(watcher {'present' if status['traySniWatcher'] else 'absent'})")
    raiser = status.get('windowRaiserActive')
    if raiser is not None:
        print(f"window raiser: {'active (GNOME Shell)' if raiser else 'inactive (log out and back in if just installed, or non-GNOME)'}")
    print(describe_box('lyric line', status['lyricVisible'], status['lyricBox']))
    if status['lyricVisible'] and status['inkBox']:
        ink = status['inkBox']
        print(f"lyric ink hit-box (local): x={round(ink['x'])} y={round(ink['y'])}, "
              f"{round(ink['width'])}x{round(ink['height'])}")
    print(describe_box('pitch panel', status['pitchVisible'], status['pitchBox']))

    if state['active'] and not status['trayButtonVisible'] and not status['traySniActive']:
        print('The service has a song but neither tray button nor StatusNotifierItem is active.',
              file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
