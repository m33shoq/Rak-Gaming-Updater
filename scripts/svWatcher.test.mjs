import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import { mkdtemp, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { once, EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

test('SavedVariables survives the first login, folder replacement and a closed watcher', async t => {
	const root = await mkdtemp(path.join(tmpdir(), 'rg-watcher-'));
	const retail = path.join(root, '_retail_');
	const sv = path.join(retail, 'WTF', 'Account', 'TEST', 'SavedVariables');
	const file = path.join(sv, 'Addon.lua');
	const events = new EventEmitter();
	await mkdir(retail);
	globalThis.host = { wow: root };
	const stubs = {
		'./wowPathUtility': 'export const getWoWPath = async () => host.wow;',
		'@/main/store': 'export default { onDidChange(key, callback) { host.reload = callback; } };',
		'electron-log/main': 'export default { debug(){}, info(){}, warn(){}, error(){} };',
	};
	const vite = await createServer({
		configFile: false, root: fileURLToPath(new URL('../app/', import.meta.url)),
		plugins: [{
			name: 'test-sv', enforce: 'pre',
			resolveId(id) { if (Object.hasOwn(stubs, id)) return '\0' + id; },
			load(id) { if (id.startsWith('\0')) return stubs[id.slice(1)]; },
		}],
		ssr: { noExternal: ['electron-log'] },
		server: { middlewareMode: true, ws: false, watch: null },
		optimizeDeps: { noDiscovery: true },
	});
	t.after(async () => {
		host.wow = null;
		host.reload?.();
		await vite.close();
		delete globalThis.host;
		await rm(root, { recursive: true, force: true });
	});

	let current;
	const watch = fs.watch;
	t.mock.method(fs, 'watch', (folder, listener) => {
		const watcher = watch(folder, listener);
		if (folder === retail) events.emit('ready');
		if (folder === sv) current = watcher;
		return watcher;
	});
	const { RegisterSVCallback } = await vite.ssrLoadModule('/main/svWatcher.ts');
	const next = name => once(events, name, { signal: AbortSignal.timeout(8000) });
	const ready = next('ready');
	RegisterSVCallback('Addon', 'Data', (_, data) => events.emit(String(data?.revision)));
	await ready;

	const first = next('1');
	await mkdir(sv, { recursive: true });
	await writeFile(file, 'Data = { revision = 1 }');
	await first;
	const original = current;

	const replacement = next('2');
	await rename(sv, sv + '-old');
	await mkdir(sv);
	await writeFile(file, 'Data = { revision = 2 }');
	await replacement;
	assert.notEqual(current, original);

	const failed = current;
	const restored = next('2');
	failed.close();
	failed.emit('error', new Error('Simulated watcher failure'));
	await restored;
	assert.notEqual(current, failed);

	const edited = next('3');
	await writeFile(file, 'Data = { revision = 3 }');
	await edited;
});
