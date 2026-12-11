import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {promisify} from 'node:util';

const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('the store names each run\'s lead vocal and prunes only the song\'s other runs and partial files', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lyrics-overlay-store-'));
    try {
        const driver = path.join(tmp, 'driver.js');
        fs.writeFileSync(driver, `
import GLib from 'gi://GLib';
import {JsonStore} from ${JSON.stringify(`file://${path.join(root, 'service', 'store.js')}`)};
const store = new JsonStore(${JSON.stringify(path.join(tmp, 'state'))});
const vocals = GLib.build_filenamev([store.root, 'vocals']);
const names = ['songAAAAAA1.5.flac', 'songAAAAAA1.7.flac', 'songAAAAAA1.flac', 'songAAAAAA12.5.flac',
    'songBBBBBB1.5.flac', '.songAAAAAA1.9.flac.partial.flac', '.songCCCCCC1.3.flac.partial.flac', 'notes.txt'];
for (const name of names)
    GLib.file_set_contents(GLib.build_filenamev([vocals, name]), 'x');
const list = () => {
    const dir = GLib.Dir.open(vocals, 0);
    const out = [];
    for (let name = dir.read_name(); name !== null; name = dir.read_name())
        out.push(name);
    dir.close();
    return out.sort();
};
const out = {path: store.leadVocalPath('songAAAAAA1', 7), ids: store.leadVocalVideoIds()};
out.prunedKeep = store.pruneLeadVocals('songAAAAAA1', 7);
out.afterKeep = list();
out.prunedAll = store.pruneLeadVocals('songAAAAAA1', null);
out.afterAll = list();
for (const name of list())
    GLib.unlink(GLib.build_filenamev([vocals, name]));
GLib.rmdir(vocals);
out.prunedMissing = store.pruneLeadVocals('songAAAAAA1', null);
for (const bad of [0, -1, 1.5, null]) {
    try {
        store.leadVocalPath('songAAAAAA1', bad);
        out.badRunAccepted = bad;
    } catch {}
}
print(JSON.stringify(out));
`);
        const {stdout} = await execFileAsync('gjs', ['-m', driver], {timeout: 15_000});
        const out = JSON.parse(stdout);
        assert.equal(out.path, path.join(tmp, 'state', 'vocals', 'songAAAAAA1.7.flac'));
        assert.deepEqual(out.ids, ['songAAAAAA1', 'songAAAAAA12', 'songBBBBBB1', 'songCCCCCC1'], 'a pre-run bare name is no kept vocal');
        assert.equal(out.prunedKeep, 2);
        assert.deepEqual(out.afterKeep, ['.songCCCCCC1.3.flac.partial.flac', 'notes.txt', 'songAAAAAA1.7.flac', 'songAAAAAA1.flac',
            'songAAAAAA12.5.flac', 'songBBBBBB1.5.flac'], 'other songs, a longer id and a bare name stay');
        assert.equal(out.prunedAll, 1);
        assert.ok(!out.afterAll.includes('songAAAAAA1.7.flac'));
        assert.equal(out.prunedMissing, 0, 'a deleted vocals folder holds nothing to prune');
        assert.equal(out.badRunAccepted, undefined);
    } finally {
        fs.rmSync(tmp, {recursive: true, force: true});
    }
});
