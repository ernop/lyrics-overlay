# Lyrics overlay: architecture

How the lyrics overlay is built: its three parts, the contracts between
them, and the facts about YouTube's pages they rely on. What it must do and
why: [product.md](product.md). Install, test and release:
[operations.md](operations.md). Agent entry point: [../AGENTS.md](../AGENTS.md).

## Parts and data flow

```
Firefox tab (YouTube)                         Standalone desktop frontend
  firefox/content.js                            desktop/ (gjs GTK3/XWayland,
    reads the player, page data        D-Bus      lyrics-overlay-desktop.service)
  firefox/background.js            <---------->   lyric-window, pitch-window,
    POST http://lyrics.localhost:8792  net.fuseki.  score-window, tray-sni, panel icon
          |                          LyricsOverlay      ^          ^
          v                                             |          | GSettings
  service/ (gjs, systemd user unit lyrics-overlay.service)         | (look, pitch panel)
    http.js -> report-schema.js -> core.js -> dbus.js              |
          |                        |  ingest.js (Stage 1: sources, vocal-lyric fusion, per-song edit patches)
          |                        |  analyzer.js (Stage 2: unified analysis status & multi-voice projection)
          |                        |  lrclib.js (LRCLIB, budgeted, cached)
          |                        |  lyric-generator.js -> generate-lyrics.py (optional local Whisper timing)
          |                        |  score-generator.js -> generate-score.py (vocal sep, beats, chords, GAME + CQT multi-voice melody, vocal Whisper)
          |                        |  furigana.js -> furigana.py (offline SudachiPy Japanese furigana worker)
          |                        |  store.js (~/.local/state/lyrics-overlay)
          |                        |  pitch-capture.js (PipeWire, on request; echo-cancel.js, microphones.js)
          |                        |  song-key.js (what the computer plays, while a detected scale shows)
          |                        |  archive-sync.js -> ytarchive.js (when ytarchiveUrl is set)
          |  browser-commands.js (desktop -> extension: select the song's tab, show the settings tab)
          |  GET /api/score/midi -> shared/score-midi.js (SMF Type-1 multi-track MIDI export)
          |  GET /api/lead-sheet -> shared/lead-sheet-producer.js (any stored song's canonical sheet, L1/L2/L3)
          |  POST /api/song-by-name/find, /sheet -> core.findSongByName / makeSheetByName (a song by name)
          |  settings-page/ (http://localhost:8792/settings) -> settings-store.js -> GSettings
```

