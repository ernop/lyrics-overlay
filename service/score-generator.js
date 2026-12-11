// Runs the configured local lead-vocal score extractor subprocess
// (service/generate-score.py: 2-pass RoFormer lead vocal isolation ->
// beat_this beats/downbeats -> faster-whisper word timings -> GAME-large
// vocal note transcription -> scale/key + beat-grid quantization).
//
// Keeps strong JS references to the active Gio.Subprocess and its streams
// until completion so GJS GC cannot collect them mid-run. A cancelled run
// ends when its process has exited, since until then it may still write
// files (the kept lead vocal). Never logs lyric text.

import GLib from 'gi://GLib';
import Gio from 'gi://Gio';

Gio._promisify(Gio.DataInputStream.prototype, 'read_line_async', 'read_line_finish_utf8');
Gio._promisify(Gio.Subprocess.prototype, 'wait_async', 'wait_finish');

function resolvePath(projectDir, value) {
    if (GLib.path_is_absolute(value))
        return value;
    if (value.includes('/'))
        return GLib.build_filenamev([projectDir, value]);
    return value;
}

const SYSTEM_BIN_DIRS = new Set(['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']);

function augmentedPath() {
    const localBin = GLib.build_filenamev([GLib.get_home_dir(), '.local', 'bin']);
    const current = GLib.getenv('PATH') ?? '/usr/local/bin:/usr/bin:/bin';
    const parts = current.split(':').filter(part => part && part !== localBin);
    const insertAt = parts.findIndex(part => SYSTEM_BIN_DIRS.has(part));
    parts.splice(insertAt === -1 ? parts.length : insertAt, 0, localBin);
    return parts.join(':');
}

/**
 * Validates the optional `scoreGenerator` block in settings.json.
 * @param {unknown} raw
 * @param {string} path
 */
export function validateScoreGeneratorConfig(raw, path) {
    if (raw === undefined || raw === null)
        return null;
    if (typeof raw !== 'object' || Array.isArray(raw))
        throw new Error(`${path}: "scoreGenerator" must be an object or null`);
    if (!Array.isArray(raw.command) || !raw.command.length || raw.command.some(part => typeof part !== 'string' || !part))
        throw new Error(`${path}: "scoreGenerator.command" must be a non-empty array of strings`);
    const device = raw.device ?? 'auto';
    const whisperModel = raw.whisperModel ?? 'large-v3';
    const maxDurationSeconds = raw.maxDurationSeconds ?? 900;
    if (!['auto', 'cuda', 'cpu'].includes(device))
        throw new Error(`${path}: "scoreGenerator.device" must be "auto", "cuda" or "cpu"`);
    if (typeof whisperModel !== 'string' || !whisperModel)
        throw new Error(`${path}: "scoreGenerator.whisperModel" must be a non-empty string`);
    if (typeof maxDurationSeconds !== 'number' || !Number.isFinite(maxDurationSeconds) || maxDurationSeconds <= 0)
        throw new Error(`${path}: "scoreGenerator.maxDurationSeconds" must be a positive number`);
    let cookiesFromBrowser = null;
    if (raw.cookiesFromBrowser !== undefined && raw.cookiesFromBrowser !== null) {
        if (typeof raw.cookiesFromBrowser !== 'string' || !/^[^\s-][^\s]*$/u.test(raw.cookiesFromBrowser))
            throw new Error(`${path}: "scoreGenerator.cookiesFromBrowser" must be a browser name (e.g. "firefox") or null`);
        cookiesFromBrowser = raw.cookiesFromBrowser;
    }
    let gpuGate = null;
    if (raw.gpuGate !== undefined && raw.gpuGate !== null) {
        if (typeof raw.gpuGate !== 'object' || Array.isArray(raw.gpuGate))
            throw new Error(`${path}: "scoreGenerator.gpuGate" must be an object or null`);
        if (typeof raw.gpuGate.command !== 'string' || !raw.gpuGate.command)
            throw new Error(`${path}: "scoreGenerator.gpuGate.command" must be a string`);
        gpuGate = {...raw.gpuGate};
    }
    return {
        command: [...raw.command],
        device,
        whisperModel,
        maxDurationSeconds,
        cookiesFromBrowser,
        gpuGate,
    };
}

const encoder = new TextEncoder();

/** Seconds a cancelled extractor has to exit after SIGTERM before it is killed. */
const KILL_AFTER_SECONDS = 20;
/** Seconds the output pipes may stay open after the extractor exited. */
const PIPE_GRACE_SECONDS = 5;

/**
 * Runs one extractor process: writes `input` (when given) to a private JSON
 * file passed as `inputArg <path>`, streams `stage:` lines to `onStage`, and
 * resolves to the extractor's JSON result or `{ok: false, error}`.
 * The input file holds a song's lyrics: a delete that fails for any reason
 * but "already gone" is logged, never assumed done.
 */
