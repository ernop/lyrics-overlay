// A throwaway desktop session for tests: a temporary HOME and XDG dirs, and
// private D-Bus daemons started inside that environment.
//
// The order matters: services a bus activates inherit the bus daemon's
// environment, so a private bus started from the real environment lets an
// activated dconf-service write the real ~/.config/dconf/user. A bus here
// activates only what its serviceDir holds, and nothing when it is null.

import {execFile, spawn} from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {promisify} from 'node:util';

const run = promisify(execFile);

/**
 * A port the OS reports free, for a process that takes its port from
 * settings. A random pick from a fixed range collided with the ephemeral
 * ports the tests' own stub servers hold (2026-12-11).
 */
export function freePort() {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
            const {port} = server.address();
            server.close(() => resolve(port));
        });
    });
}

/**
 * spawn(), but the kernel SIGKILLs the child when this node process dies, by
 * any means (a test runner killed on timeout, Ctrl-C, SIGKILL). Without it a
 * headless gnome-shell outlived its test run on 2026-11-20 and spun a core
 * for 19 hours. setpriv execs the command, so the child keeps setpriv's PID
 * and child.kill() reaches it.
 */
export function spawnTied(command, args, options) {
    return spawn('setpriv', ['--pdeathsig', 'KILL', '--', command, ...args], options);
}

/**
 * What the real session stores at a dconf path: a dir's keys (path ending
 * in /) or one key's value, read from its database file. A write that
 * escaped an isolated session changes the keys that session writes; the
 * real desktop meanwhile goes on writing other keys, so a test compares
 * these, never the database file's time.
 */
export async function realDconf(dconfPath) {
    const {stdout} = await run('dconf', [dconfPath.endsWith('/') ? 'dump' : 'read', dconfPath]);
    return stdout;
}

/** Creates the session's dirs under tmp and returns its complete environment. */
export function isolatedEnv(tmp) {
    for (const dir of ['home', 'run', 'config', 'data', 'cache', 'state'])
        fs.mkdirSync(path.join(tmp, dir), {mode: 0o700});
    return {
        HOME: path.join(tmp, 'home'),
        XDG_RUNTIME_DIR: path.join(tmp, 'run'),
        XDG_CONFIG_HOME: path.join(tmp, 'config'),
        XDG_DATA_HOME: path.join(tmp, 'data'),
        XDG_CACHE_HOME: path.join(tmp, 'cache'),
        XDG_STATE_HOME: path.join(tmp, 'state'),
        XDG_DATA_DIRS: '/usr/local/share:/usr/share',
        PATH: '/usr/bin:/bin',
        LANG: 'C.UTF-8',
        GIO_USE_VFS: 'local',
    };
}

function busConfig(socketDir, serviceDir) {
    return `<!DOCTYPE busconfig PUBLIC "-//freedesktop//DTD D-Bus Bus Configuration 1.0//EN"
 "http://www.freedesktop.org/standards/dbus/1.0/busconfig.dtd">
<busconfig>
  <type>session</type>
  <listen>unix:dir=${socketDir}</listen>
  <auth>EXTERNAL</auth>
  <!-- The test bus allows everything, so AppArmor has nothing to mediate; asking
       it fails where /sys is read-only (a sandboxed agent), refusing every call. -->
  <apparmor mode="disabled"/>
  ${serviceDir ? `<servicedir>${serviceDir}</servicedir>` : ''}
  <policy context="default">
    <allow send_destination="*" eavesdrop="true"/>
    <allow eavesdrop="true"/>
    <allow own="*"/>
  </policy>
</busconfig>
`;
}

/**
 * A services dir under tmp that activates only dconf-service, for a bus
 * whose clients store settings: started by that bus, it writes the
 * session's own XDG_CONFIG_HOME.
 * @returns {string} the dir, for startBus
 */
export function dconfServiceDir(tmp) {
    const dir = path.join(tmp, 'services');
    fs.mkdirSync(dir, {mode: 0o700});
    fs.copyFileSync('/usr/share/dbus-1/services/ca.desrt.dconf.service', path.join(dir, 'ca.desrt.dconf.service'));
    return dir;
}

/**
 * @param {string} dir temporary dir for the socket and config
 * @param {string} name distinguishes several buses in one dir
 * @param {Record<string, string>} env from isolatedEnv()
 * @param {string|null} serviceDir the only activatable services, or none
 */
export async function startBus(dir, name, env, serviceDir) {
    const socketDir = path.join(dir, `${name}-socket`);
    fs.mkdirSync(socketDir, {mode: 0o700});
    const configPath = path.join(dir, `${name}.conf`);
    fs.writeFileSync(configPath, busConfig(socketDir, serviceDir));
    const daemon = spawnTied('dbus-daemon',['--config-file', configPath, '--nofork', '--print-address=1'],
        {env, stdio: ['ignore', 'pipe', 'inherit']});
    const address = await new Promise((resolve, reject) => {
        daemon.once('error', reject);
        daemon.stdout.once('data', data => resolve(data.toString().trim()));
    });
    return {daemon, address};
}