- **Firefox extension** (`firefox/`, Manifest V3). The content script reads
  the YouTube player and page data and sends reports through the background
  script, which adds the tab id and posts them to the service. A content
  script's own fetch would carry the page's Origin, so posting happens only
  in the background script (Origin `moz-extension://<id>`). The background
  script also keeps the command request open and carries out commands. It
  addresses the service as `http://lyrics.localhost:8792`: `*.localhost`
  is always this machine, and the host permission an install granted for
  that name survives updates (product.md, "Local service").
  `settings-access.js` names the settings page and the access needed to
  find its tab; `grant.html` is the add-on's own page that asks for it.
  The manifest's `update_url` is the newest GitHub release's
  `updates.json`, which `scripts/update-manifest.mjs` writes at each
  release from the signed file (its version, its address in that
  version's release, and its SHA-256); Firefox checks it daily.
- **Service** (`service/`, gjs). Owns every decision: song identity, lyric
  lookup, choice, timing, and which line shows when. It also serves the
  settings page, follows the sung pitch and hears the song's key. `core.js`
  is free of GNOME and network code and runs under node in tests.
- **Standalone desktop frontend** (`desktop/`, gjs + GTK3 on XWayland,
  systemd user unit `lyrics-overlay-desktop.service`). Forces
  `Gdk.set_allowed_backends('x11')` before `Gtk.init(null)`
  so every window has a composited 32-bit ARGB visual, exact multi-monitor
  coordinates, and `input_shape_combine_region` per-pixel click-through:
  - `lyric-window.js` (`Gtk.WindowType.TOPLEVEL`,
    `Gdk.WindowTypeHint.NOTIFICATION`, `accept_focus=true`,
    `focus_on_map=false`, `skip_taskbar`, `skip_pager`, `keep_above`,
    `stick`): renders the lyric line inside the user's max wrap width with
    `shared/text-layout.js` (tight ~2 px vertical ink trim via
    `singleLineHeight` + `normalizedLyricBox`/`commitLyricGeometry`), fades in
    composited via `cr.pushGroup()`/`cr.paintWithAlpha()`, renders the quiet
    generating status pill, and clips the X11 input shape tightly to the
    painted ink or pill (+6 px margin) so transparent space passes clicks
    through. During `Ctrl+drag` (body move or left/right edge width resize),
    incoming `setLine()` updates queue until release so the drag frame never
    pops or aborts on gaps, unsqueezed same-monitor moves never call `resize()`
    or refit text, pushing unused non-anchored space past a monitor edge
    collapses width down toward `MIN_BOX_WIDTH` via `squeezedMoveBox()` and
    live-wraps taller, `directEdgeResizedBox()` tracks edge-resize grabs directly
    to the pointer, and cross-monitor moves rescale wrap width proportionally. Because
    `NOTIFICATION` receives focus before `button-press-event`, `Ctrl+drag`
    receives synchronous `CONTROL_MASK`, `Shift`, and `Escape` even when a
    native Wayland window previously held focus. Rapid double clicks ignore
    `Gdk.EventType.TWO_BUTTON_PRESS`. Both `desktop/monitors.js` and
    `service/monitors.js` sort monitors with `orderMonitors()` so indices agree
    between desktop and settings.
  - `pitch-window.js` (same `TOPLEVEL` + `NOTIFICATION` window): paints the
    sung-pitch trace with `shared/pitch-painter.js`, docks against any side
    of the lyric or stands separate, and supports `Ctrl+drag` edge resize,
    move, dock, detach, and `Escape` cancel.
  - `tray-sni.js`: exports `org.kde.StatusNotifierItem` over session D-Bus
    (SVG icon name, ARGB32 `IconPixmap`, and `Menu: "/NO_DBUSMENU"`) as a
    fallback on non-GNOME desktops when the native GNOME Shell panel indicator
    is absent; left-click toggles `overlay-enabled`, right-click focuses or
    cycles playing tabs, middle-click opens settings.
  - `desktop-actions.js`: raises the target Firefox window after `FocusSong`,
    `CycleSong`, or `OpenSettings` by calling the GNOME Shell companion extension
    `net.fuseki.LyricsOverlayRaiser1.RaiseWindow(windowTitle)` first (passing
    the exact title reported by Firefox, bypassing Wayland focus-stealing
    prevention and selecting the right window when several Firefox windows are
    open), falling back to Firefox's MPRIS
    `org.mpris.MediaPlayer2.firefox*.Raise()` on non-GNOME desktops or when
    the helper is absent; syncs visibility/state and receives clicks for the
    native panel button (`SetTrayState`, `GetTrayState`, `TrayAction` signal);
    sends failures to `org.freedesktop.Notifications`, compiles the GSettings
    schema from `shared/schemas/`, and provides `QuietMapGuard` so managed XWayland
    windows (`score-window.js`, `score-config-panel.js`) map without stealing
    focus, without triggering GNOME Shell's `"<title>" is ready` notification,
    and without leaving `_NET_WM_STATE_DEMANDS_ATTENTION` set on the taskbar
    entry (setting `focus_on_map=false`, `accept_focus=false`,
    `skip_taskbar_hint=true`, and zeroing X11 `_NET_WM_USER_TIME` across the
    map transition, then clearing `_NET_WM_STATE_DEMANDS_ATTENTION` via
    `_NET_WM_STATE_REMOVE` after first paint before restoring `accept_focus`
    and `skip_taskbar_hint`).
  - `main.js`: single-instance session D-Bus owner
    (`net.fuseki.LyricsOverlayDesktop`, `/net/fuseki/LyricsOverlayDesktop`,
    `net.fuseki.LyricsOverlayDesktop1`: `GetStatus() -> s` returning read-only
    geometry/visibility/panel metadata with no lyric text, plus
    `PushPitchFrames(s)` and `ClearPitch()` for test harnesses); loads
    indicator SVGs from `desktop/icons/` and forwards UI interaction events to
    the service's local telemetry log (`RecordEvent`).
- **GNOME Shell companion** (`gnome-extension/lyrics-overlay-raiser@ernop`,
  GNOME 50). Minimal companion extension (`metadata.json`, `extension.js`, and
  the symbolic indicator SVGs, no GSettings schema) installed automatically
  by `scripts/install.sh` on GNOME desktops (`scripts/install-window-raiser.sh`).
  Hosts the native `PanelMenu.Button` status indicator at index `0` of
  `Main.panel._centerBox` (avoiding floating popup overlap with panel readouts
  and hiding automatically if `lyrics-overlay-desktop` exits) and owns
  `net.fuseki.LyricsOverlayRaiser` on the session bus (`RaiseWindow(s title) -> s`,
  `SetTrayState(b visible, b enabled) -> s`, `GetTrayState() -> s`, and
  `TrayAction(s action)`): `RaiseWindow` activates the
  normal window matching `title` (preferring Firefox windows when exact
  matches include non-Firefox windows, matching stripped
  ` — Mozilla Firefox` suffixes against Firefox windows, waiting up to 1 s
  for `notify::title` / `window-created`, and raising the most recently
  active matching window when multiple windows share the title); when `title`
  is empty, activates the single or most recently active Firefox window. `enable()` and `disable()` are
  idempotent and reply to any in-flight D-Bus invocation before tearing down.
- **Shared modules and schema** (`shared/`): display settings live in
  `shared/schemas/org.gnome.shell.extensions.lyrics-overlay.gschema.xml`
  (compiled at runtime by both `service/` and `desktop/`). Modules hold lyric parsing and display timing,
  monotone word-to-lyric alignment and hallucination-filtered transcription
  LRC building (`lyric-align.js`), identity derivation and candidate
  ranking, the request budget, overlay geometry (`overlay-geometry.js`:
  clamping, placement presets, edge zones, magnetic snapping,
  `squeezedMoveBox`, `directEdgeResizedBox`, `verticalAnchorFor`,
  `expandedRenderBox`, `borderSpec`, `backdropMetrics`), Cairo/Pango lyric fitting and multi-layer border/cloud
  painting (`text-layout.js`: constant font size, font-normalized word
  spaces via `normalizedSpaceScale`, x-height word bridge, stepped solid
  rings, 3-pass separable A8 Gaussian backing cloud, Japanese furigana ruby
  layout positioned via `Pango.Layout.index_to_pos()` and painted
  layer-by-layer with proportional borders, cached masks and
  metrics), Cairo/Pango pitch panel painting (`pitch-painter.js`),
  session D-Bus client (`service-client.js`), voice-wei's pitch detector,
  the key detector (`key-detect.js`), what the pitch panel shows when
  (`pitch-layout.js`: its clock, which lines carry names, the note the
  readout holds), scales and note spelling (`scales.js`), the D-Bus
  interface (`dbus-interface.js`, one definition for service and frontends),
  the lyric status wording (`lyrics-status.js`), rough vocal sheet music
  layout and Cairo engraving (`score-layout.js`, `score-painter.js`), and
  the letter colors with
  automatic WCAG contrast rings and custom hex parsing (`text-ink.js`). The
  settings page imports `lyrics-status.js`, `scales.js`, `text-ink.js`,
  `overlay-geometry.js`, `pitch-layout.js` and `score-layout.js` as the
  service serves them.

## The report contract

`POST /api/report` with `{tabId, addonVersion, sampledAt, heartbeatMs,
media, metadata?, next?}`, checked field by field in
`service/report-schema.js`:

- `addonVersion`: the add-on's manifest version, added by its background
  script. Add-ons before 1.3.0 send none, which the schema records as
  `null`. `service/addon-version.js` keeps the last one heard and sets it
  against the version in the checkout's `firefox/manifest.json`; `GET
  /api/state` carries the result as `addon`: `{status, current}` while
  the status is `unheard` (nothing reported since the service started)
  or `unnamed` (the last report named no version), and
  `{status, version, current}` when it is `current`, `older` or `newer`.

- `media`: the main video's state at `sampledAt` (currentTime, duration,
  paused, ended, stalled, playbackRate, muted, volume, adShowing, videoId).
- `heartbeatMs`: the page's promise. While the video is neither paused nor
  ended the page sends another report within this many ms (5000), stalls and
  ads included; while paused or ended it is `null` and the next report waits
  for a change. The service drops a tab that misses three promised reports,
  exactly as if it had closed (`MISSED_HEARTBEATS` in `core.js`), so the
  lyric clock never runs on unreported. A report starts the tab afresh.
- `metadata`: every report carries it (except during ads), so a restarted
  service or a dropped tab recovers from one report.
- `next`: the upcoming video, when the page knows it.

`POST /api/gone {tabId}` ends a tab at once (tab closed, page hidden).
Reports are snapshots: nothing is retried, the next event sends a fresh one.

HTTP guards (`service/http.js`), as for any login-free local server: the
Host must be `127.0.0.1:<port>`, `localhost:<port>`,
`lyrics.localhost:<port>` or the `hostname` setting (403 otherwise), so a
web page cannot reach the service through a name it controls; a POST needs
JSON (415), and is refused (403) when its Origin is anything but
`moz-extension://`, or when it has no Origin and says
`Sec-Fetch-Site: cross-site`. The same guards cover every extension path
below.

The settings page's paths need the same Host. `GET /settings`, its
scripts (`settings.js`, `preview.js`), its stylesheet, the shared modules
it imports and the favicon are files read at start; `GET /` redirects to
`/settings`. Its sticky left column pairs the live preview (`Lyrics`,
`Pitch`, or `Screen map`) with the pinned active-song & lyric-sets deck;
its right inspector renders `Lyrics` and `Pitch` in a compact 2-column grid.
It reads `GET /api/state`, `/api/settings` (the schema and
the values, including writable `box` and `pitch-box`), `/api/fonts`,
`/api/microphones` and `/api/monitors` (logical monitor geometry from
Mutter's `DisplayConfig` D-Bus interface, falling back to `1920x1080`
when unavailable). Its POSTs (`/api/settings {changes}`,
`/api/settings/reset {keys}`, `/api/command {op}` validated against
`PAGE_COMMAND_OPS` exported from `service/core.js`, `/api/pitch/fit`) need
an Origin equal to `http://<Host>`, the page itself, and JSON.

libsoup (3.6, and its main branch as of 2026-11) closes the connection
after every 204 without saying so: writing one drops the length header a
204 must not carry, and the server then takes the response for one that
ends at end-of-file. A client that reuses that connection has its next
request reset; a reverse proxy in front, or the probe's relay, answers
it with a 502. So every 204 says `Connection: close`, and the 303 carries a
zero length (`respondEmpty` in `service/http.js`;
`tests/service-gjs.test.mjs` checks each kind of answer on one kept
connection).

## Commands to the browser

The extension cannot be called, so the desktop reaches it through a
request it keeps open (`service/browser-commands.js`):

- `POST /api/commands {}` is held up to 25 s. It ends with 200
  `{op: 'focusTab', tabId, id}` or `{op: 'openSettings', id}`, with 204
  when the hold ran out (ask
  again), or with 409 when a newer request took its place (another
  browser is listening; ask again only after the next report, so two
  browsers cannot trade the place in a tight loop). The background script
  starts listening on each report or keep-alive and stops on 409 or when
  the service cannot be reached.
- `POST /api/command-result` answers with `{id, ok: true, windowTitle?}`
  (the title the tab's window shows once selected; may be omitted or empty
  when Firefox's `windows.get()` returns `undefined` without `tabs`
  permission, normalized to `""`) or
  `{id, ok: false, error}`: 204, or 409 when that command is no longer
  waiting. A command no request collects within 1.5 s, or not answered
  within 3 s, fails. An unheard one is logged with whether any add-on has
  asked since the service started, or how long ago and how its last
  request ended: add-ons before 1.1 never ask, and a failure looks the
  same either way to the desktop.
- D-Bus `FocusSong()` sends `focusTab` for the active session's tab and
  returns the extension's answer; the desktop frontend then asks
  `net.fuseki.LyricsOverlayRaiser1.RaiseWindow(windowTitle)` (or falls back
  to MPRIS `Raise()`) to bring that window forward.
- D-Bus `OpenSettings()` sends `openSettings`: the add-on selects the tab
  at `http://localhost:8792/settings`, or opens it when there is none, and
  answers with its window's title. Without access to `http://localhost/*`
  it cannot tell which tab that is, so it shows `grant.html` instead.

## ytarchive hand-off

Only when `ytarchiveUrl` is set (`null` in settings.example.json).
`service/archive-sync.js` watches the state and multi-tab presence
(`{sounding, open}`) the core publishes and tells ytarchive
(`service/ytarchive.js`):

- A video is added once, when it first sounds (including a sounding
  background tab alongside an active music tab):
  `POST <ytarchiveUrl>/api/get {url, via: 'played'}`. ytarchive keeps the
  first route by which each video reached it.
- The lyric set in use follows as an LRC file (`lrcText`: `[ar:]`, `[ti:]`,
  `[al:]` and `[length:]` tags, then the timed lines, or the plain ones when
  the set is untimed): `POST /api/lyrics {video_id, lrc}`, with `lrc: null`
  when no set with words remains. It is sent again only when the set in use
  changes (`lyricsKey`, `<LRC_FORMAT>:<candidate id>` or
  `<LRC_FORMAT>:<candidate id>:plain` when untimed; raising `LRC_FORMAT`
  resends every song's file the next time it plays).
- When the owner stops hearing a video that was added, `ArchiveSync` sends
  `POST <ytarchiveUrl>/api/played-stop {video_id}` so ytarchive can end an
  active live stream recording cleanly (normal videos ignore it):
  - **Immediately** when its tab closes (`/api/gone`), switches to another
    video, or lapses past missed heartbeats (even when another music tab
    stays active).
  - After **60 s** (`STOP_PAUSE_MS`) when the tab stays open but paused or
    muted, cancelled if playback resumes before the timeout (or sent
    immediately if the tab closes first).
  - Stop signals are real-time only and are never written to
    `archive-outbox.json`; a failure is logged and dropped (ytarchive's own
    recording cap bounds the clip if it is unreachable).
- `archive/<id>.json` records what ytarchive has (`added`, `lyricsKey`).
  Videos with something to send wait in `archive-outbox.json` (at most 500;
  the oldest are dropped, and logged), sent at the next change and at
  service start, never on a timer. A 4xx answer drops the item (logged);
  any other failure stops sending until the next change, logged once until
  ytarchive answers again.
- The steps run one at a time in a chain whose failures are logged
  ("ytarchive hand-off failed: ..."); nothing waits for it, and nothing
  about it reaches the overlay or the settings page.

## Settings

The look and the pitch panel's settings live in the shell extension's
GSettings schema. `service/settings-store.js` compiles that schema from
this checkout at start, so the service checks exactly the keys its own
page offers whatever extension version is installed, and adds the checks
a schema cannot express (`shared/settings-rules.js`, which the Windows
service's JSON store applies too: colors, monitor indexes, the pitch
panel's span of at least 6 semitones, the singer's range of at least a
fifth). A rule over two keys is checked on a write or reset that touches
one of them, so a stored state that breaks it never blocks other writes,
and a reset that would break it is refused. At start each store sets a
broken rule's keys, and a stored value the schema no longer accepts (a
removed choice such as harmony "both"), back to the default, and the
service logs it. GSettings reads such a value as the default and hides
it even from `get_user_value`, so the Linux store reads stored values
through a copy of the schema without choices or ranges, compiled beside
it under another id. The Windows store saves a change before making it
live, so a failed save changes nothing a later read sees. A change on
the page is a `POST /api/settings`;
the service writes GSettings, and the shell redraws the line or the panel
as the key changes. Changes made on the desktop (Ctrl+wheel, drags) go to
GSettings too, and the page shows them at its next poll (each second).
The page's `set` shows a change at once and resolves to whether the
service saved it; a refusal also stays in the banner. A write the page
makes by itself (the lead sheet recording a range notice's song) uses
that answer to stop after a failure and offer "try again", since the
failed write brings back the stored value that asked for it.

The page's views run only when a setting's value changes (`absorb`
compares each polled value), never on the poll's timer: they rebuild whole
parts of the page, the lead sheet and the font list among them. The
previews also follow the playing line and the song's key, so the state
poll redraws only the previews when either changes. A control mid-drag
(a slider, the screen map) holds its keys so polls leave them alone, and is
drawn from the model again when let go (`release`). Holds are counted per
key, because the map and the Bars per row slider share one. A slider drag
(`holdWhileDragged`) starts only with the main button, one pointer per
slider, and ends when its pointer is let go anywhere: on the window's
pointerup or pointercancel, a move with no button down (its release went
to a context menu or another window), or the window losing focus. A map
drag belongs to the pointer that started it (other pointers are ignored)
and ends when the canvas loses that pointer's capture. Every drag (map or
slider) takes its arithmetic from the settings at its start, so it keeps
a `DragSnapshot` of them plus what it has written since, and ends when
any other setting changes under it (a choice made on this page with
another finger, or a poll's value for a key it does not hold) or, for
the map, when the monitor's size changes. Listing what each drag depends
on kept missing cases (font size, the lyric's anchor, a manual dock).
Nothing changes settings on its own while idle, so drags are not cut
short in normal use. The map measures the lyric box with the line shown
when a drag began; the playing line moving on shows once it ends.

Every write of settings (a change, a reset, Fit) goes through one
ordered queue (`enqueue`) and reaches the service one request at a
time, in the order made, so a later one always wins; changes made back
to back share a request. A reset shows the default at once; Fit's range
shows when its answer comes. A write made on the page to a key a drag
holds ends that drag even when the value does not change (a Reset back
to where the drag started); the drag making the write is not ended. A
settings read asked before a write was sent and answered after it is
dropped (`writesSent`): it would put back the value just written, and
end a drag started since. A failed write puts up a banner naming the
keys, which stays until dismissed (nothing succeeding afterwards, a
write or a song command, clears an error banner). A failed key with a
newer write queued is left to that write, and a drag making it goes
on. The other failed keys end their drags, and the page reads the
settings again to show what the service has; until a service answer
for them is absorbed, they take it even while a drag holds them
(`unconfirmed`), so a drag begun from the refused value ends too. A
test checks the parsed page code (so comments and line breaks change
nothing): every `fetch` is inside `call()` or the telemetry send, and
the paths that write settings, or a prefix of them, appear only as
queued operations, the settings read, or the queue's merge check. A view that ends a drag redraws; `render` runs that redraw
after the current one rather than inside it. The lead-sheet modal redraws when
its settings, what it shows from `/api/score` (title, progress message,
score, lyric lines) or the paper's width (a `ResizeObserver`) change.
With no time to follow (MIDI stopped on the sample sheet, or a song whose
video clock is missing) the paint loop takes the playhead and highlights
off; closing the modal does too. The ring-width slider edits the ring it
shows, and a drag also holds the ring count, so fewer rings (or None)
chosen elsewhere mid-drag shows only once the pointer is let go. Another
ring chip chosen mid-drag cancels the drag, as does any setting changed
under it (fewer rings, None, Glow, whose ring 2 is the Halo, Auto, Reset
rings): its holds go, and the rest of the gesture moves
nothing, the thumb staying on the ring shown. The drag can never move to
another ring under the pointer. Ring widths are saved to four decimals,
so one slider step (an arrow key) survives the round trip to the thumb.

The settings-page probe checks, in headless Firefox: stopping Play MIDI
on a song served without a clock, on the sample sheet and by closing the
modal; MIDI restarted in the same system after scrolling away scrolls
back; an unchanged sheet is not redrawn while the video plays. With
synthetic pointer events: a ring-3 drag with Triple cut to Double keeps
ring 3 until let go and never writes ring 2, after which thumb, fill and
readout show ring 2; None likewise waits for the let-go; drags let go
outside the slider end (Bars per row, ring width), as does a move with
no button down or a window blur; a right-button press holds nothing; a
second finger on a dragged slider neither holds nor releases, whichever
finger is let go first; a ring chip, Double, Glow, None, Auto or Reset
rings chosen on the page mid-drag cancels it.
Then real arrow keys (WebDriver input actions) edit the ring shown from
its own width. With a real mouse (real pointer capture), dragging the
score box: another pointer's up does not end the drag; after the canvas
loses capture (released by script, standing in for the browser) a
release outside the map ends it, later moves only hover, and its hold
is gone (a Bars per row value set elsewhere shows: the score box holds
that key too); the score box turned off elsewhere mid-drag ends the
drag before the button comes up, writing nothing more; a separate pitch
panel's resize ends when Below is chosen on the page mid-resize, and its
hold goes; a pitch-panel move keeps writing across moves, and Below
chosen mid-move ends it without Separate written back; a lyric drag ends
when the font size is raised on the page mid-drag. Races, made with a
page fetch that gates writes, answers a poll when released, or refuses
one request: one write is out at a time, and a reset made while a write
is out and another waits ends at the default; Fit waits behind a write;
a poll answered after a write neither puts the old value back nor ends
a drag on another slider (its old answer is read before the write is
let through); a Reset that changes nothing ends a drag on its keys; a
refused reset shows the service's value again and its banner stays
through a later write and two song commands (counted once the page has
read their answers), until dismissed; a drag whose own write is refused
ends and shows the service's value while the pointer is still down; a
drag begun while the re-read is held still gets the service's value
and ends; an older write refused after a newer drag queued its own
write to the same key leaves that drag writing. Not covered: the playing line changing
mid-drag (it changes only what the map draws). Waits for the page's settings polls fail the probe if no
poll comes. Not covered: a second real touch on the map, since synthetic
pointers cannot take capture, and a monitor change mid-drag (the probe's
service has one monitor). Page-script exceptions fail the probe, and a test keeps its
clicks off optional chaining, which turned missing elements into silent
no-ops.

## Pitch capture and the song's key

- **The sung pitch** (`service/pitch-capture.js`) runs while the shell
  asks for it (D-Bus `Command {op: 'pitch', wanted}`: overlay on, panel
  on, YouTube sounding), and stops when the shell leaves the bus. With
  echo cancelling on, a private PipeWire client (`pipewire -c`, config
  from `echo-cancel.js`) subtracts what the speakers play from the chosen
  microphone; `pw-record` reads the result, or the microphone itself.
  Each newest window is analyzed `pitch-rate` times a second with
  voice-wei's detector, and the frames go to the shell in the
  `PitchFrames` signal. `microphones.js` reads the inputs and the default
  from `pw-dump`. "Fit to my last 30 s of singing" uses the frames kept
  for that long.
- **The song's key** (`service/song-key.js`) runs while a detected scale
  is shown and the microphone runs: `pw-record` reads the default output's
  monitor at 11025 Hz, and `shared/key-detect.js` folds each 8192-sample
  window's spectrum, every third of a second, into energy per pitch class.
  The sums per video are matched against the Krumhansl-Kessler profiles
  (product.md, "The song's key comes from its sound") and saved every 30
  windows, so a replay starts from them.

## What the overlay shows when

`shared/lyric-display.js`, from the chosen timed set and the media clock:

- a line shows from 0.75 s before its time (`LEAD_SECONDS`);
- before a line that follows the start or a gap of at least 3 s, a seconds
  countdown precedes it;
- the last line holds 8 s, then nothing shows; an ended video, an ad or a
  gone tab shows nothing (`service/core.js`);
- credit lines are blanked while parsing (`shared/lrc.js`): a credit
  heading alone ("SONGWRITERS") blanks the lines after it up to the next
  blank line, and "label: names" lines are blanked on their own;
- line text is composed (NFC) while parsing, so Hangul stored as loose
  jamo shows and is aligned as its syllables; NFKC is not used, since it
  would change how text looks (half-width katakana, full-width Latin).

## What YouTube's pages provide (verified 2026-11-09, signed out)

- **Player**: `#movie_player`'s video element and player API for the video
  id, title, author and length.
- **youtube.com watch data** is stamped onto `ytd-watch-flexy` as `.data`
  (the object the player's `getWatchNextResponse()` returns later); its
  `video-id` attribute changes in the same task. On a fresh page load the
  player's own copy stays undefined past `yt-player-updated` with no event
  marking when it fills, and `yt-page-data-updated` fires about 0.5 s before
  the data lands, so the content script watches the `video-id` attribute.
  This brought metadata from 18.5 s to 3.9 s after load.
- **Next video on youtube.com**: the playlist panel's next entry when a
  playlist plays; otherwise, when autoplay is on
  (`.ytp-autonav-toggle-button[aria-checked]`), the player's
  `.ytp-next-button` (`href`, `data-tooltip-text`, `data-duration`). The
  watch data's autoplay renderer is present in only about one session in
  four, and the player API has no method naming the autoplay pick.
- **YouTube Music**: the media session, the player bar's title and byline,
  and the queue's selected entry and the one after it.

## Service core

- **Sessions** are per tab. Each session tracks `soundingSince` (when
  playback started or switched videos while sounding, never updated by
  heartbeats) separately from `lastSoundingAt` (for the 120 s grace window).
  `_activeSession()` ranks sounding musical tabs above non-music tabs and
  breaks ties by `soundingSince` (with paused musical tabs in grace compared
  by `lastSoundingAt` against sounding non-music tabs' `soundingSince`), so
  simultaneously playing tabs or background livestreams never ping-pong or
  cancel lyric generation. A tab quiet for the grace period (120 s) or that
  broke its heartbeat promise is forgotten.
- **Video records** (`videos/<id>.json`): identity, lookup status,
  candidates (up to 20 LRCLIB results plus pinned chosen, generated, and
  imported local-file candidates), the chosen and rejected sets, whether
  the owner marked the video as music (`userRequested`), and the timing
  offset. Written atomically, only when they change.
- **Lookups** queue per video, current video first, then the next one.
  Search answers are cached by query (`searches/<sha1>.json`) and the budget
  windows persist in `budget.json`. `SEARCH_VERSION = 2` ranks candidates with
  `shared/lyric-text.js` against the player's float `media.duration` (when not
  in an ad and within 2 s of `lengthSeconds`, else `lengthSeconds`), stores
  the ranking duration on `record.lookup.duration`, and re-ranks from the
  search cache with zero extra LRCLIB calls if playback reveals a duration
  differing by at least 0.25 s from a preloaded `next` lookup. Timed LRCLIB
  records outside `MAX_TIMED_DURATION_DIFF_SECONDS` (2 s) or with spoken lines
  past `duration + 2 s` demote to plain; records outside
  `min(60 s, 40%)` fail `recordMatchesIdentity` (and are skipped by
  `selectReferenceLyrics`).
- **Outputs**: a state summary and the one line to show, each emitted only
  when it changes; timers wake the core exactly when the next line starts
  or a tab next lapses, never by polling.

## Automatic lyric timing (optional)

Active only when `lyricsGenerator` is configured in `settings.json`
(`service/lyric-generator.js`, `service/generate-lyrics.py`,
`shared/lyric-align.js`):

- **Trigger**: when the active sounding song's LRCLIB lookup settles as
  `plain` or `none` (skipping instrumentals, `next` preloads, videos
  longer than `maxDurationSeconds`, and videos that already have a
  generated candidate or were marked skipped/no-vocals; raising
  `maxDurationSeconds` clears prior duration skips), or on demand via
  `Command {op: 'generate'}` (which sets `force: true` and passes
  `--max-duration 0` to bypass the automatic duration cap). Switching
  songs or stopping playback cancels automatic runs immediately via
  `SIGTERM`; explicit manual runs (`force: true`) continue in the
  background until they finish (saving into that video's record and
  notifying `ArchiveSync.observeVideoLyrics`), are replaced by a new
  `generate`, or are cancelled explicitly via `Command {op: 'cancelGenerate'}`.
  `Command {op: 'generateFromScratch'}` has the same manual lifetime and
  duration behavior, preempts any in-flight Mode A (`hasPlain`) alignment on
  the same video, passes an empty `plainLyrics` input to guarantee direct
  audio transcription instead of alignment against a possibly wrong lyric
  set, and clears the stale timed candidate from `_lineAt()` so the quiet
  timing status pill and early transcribed partials show immediately.
- **Audio & transcription**: `generate-lyrics.py` acquires audio on its own
  (streaming an already-cached `<ytarchiveUrl>/media/<videoId>/_condensed/soundtrack.mp3`
  to disk only opportunistically when configured) via `yt-dlp --no-playlist
  --ignore-config` into a `TemporaryDirectory` that is always deleted on exit.
  Both `lyric-generator.js` and `generate-lyrics.py` place `~/.local/bin`
  ahead of system bin directories (`/usr/bin`, `/usr/local/bin`) so a
  user-installed standalone `yt-dlp` beats stale distro packages. Automatic
  runs (`--max-duration > 0`) cap downloads at 100 MB
  (`-f bestaudio[filesize<100M]/bestaudio`, HTTP 403 fallback
  `bestaudio[protocol^=m3u8]/best[filesize<100M]/best`); manual forced runs
  (`--max-duration 0`) omit `--max-filesize` and request compact audio
  (`-f bestaudio[abr<=96]/bestaudio`, HTTP 403 fallback
  `bestaudio[protocol^=m3u8]/best`). Optional
  `lyricsGenerator.cookiesFromBrowser` (default `null`) passes
  `--cookies-from-browser <browser>` when explicitly configured. `yt-dlp`
  runs with `--newline --progress-delta 0.5 --progress-template` so byte
  progress streams as `stage:audio:<done>/<total>` on stderr (SI units). It
  decodes audio to 16 kHz mono float32 via `ffmpeg` (bypassing PyAV `av>=19`
  compatibility breakage in `faster-whisper`), partitioning tracks longer
  than 15 minutes into disjoint 10-minute slices anchored near `--start-at`
  (playhead forward to end, then wrapping back to `0:00`) so peak RAM stays
  bounded while producing one complete chronologically sorted transcript at
  the end. When `--stream-partials` is passed, `generate-lyrics.py` emits
  incremental NDJSON `{"partial": true, "range": [start, end], "segments":
  [...]}` lines on stdout (never lyric text on stderr); `lyric-generator.js`
  accumulates them into an in-memory early preview passed to `LyricsCore`
  via `onPartial` (shown on screen whenever the playhead falls inside a
  covered range, hiding the overlay status pill via `generation.previewing`,
  never saved to disk or handed to ytarchive until the full run finishes).
  Stderr carries `stage:audio[:<done>/<total>]`, `stage:gpu-wait[:<why>]`,
  `stage:transcribe`, and (for tracks >= 2 minutes)
  `stage:transcribe:<done>/<total>` progress lines (streamed live into
  `state.generation` and the overlay's quiet `StatusPill`). When `gpuGate`
  is configured, only the child `--transcribe-audio` step runs under the
  external GPU gate command so audio download never holds GPU memory; exit
  code 75 maps to `{ok: false, busy: true}`. For tracks longer than 15
  minutes, the GPU gate scales `--minutes` from remaining duration, steps
  down from lane `now` to `new` (or `gpuGate.longLane`), checks
  `should-yield` between slices so urgent `now` jobs can preempt cleanly,
  and resumes from `--slice-index` until the whole track completes
  atomically.
- **Alignment & persistence**: `shared/lyric-align.js` aligns LRCLIB's
  `plainLyrics` onto Whisper's word timestamps with monotone semi-global
  DP (`mode: 'aligned'`, falling back to hallucination-filtered
  `mode: 'transcribed'` when no plain lyrics exist or coverage < 0.18),
  adding blank LRC markers for instrumental gaps >= 4.5 s. Both
  `service/generate-lyrics.py` (`vad_filter=False`, so Silero VAD never
  clips real singing over instruments) and `service/generate-score.py`
  use `language_detection_segments=4`, `temperature=0.0` (with
  `max_new_tokens=200` when unprompted), prompt Whisper only when real
  `plainLyrics` exist (never raw `Artist - Title`), and emit `language_probability`, `avg_logprob`,
  `compression_ratio`, and `temperature` so `shared/lyric-align.js` can
  filter low-confidence segments, multilingual subtitle credits, and
  mixed-script/unassigned BPE mojibake, and return `no-vocals` on
  vocal-free instrumentals (which also clears any stale `generated`
  candidate). The resulting candidate (`id: 'gen:<mode>:<seq>'`,
  `generatedMode: 'aligned' | 'transcribed'`) is persisted in
  `videos/<id>.json`, immediately replaces the status pill on screen, and
  is handed to ytarchive by `ArchiveSync` through the same `lyricsKey`
  flow as LRCLIB lyrics.
- **Full lyrics endpoint and anonymous LRCLIB publishing**: `GET /api/lyrics`
  returns the active song's full structured lyric set (`lines` with
  effective offset-adjusted times and cached furigana segments,
  `realAlbumName`, and `bakedSyncedLyrics`). `Command {op: 'saveEditedLyrics'}`
  saves user-edited LRC or plain text as a custom candidate (`edit:*`),
  resets `offsetSeconds` to `0`, and updates the overlay and ytarchive.
  `POST /api/publish-lrclib` (settings-page `Origin`-guarded) validates
  metadata and non-empty lyrics, consumes from `LyricsCore`'s persistent
  LRCLIB budget, calls `createLrclibPublisher` (`service/lrclib.js`), solves
  LRCLIB's SHA-256 proof-of-work challenge out-of-process via
  `service/lrclib-pow.py` (4 bounded Python workers, never blocking GJS),
  and submits to `POST /api/publish` with the generic `User-Agent`.

## White-paper Piano Lead Sheet (optional)

Active when `scoreGenerator` is configured in `settings.json` and either
`score-enabled` is switched on in GSettings or the owner triggers
`Command {op: 'generateScore', quality?: 'standard'|'high'}`
(`service/score-generator.js`, `service/generate-score.py`,
`shared/score-layout.js`, `shared/score-painter.js`,
`desktop/score-window.js`, `service/settings-page/lead-sheet.js`):

- **Extraction worker** (`service/generate-score.py`, isolated `.venv-score`,
  schema `version: 2`):
  1. Acquires audio on CPU (opportunistic `ytarchive` soundtrack or `yt-dlp`)
     into a `TemporaryDirectory` that is always deleted on exit. A video
     that cannot be had (yt-dlp's ERROR line says removed, private,
     blocked or not available here) fails with `code: "video-unavailable"`
     beside `error` in the `{ok: false}` answer; a recording without
     singing (step 2) answers `{ok: false, skip: true, code: "no-singing",
     error: "No singing found in this recording"}`, which the service
     stores as `status: "skipped"` and does not start again on its own;
     other failures carry no code (eval/extract-corpus.mjs `--keep-going`
     passes only coded ones).
     The answer is the one JSON line on stdout: the analysis runs with
     stdout sent to /dev/null (`_analysis_answer`), in the gated worker and
     without a gate alike, so a library's print cannot come before it.
  2. Runs the GPU analysis child under the optional `gpuGate`:
     two-pass FP16 vocal isolation (`model_bs_roformer_ep_317_sdr_12.9755.ckpt`
     -> `mel_band_roformer_karaoke_becruily.ckpt` with `use_autocast=True`,
     `overlap=2` standard or `overlap=4` HQ; between the passes, a vocal
     stem with under 8 s of 0.1 s frames above -50 dBFS and within 20 dB
     of the instrumental around them is bleed, not singing, and the run
     stops as `no-singing` (`_has_singing`; docs/benchmark.md, "No
     singing"); the code is kept through the service into the stored
     record and `state.score.code`. The sung frames also go into the
     answer as `singing` (`[[start, end], ...]` seconds, adjacent frames
     joined and no gap bridged, so the spans measure sung time), which
     eval/hooktheory.mjs scores the melody over;
     adaptive RMS blend (over both channels) back to full
     vocals where Karaoke over-suppresses quiet verses/duets, peak
     normalization to `-1 dBFS`), beat/downbeat tracking (`Beat This! final0`)
     with tempo-octave folding into `[62, 154]` BPM, then one run of beats a
     period apart chosen by dynamic programming (`_regular_beats`: each gap
     measured against the local period, half-beat steps onto off-beats never
     taken, skipped beats filled in evenly; docs/benchmark.md, "Beat run"),
     and regular measures whose phase is the one with the highest mean
     framewise downbeat logit (a two-beat bar becomes 4/4 only when one half
     clearly leads; docs/product.md, "4/4 over 2/4"), chords from
     lv-chordia (Music X Lab's large-vocabulary recognizer, MIT, PyPI
     `lv-chordia==1.1.0`, weights in the venv; an ensemble of five networks,
     on the GPU only inside the gate) on the full mix, placed on the beats
     between the first and last downbeat: each beat takes the label over
     most of it, a run of one label is one chord `{bar, beatInBar, start,
     end, root, quality, bass, symbol}` with `quality` a `CHORD_QUALITIES`
     id and `symbol` the text the views show and the producer parses
     (`parseChordSymbol`, so records of every version read the same way);
     "no chord" for a bar or more after a chord is `N.C.` (root null). A
     label outside the table stops the run (docs/benchmark.md, "A trained
     chord recognizer"; pass 1's instrumental stem is written too, for
     `--keep-stems` and eval/chord-source.mjs),
     lead-vocal word timestamps
     (`faster-whisper large-v3`), lyric-word forced alignment (below),
     discrete vocal note transcription
     (`openvpi/GAME-1.0-large` with `-48 dB` slicer & `0.15` presence
     threshold), circular tuning-offset estimation, combined mix+vocal
     Krumhansl-Kessler key detection, and beat-grid quantization. Stages run
     sequentially with explicit GPU memory release between models; peak VRAM
     across all sequential stages is ~5.2 GiB (leaving headroom under a 7 GB
     optional GPU gate reservation).
  3. Persists the JSON score (including stable per-note `id`, `chords`, and
     user `edits`) under `~/.local/state/lyrics-overlay/scores/<videoId>.json`
     via `store.saveScore()`. Each run keeps its lead vocal as 16 kHz mono
     FLAC in its own file, `vocals/<videoId>.<run>.flac` (`--keep-lead-vocal`,
     about 5 MB a song; `run` is the run's start time in ms), written after
     every stage has succeeded with notes (partial files cleaned up in a
     `finally`) and reported as `keptLeadVocal`. The score names its file
     (`leadVocalRun`), and re-timing reads that file. The service deletes the
     song's other kept vocals and partial files (`store.pruneLeadVocals`)
     only after the new score is saved, keeping the run the record on disk
     names (never the cache's: a failed save leaves the old record and its
     vocal); a run that fails, or is cancelled, leaves the stored score and
     its vocal as they were and its own file is deleted, so a score and its
     vocal always come from the same run. A delete that fails is logged and
     tried again at the song's next prune. Once the service owns its D-Bus
     name (so no other instance runs), it prunes every song with a kept
     vocal (`reconcileLeadVocals`), for runs a crash or kill left behind.
  4. The extractor and the word re-timer run under `setsid`, each in its
     own process group with the GPU gate and worker it starts. Cancelling a
     run (another song, a new request, shutdown) sends SIGTERM to the whole
     group and waits: the promise settles only when no live process is left
     in the group (read from /proc; zombies do not count), and the group is
     killed, with a log line, 30 s after SIGTERM (generate-score.py gives
     its GPU gate 15 s of that, so the gate keeps the GPU until its worker
     has exited). Processes left in the group 5 s after the extractor
     exited are killed with a log line; an extractor or a process of its
     group that outlives SIGKILL (stuck in the kernel), or a group /proc
     cannot be read for, keeps the run open, logged every minute, since
     the run ends only when its processes are confirmed gone; a signal
     that fails is logged, and the wait goes on; a failed read of its output kills
     the group first; output pipes still open 5 s after the group is gone
     (a process that left it holds them) end the run with that reason. The
     service starts no extraction while a cancelled extraction or
     re-timing is still exiting; a request made meanwhile starts as soon
     as they have (the panel says it is waiting for the previous run to
     stop, and Cancel drops it). On shutdown the service refuses commands,
     waits for the extractor and re-timer (running or cancelled) to exit,
     so their lyrics files and partial vocals are cleaned up, and starts
     nothing meanwhile. It also waits for a lyrics lookup or song-name
     search with an LRCLIB request out, so the answer is saved before the
     store closes; `_searchLrclib` sends nothing once shutdown has begun.
- **Lyric words on the vocal** (`_align_lyric_words`): when the reference
  lyrics are synced, the record's `words` are those lyric words, timed by
  forced alignment against the isolated lead vocal (torchaudio `MMS_FA`, a
  CTC aligner over romanized letters, 20 ms frames computed in 30 s chunks
  on whole frames; each word carries its mean letter probability as
  `score`). Each line is aligned inside its own window, from its time
  less 1 s, never before the previous line's last word (no audio is timed
  twice), to the next line's time plus 1 s, with a star token on either
  side for the sound that is not the line, and the next line's first word
  aligned after it and dropped, so the line's last word cannot take the
  next line's opening sound; lines sharing one time are one passage.
  The aligner's units (`_lyric_units`) are the words of Latin, Cyrillic
  and Greek text (transliterated), and one per CJK display character
  group: a Japanese mora (Hepburn; a small ya/yu/yo joins its kana, a
  small tsu sings the next consonant, ー the vowel before it; half-width
  katakana reads as its full-width form, a voicing mark joined to the
  kana before it, while units keep the text as written) or kanji
  run (its reading from SudachiPy through `service/furigana.py`, the
  furigana reader), a hanzi (toneless pinyin from `pypinyin`), a Hangul
  syllable (Revised Romanization). Each line's Han characters are read in
  that line's language: a line with kana is Japanese; a line of Han alone
  takes the language Whisper heard in the song (Japanese or Chinese), or,
  when Whisper heard another, Japanese if another line has kana, else
  Chinese. A unit of
  several CJK characters is one record word; the display splits it
  evenly over its characters, as it does Whisper's. A line is left
  without times, with its reason counted in `lyricAlignment` and the
  service log, when it holds a letter of a script not read (Arabic,
  Thai: Whisper's words inside its window stand for it), has no letters
  (`---`), or has too short a window. Without synced lyrics `words` are Whisper's. Whisper still runs
  either way: its `segments` make the vocal-fused lyric candidate and its
  language picks GAME's. Why: docs/benchmark.md, "Why lyric words go
  unheard" and "Forced alignment".
- **Re-timing words**: the score record keeps `alignedLines` (the
  reference lines its words were aligned to, on the video's clock, `[]`
  without synced lyrics), `heardWords` (Whisper's words) and `wordsAt`.
  The service compares `alignedLines` with the lines an alignment would
  use now (`_alignmentLines`: the timed lyrics currently on screen, including
  vocal-fused or vocal-transcribed generated lyrics, moved by the active
  offset): other lines or texts, or any line moved by
  `RETIME_SHIFT_SECONDS` (1 s, the aligner's `ALIGN_PAD_SECONDS`) or
  more, make the ready score's `wordTiming` `{state: "stale", reason}`
  (`current`, `retiming`; `error` keeps the last failed try's reason).
  It is in `state.score` and in the score payload, which carries the
  record without `alignedLines` and `heardWords`. The `retimeWords`
  command (settings page, sheet editor) runs `generate-score.py
  --retime-words <{lines, heardWords, language}> --lead-vocal <flac>` through the
  GPU gate with a 3 GB, 2-minute reservation: the aligner only, with
  Whisper's words kept for lines in scripts it cannot read; without
  synced lyrics the words become `heardWords` at once. A score without
  `alignedLines` predates this and has no `wordTiming`; the command
  refuses it and asks for a new extraction. A new extraction of the song
  cancels a running re-timing. An extraction aligns the words to the
  lyrics on screen when it starts, and then usually puts its own fused or
  transcribed lyrics there; when that leaves the words stale, the service
  re-times them once at the end of the run (in the backfill lane after a
  batch re-extraction), so a fresh sheet's words always belong to the
  lyrics shown.
- **Re-extracting stored songs**: `GET /api/stored-scores` lists every
  stored score (`status`, `at`, `retimable`: has `alignedLines`,
  `heardWords` and `leadVocalRun`, `failure`: the song's last failed
  re-extraction, `yieldedAt`: when its batch run last stepped aside for
  the song playing; both kept per song, in memory), the video being
  extracted (`extracting`), and the one accepted but waiting for a
  cancelled run to exit (`waiting`). The `reextractStored` command (`videoId`) extracts a
  stored song that need not be playing: forced, at its stored quality,
  in the GPU gate's `backfill` lane with a 10-minute wait for the gate,
  and only when no extraction runs and the song playing has its melody.
  When a song plays that wants its melody, the stored song's run is
  cancelled and `yieldedAt` set; `scripts/reextract-stored-songs.mjs`
  tries it again. A run that ends with no new score, failure or
  `yieldedAt` (cancelled from the page, a service restart) stops the
  batch with that reason instead of being retried.
- **A failed re-extraction keeps the sheet**: when a song with a ready
  score is extracted again and the run fails, the stored score is
  untouched; the failure is in `state.score.failure` (the settings page
  shows it) and in `/api/stored-scores` until the song's next run.
- **Failures**: `device: "cuda"` without CUDA stops the run (only `auto`
  chooses); a second-voice extraction error keeps the lead and is
  reported as `harmonyErrors` and in the service log. The lead-vocal
  split tries a second karaoke model when the first fails (reported as
  `karaokeErrors` and in the log; `scripts/install-score.sh` pre-caches
  both karaoke models so, once installed with the cache intact, the
  second model does not download during live playback); a model counts as failed when it
  raises, returns no stem, an empty stem, one at another sample rate, or
  one silent throughout (every 1 s window under -80 dBFS) while the vocal
  stem has singing. When both fail the run fails with both
  reasons rather than taking the whole vocal stem, backing singers
  included, as the lead. The score generator
  writes the lyrics file inside its run, so a failed write fails the run;
  trusts a result only from an extractor that exited cleanly; and logs a
  lyrics file it could not delete. A generator that throws instead of
  failing through its promise still ends the job.
- **Canonical lead-sheet document**: the analysis record above is
  measurement; the shared, versioned notation contract (levels L1/L2/L3,
  bars and ticks, used by voice-wei) is `shared/lead-sheet.js`, described
  in docs/lead-sheet-schema.md. `GET /api/lead-sheet?videoId=&level=`
  validates `videoId` with the canonical YouTube id check (`bad_video_id`,
  also enforced by `LyricsCore` and `JsonStore` before any store path access)
  and serves it for any stored song (`core.leadSheetSource()`: the ready
  score, the synced lines on screen for that song, its title and artist).
- **Song by name** (docs/product.md, "A song by name uses the recording of
  matching length"): a sheet for a song and artist, with no video playing.
  Two page-guarded POSTs (same origin as the settings page, JSON), each
  answering with its HTTP status and `{ok, code, error}` on a refusal,
  logged with the code only, never the song's name:
  1. `POST /api/song-by-name/find {artist, title}` looks the song up on
     LRCLIB (`buildLookupCandidates` as for a reliable identity, each
     search through `_searchLrclib`, the cache and request budget the
     playback lookup uses) and takes `chooseAutomatic`'s record. It then
     searches YouTube signed out for "artist title" (`generate-score.py
     --search-youtube=<query>`, one argument so a query shaped like an
     option stays the query: yt-dlp's flat search, ten uploads, no
     cookies, a result without an id, title, channel and length (a live
     stream, a channel) left out; answers cached seven days in the
     search cache under a `youtube:` key, at most one search every 10 s,
     none for 10 min after a failed one). Every way a search fails (the
     extractor's answer, a run that cannot start, results that break the
     contract) is logged, starts the pause and answers 502
     `youtube_failed`. Shutdown cancels a running search and waits for
     it to exit. `service/song-by-name.js` ranks the
     uploads: within 3 s of LRCLIB's length fits; among those an
     "Artist - Topic" channel first, then the closest length, then
     YouTube's order. Answer: `{ok: true, song: {artist, title, album,
     duration, lyrics: "timed"|"plain", lrclibId}, picked, candidates:
     [{videoId, title, channel, duration, offBy, fits, topic}]}`.
     Refusals: 400 `bad_request` (also a title with no letter or digit
     left to search for, such as `[Official]` or `!!!`; the lyrics lookup
     skips such a title too. An artist of punctuation is searched: the
     band "!!!"), 404 `song_not_found`, 422
     `instrumental` / `no_length` / `no_recording_of_that_length` (with
     `song` and `candidates`), 502 `lrclib_failed` / `youtube_failed`,
     503 `lrclib_wait` / `youtube_wait` (with `retryAt`) /
     `not_configured` / `stopping` (the service is shutting down).
  2. `POST /api/song-by-name/sheet {artist, title, videoId}` runs the
     first step again from the caches and takes only a fitting candidate
     (422 `not_a_match`). A song whose sheet is ready is answered
     `{ok: true, ready: true}` and not extracted again; one skipped for
     having no singing is refused (422 `no_singing`), and an upload
     longer than `scoreGenerator.maxDurationSeconds` too (422
     `too_long`): the cap holds as for a song played. A video the
     service has no record of gets one as if it had been played:
     identity `source: "song-name"` with the upload's length. A video
     without reference lyrics takes LRCLIB's records ranked against
     that length as candidates (lyrics the owner chose, typed or had
     generated stay among them); one with lyrics keeps them, and a
     known video keeps its identity. It then starts the usual
     extraction (`force`: not cancelled by what plays; not
     `overrideDurationCap`, which only a sheet asked for while the song
     plays and stored-song re-extraction carry; the interactive GPU
     lane), or answers 409 `busy` while another runs or the song
     playing needs its melody. Progress is in `GET /api/stored-scores` and
     `GET /api/score?videoId=<id>` (`core.scoreFor(videoId)`), the sheet at
     `GET /api/lead-sheet` (and in the settings page's interactive modal via
     `GET /api/score?videoId=<id>` and `GET /api/score/midi?videoId=<id>`).
  The settings page's `#song-by-name` section ("Sheet from a song name")
  calls these endpoints directly: Song + Artist + Find shows the picked
  upload (title, channel, its length beside the song's), a fixed-column
  "Use another" table for other uploads within 3 s (or lists all returned
  candidates on 422 `no_recording_of_that_length`), and "Make sheet" tracks
  `GET /api/score?videoId=<id>` until ready and opens the lead-sheet modal
  pinned to that video (`?score=1&videoId=<id>`). Voice-wei, on another
  origin, still cannot call these until a cross-origin rule is chosen.
- **Decoupled D-Bus signal, vocal-fused lyrics, floating window & in-sheet
  live config**: `LineChanged` stays pure `{text, key, ruby?}` for
  `desktop/lyric-window.js` (which renders constant-size wrapped lyrics inside
  the user's wrap width with tight vertical ink bounds). Lead-sheet data flows
  on its own `GetScore()` / `ScoreChanged(s)` channel (`core.scorePayload()`
  with `{active, videoId, title, status, quality, stage, message, score,
  lyricsLines, clock}`) and `GET /api/score` / `POST /api/score/edit`.
  An edit the service cannot store is refused whole with 400
  `{error, code}` and logged with its code: `unreadable_chord` (a chord
  edit not keyed "bar:quarters" or a symbol `parseChordSymbol` cannot
  read; the message names the bar and beat, never the text), `no_score`,
  `no_active_video`. The sheet editor then shows "Edit not saved" above
  the paper and takes the edit back off the sheet.
  `generate-score.py` accepts `--lyrics-file` (0600 temp JSON
  `{prompt, lines}`: the reference lyrics as Whisper's prompt, and their
  synced lines on the video's clock, LRC time less the offset when they
  are the set on screen; a file that breaks this shape stops the run) and
  `--fresh-audio`, returning `segments` alongside notes
  and chords so `LyricsCore._finishScore()` fuses vocal-isolated Whisper
  timestamps with LRCLIB's canonical text/relative spacing (`shared/lyric-align.js`
  `referenceSyncedLyrics`) into a `gen:vocal:*` candidate while keeping
  LRCLIB candidates intact; `Command {op: 'refreshAll'}` chains LRCLIB
  re-search + fresh-audio score extraction.
  `shared/lead-sheet-engraver.js:buildLeadSheet()` produces the canonical
  lead sheet from the record (`shared/lead-sheet-producer.js`, with
  `applyScoreEdits()`) and engraves it (weighted ledger-line excursion
  `chooseClef`, proportional `visualWeight`, `1..12` bars per system,
  `showChords`-aware multi-bar rests): numbered measures, ties across
  barlines, beat-grouped beams (dotted quarters in 6/8, 9/8, 12/8), multi-bar rests, and
  systems (docs/lead-sheet-schema.md, "Drawing the sheet"). A record it
  cannot use throws; each caller shows the reason with a way out. `shared/score-layout.js:planLeadSheetPage()`
  is the single layout planner shared by `shared/score-painter.js`,
  `desktop/score-window.js`, and `service/settings-page/preview.js`: vertical
  rows always auto-fill canvas height top-down (bounded inter-system gaps,
  no 6-row cap), Zoom sets `sp = 8.4 * scale` honestly (auto-reflowing
  `barsPerSystem` rather than shrinking staves or letting `Spacious` crush
  pinned bars), and `paintLeadSheetPage()` renders zero-collision systems with
  `page` (default full-page flip) or `scroll` paging, default-off
  `score-show-playhead` & `score-show-active-measure`, and a top-right `⚙`
  hitbox. `desktop/score-window.js` hosts the standard OS window (plain
  left-click focuses the window normally, right-click toggles
  `desktop/score-config-panel.js`, wheel flips pages, `Ctrl+wheel` zooms and
  auto-releases pinned `score-bars-per-system` when exceeding horizontal fit,
  and geometry commits suppress self-echoed GSettings `changed` callbacks via
  `_savingGeometry`—shared across `score-window.js`, `lyric-window.js`,
  `pitch-window.js`, and `pitch-panel.js`—so cross-monitor moves persist
  without snapping back).
  `service/settings-page/lead-sheet.js` renders the full-song interactive
  white-paper SVG viewer & editor (`?score=1`) with a matching collapsible
  live `⚙ Sheet options` drawer.

  - Local action telemetry (`service/telemetry.js`, `shared/telemetry-core.js`):
    records sanitized setting edits (coalescing slider drags over 600 ms via
    `SettingCoalescer`), desktop drags/resizes/cancels/scrolls/tray actions,
    HTTP/setting errors, and settings-page UI interactions (`POST /api/telemetry`,
    `GET /api/telemetry`, D-Bus `RecordEvent`) to private (`0600`) monthly JSONL
    files under `~/.local/state/lyrics-overlay/events/YYYY-MM.jsonl` without ever
    storing lyric text; summarized locally via `scripts/analyze-events.mjs`.

## D-Bus interface

Name `net.fuseki.LyricsOverlay`, path `/net/fuseki/LyricsOverlay`,
interface `net.fuseki.LyricsOverlay1` (`shared/dbus-interface.js`):
`GetState() -> s`, `GetLine() -> s`, `GetScore() -> s`, `Command(s) -> s`
(JSON ops: tooFast, tooSlow, resetOffset, choose, reject, searchAgain, lookUp,
searchQuery, importLyrics, saveEditedLyrics, generate, generateFromScratch,
cancelGenerate, generateScore, cancelScore, refreshAll, pitch),
`FocusSong() -> s`, `CycleSong() -> s`, `OpenSettings() -> s`, `RecordEvent(s)`,
signals `StateChanged`, `LineChanged`, `ScoreChanged`, `PitchFrames`. All
payloads are JSON strings. `state` includes
`generation: {available, status, mode, stage, message}` and
`score: {available, status, quality, stage, message, bpm, meter, key, noteCount, chordCount, edited}`
(each with optional `background` when a manual forced run continues while
another or no video is active).

## GJS lifetime rules (learned 2026-11-09)

- **Keep every GObject the program needs in a JavaScript reference that
  lives as long as it must.** `main.js` once dropped the `Soup.Server`
  returned by `startHttp()`; the first major garbage collection closed the
  listening socket while the process stayed up. Tests now run the service
  and GNOME Shell under a full collection every 200-250 ms
  (`tests/service-under-gc.js`, `tests/collect-garbage.js`, the shell
  harness), so such a drop fails at once.
- **Never start a main loop inside a promise job.** A module evaluated by
  dynamic `import()` runs inside one; if it blocks in `loop.run()`, every
  later promise continuation stalls. Import entry points statically.
