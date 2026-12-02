import assert from 'node:assert/strict';
import test from 'node:test';
import { createBrowserRuntime } from './runtime.mjs';
import { decodeEntry } from '../../src/tauri/main/services/cloud-sync/browser-format.js';

test('cloud captures detect direct localStorage edits, removals and account changes', async t => {
    const { window, load } = await createBrowserRuntime();
    t.after(() => window.happyDOM.close());
    let streamed = 0;
    window.Blob = class extends Blob {
        stream() {
            streamed += this.size;
            return super.stream();
        }
    };
    let inventory;
    let frames;
    let finish;
    const storage = (await load('tauri/main/services/cloud-sync/browser-storage.js')).namespace
        .createBrowserStorageSync(async request => {
            switch (request.action) {
                case 'begin':
                    inventory = Array.from(request.entries);
                    frames = [];
                    return 'batch';
                case 'append':
                    frames.push(Buffer.from(request.data, 'base64'));
                    return;
                case 'finish': return finish?.();
                case 'abort': return;
                default: throw new Error(request.action);
            }
        });
    const value = 'x'.repeat(1024 * 1024);
    const readValue = async () => (await decodeEntry(new Blob(frames))).metadata.value;
    window.localStorage.setItem('extension-data', value);
    window.localStorage.setItem('tt:chatStoryShare', '0.55');
    await storage.capture();
    assert.equal(inventory.length, 1, 'the tablet column width stays on this device');
    const [id] = inventory;
    assert.equal(await readValue(), value);

    streamed = 0;
    await storage.capture();
    assert.deepEqual(inventory, [id]);
    assert.equal(frames.length, 0);
    assert.equal(streamed, 0, 'Idle localStorage data must not be read again for hashing');

    window.localStorage.setItem('extension-data', 'y' + value.slice(1));
    finish = () => { throw new Error('disk full'); };
    await assert.rejects(storage.capture(), /disk full/);
    finish = undefined;
    await storage.capture();
    assert.equal(await readValue(), 'y' + value.slice(1));

    window.localStorage.removeItem('extension-data');
    await storage.capture();
    assert.deepEqual(inventory, []);
    window.localStorage.setItem('extension-data', '');
    finish = () => storage.reset();
    await storage.capture();
    assert.equal(await readValue(), '');
    finish = undefined;
    await storage.capture();
    assert.equal(await readValue(), '', 'A late finish from the old account cannot seed the new account');
});