function runExtractor({argv, input, inputArg, inputDir, inputName, projectDir, videoId, what, log, onStage}) {
    let cancelled = false;
    let killTimer = 0;
    let inputPath = '';
    let proc = null;

    const cleanupInput = () => {
        if (!inputPath)
            return;
        const path = inputPath;
        inputPath = '';
        try {
            Gio.File.new_for_path(path).delete(null);
        } catch (error) {
            if (!error.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND))
                log(`${what} could not delete its lyrics file for ${videoId}: ${error.message}`);
        }
    };

    const launcher = new Gio.SubprocessLauncher({
        flags: Gio.SubprocessFlags.STDOUT_PIPE | Gio.SubprocessFlags.STDERR_PIPE,
    });
    launcher.setenv('PATH', augmentedPath(), true);
    launcher.set_cwd(projectDir);

    const promise = (async () => {
        try {
            // Written inside the promise, so a failed write ends the run like
            // any other failure.
            if (input) {
                GLib.mkdir_with_parents(inputDir, 0o700);
                inputPath = GLib.build_filenamev([inputDir, inputName]);
                GLib.file_set_contents_full(inputPath, encoder.encode(JSON.stringify(input)),
                    GLib.FileSetContentsFlags.CONSISTENT, 0o600);
                argv = [...argv, inputArg, inputPath];
            }
            if (cancelled)
                return {ok: false, cancelled: true, error: 'cancelled'};
            proc = launcher.spawnv(argv);
            const child = proc;
            const stdoutReader = new Gio.DataInputStream({base_stream: child.get_stdout_pipe()});
            const stderrReader = new Gio.DataInputStream({base_stream: child.get_stderr_pipe()});
            const stderrErrors = [];
            let payload = null;
            let badStdout = false;
            // Cut only when the pipes outlive the extractor (below).
            const reading = new Gio.Cancellable();
            // A failed read leaves the extractor writing into a pipe nobody
            // drains, so it is stopped; the run still ends only at its exit.
            let readError = null;
            const failRead = error => {
                readError ??= error;
                child.force_exit();
            };

            const readStderr = (async () => {
                for (;;) {
                    const [line] = await stderrReader.read_line_async(GLib.PRIORITY_DEFAULT, reading);
                    if (line === null)
                        break;
                    const trimmed = line.trim();
                    if (trimmed.startsWith('stage:')) {
                        const stage = trimmed.slice('stage:'.length).trim();
                        if (!cancelled)
                            onStage?.(stage);
                    } else if (trimmed) {
                        stderrErrors.push(trimmed);
                        if (stderrErrors.length > 6)
                            stderrErrors.shift();
                    }
                }
            })();

            const readStdout = (async () => {
                for (;;) {
                    const [line] = await stdoutReader.read_line_async(GLib.PRIORITY_DEFAULT, reading);
                    if (line === null)
                        break;
                    const trimmed = line.trim();
                    if (!trimmed)
                        continue;
                    try {
                        payload = JSON.parse(trimmed);
                    } catch {
                        badStdout = true;
                    }
                }
            })();

            const reads = Promise.all([readStdout.catch(failRead), readStderr.catch(failRead)]);
            await child.wait_async(null);
            // A process the extractor started can outlive it holding the pipes.
            let pipesHeld = false;
            let pipeTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, PIPE_GRACE_SECONDS, () => {
                pipeTimer = 0;
                pipesHeld = true;
                reading.cancel();
                return GLib.SOURCE_REMOVE;
            });
            await reads;
            if (pipeTimer)
                GLib.source_remove(pipeTimer);
            if (pipesHeld) {
                const error = `${what} exited, but a process it started still holds its output`;
                log(`${error} (${videoId})`);
                return cancelled ? {ok: false, cancelled: true, error: 'cancelled'} : {ok: false, error};
            }

            if (cancelled)
                return {ok: false, cancelled: true, error: 'cancelled'};
            if (readError) {
                log(`${what} output could not be read for ${videoId}: ${readError.message}`);
                return {ok: false, error: `${what} output could not be read: ${readError.message}`};
            }

            const exitOk = child.get_successful();
            if (!payload) {
                if (badStdout)
                    return {ok: false, error: `invalid ${what} output (exit ${exitOk ? 0 : child.get_exit_status()})`};
                const detail = stderrErrors.at(-1) || `exit status ${child.get_exit_status()}`;
                return {ok: false, error: `${what} stopped: ${detail}`};
            }

            if (!payload.ok) {
                return {
                    ok: false,
                    skip: Boolean(payload.skip),
                    busy: Boolean(payload.busy),
                    error: String(payload.error || `${what} failed`),
                };
            }
            // A result is trusted only from an extractor that finished cleanly.
            if (!exitOk)
                return {ok: false, error: `${what} exited with status ${child.get_exit_status()} after its result`};
            return payload;
        } catch (error) {
            // Only a failure setting up its reads gets here with the process
            // alive; the run still ends at its exit.
            if (proc?.get_identifier()) {
                proc.force_exit();
                await proc.wait_async(null);
            }
            if (cancelled)
                return {ok: false, cancelled: true, error: 'cancelled'};
            log(`${what} error for ${videoId}: ${error.message}`);
            return {ok: false, error: error.message};
        } finally {
            if (killTimer)
                GLib.source_remove(killTimer);
            killTimer = 0;
            cleanupInput();
            proc = null;
        }
    })();

    return {
        promise,
        /** Asks the process to stop; the promise settles when it has exited. */
        cancel() {
            if (cancelled)
                return;
            cancelled = true;
            if (!proc)
                return;
            // Race-free: an exited subprocess is not signalled.
            proc.send_signal(15);
            killTimer = GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, KILL_AFTER_SECONDS, () => {
                killTimer = 0;
                log(`${what} for ${videoId} did not exit ${KILL_AFTER_SECONDS} s after SIGTERM; killing it`);
                proc?.force_exit();
                return GLib.SOURCE_REMOVE;
            });
        },
    };
}

function extractorArgv(config, projectDir) {
    return config.command.map((part, idx) => (idx <= 1 ? resolvePath(projectDir, part) : part));
}

/**
 * @param {{config: ReturnType<typeof validateScoreGeneratorConfig>, projectDir: string,
 *          runtimeDir?: string, ytarchiveUrl: string|null, log: (message: string) => void}} options
 */
export function createScoreGenerator({config, projectDir, runtimeDir = null, ytarchiveUrl, log}) {
    if (!config)
        return null;
    let runSeq = 0;
    const lyricsDir = runtimeDir || GLib.build_filenamev([GLib.get_user_runtime_dir(), 'lyrics-overlay']);

    return ({videoId, identity = null, plainLyrics = '', lyricLines = [], leadVocalPath = '', force = false, freshAudio = false, quality = 'standard', backfill = false, onStage}) => {
        const argv = extractorArgv(config, projectDir);
        argv.push(
            `--video-id=${videoId}`,
            '--device', config.device,
            '--whisper-model', config.whisperModel,
            '--quality', quality === 'high' ? 'high' : 'standard',
            '--max-duration', String(force ? 0 : config.maxDurationSeconds),
        );
        if (leadVocalPath)
            argv.push('--keep-lead-vocal', leadVocalPath);
        if (freshAudio)
            argv.push('--fresh-audio');
        if (ytarchiveUrl && !freshAudio)
            argv.push('--ytarchive-url', ytarchiveUrl);
        if (config.cookiesFromBrowser)
            argv.push('--cookies-from-browser', config.cookiesFromBrowser);
        if (config.gpuGate) {
            let gate = quality === 'high'
                ? {...config.gpuGate, minutes: Math.max(8, Number(config.gpuGate.minutes) || 6)}
                : config.gpuGate;
            // Stored songs re-extracted in a batch: nobody waits on them, so
            // they queue behind interactive GPU work and may wait longer for it.
            if (backfill)
                gate = {...gate, lane: 'backfill', waitMinutes: 10};
            argv.push('--gpu-gate-json', JSON.stringify(gate));
        }
        // The reference lyrics: plain text prompts Whisper; synced lines (on
        // the video's clock) are aligned word by word to the lead vocal.
        const promptText = String(plainLyrics ?? '').trim();
        return runExtractor({
            argv,
            input: promptText || lyricLines.length ? {prompt: promptText.slice(0, 1200), lines: lyricLines} : null,
            inputArg: '--lyrics-file',
            inputDir: lyricsDir,
            inputName: `score-lyrics-${videoId}-${++runSeq}.json`,
            projectDir,
            videoId,
            what: 'score extractor',
            log,
            onStage,
        });
    };
}

/**
 * Times a song's words again from its kept lead vocal: the aligner only, on
 * the GPU gate with a small reservation (docs/architecture.md, "Re-timing
 * words").
 * @param {{config: ReturnType<typeof validateScoreGeneratorConfig>, projectDir: string,
 *          runtimeDir?: string, log: (message: string) => void}} options
 */
export function createWordRetimer({config, projectDir, runtimeDir = null, log}) {
    if (!config)
        return null;
    let runSeq = 0;
    const inputDir = runtimeDir || GLib.build_filenamev([GLib.get_user_runtime_dir(), 'lyrics-overlay']);

    return ({videoId, leadVocalPath, lyricLines, heardWords, backfill = false, onStage}) => {
        const argv = extractorArgv(config, projectDir);
        argv.push('--device', config.device, '--lead-vocal', leadVocalPath);
        if (config.gpuGate) {
            const gate = {...config.gpuGate, what: 'Lyric word re-timing (MMS_FA)', gb: 3, minutes: 2};
            // After a batch re-extraction nobody waits on it either.
            argv.push('--gpu-gate-json', JSON.stringify(backfill ? {...gate, lane: 'backfill', waitMinutes: 10} : gate));
        }
        return runExtractor({
            argv,
            input: {lines: lyricLines, heardWords},
            inputArg: '--retime-words',
            inputDir,
            inputName: `retime-${videoId}-${++runSeq}.json`,
            projectDir,
            videoId,
            what: 'word re-timer',
            log,
            onStage,
        });
    };
}
