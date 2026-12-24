import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import nativeFs, { createWriteStream } from 'node:fs';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ZipArchive } from 'archiver';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createSSRApp } from 'vue';
import { renderToString } from 'vue/server-renderer';
import { createI18n } from 'vue-i18n';
import { createPinia } from 'pinia';

const root = await fs.mkdtemp(path.join(tmpdir(), 'rg-install-tests-'));
const messages = [];
globalThis.host = { root, messages };
const stubs = {
	electron: `export const app = { getPath: () => host.root, getName: () => 'test' };
		export const net = { fetch: (...args) => host.fetch(...args), request: () => host.request };
		export const dialog = {}, Notification = { isSupported: () => false };
		export const ipcMain = { handle(key, callback) { host.handlers.set(key, callback); }, on(key, callback) { host.handlers.set(key, callback); },
			removeListener() {}, removeHandler() {} };`,
	'electron-log/main': 'export default {info(){}, warn(){}, error(){}, debug(){}};',
	'electron-log/renderer': 'export default {info(){}, warn(){}, error(){}};',
	'./MainWindowWrapper': 'export default {webContents: {isDestroyed: () => false, send(...args){host.messages.push(args)}}};',
	'./wowPathUtility': 'export const getWoWPath = async () => host.wow;',
	'./store': "export default {get(key){return key==='authToken' ? 'test-only' : host[key]},set(key,value){host[key]=value}};",
	'./serverEndpoints': `export const SERVER_DOWNLOAD_ENDPOINT = 'https://updater.invalid/download',
		SERVER_EXISTING_FILES_ENDPOINT = 'https://updater.invalid/files', SERVER_UPLOADS_ENDPOINT = 'https://updater.invalid/upload';`,
};
const vite = await createServer({
	configFile: false, root: fileURLToPath(new URL('../app/', import.meta.url)),
	resolve: { alias: { '@': fileURLToPath(new URL('../app/', import.meta.url)) } },
	plugins: [vue(), {
		name: 'test-electron', enforce: 'pre',
		resolveId(id) {
			if (id.endsWith('/main/serverEndpoints')) return '\0./serverEndpoints';
			if (Object.hasOwn(stubs, id)) return '\0' + id;
		},
		load(id) { if (id.startsWith('\0')) return stubs[id.slice(1)]; },
	}],
	ssr: { noExternal: ['electron', 'electron-log'] },
	server: { middlewareMode: true, hmr: false, ws: false, watch: null },
	optimizeDeps: { noDiscovery: true },
});
after(async () => {
	await vite.close();
	delete globalThis.host;
	await fs.rm(root, { recursive: true, force: true });
});
const { installArchive, getInstallDirectory } = await vite.ssrLoadModule('/main/addonInstallation.ts');
const { AddonUpdateService } = await vite.ssrLoadModule('/main/addonUpdateService.ts');
const { AddonCatalog } = await vite.ssrLoadModule('/main/addonCatalog.ts');
const { FileManagementService } = await vite.ssrLoadModule('/main/fileManagement.ts');
const { inspectUpload, matchesInstallation } = await vite.ssrLoadModule('/main/fileDataUtility.ts');
const { isSameFile } = await vite.ssrLoadModule('/fileDataIdentity.ts');

async function packageInfo(zip) {
	const directory = await fs.mkdtemp(path.join(root, 'inspect-'));
	const metadata = await inspectUpload(zip, directory);
	return { ...metadata, relativePath: 'AddOns', displayName: path.basename(zip), timestamp: (await fs.stat(zip)).mtimeMs / 1000 };
}
const { IPC_EVENTS, SOCKET_EVENTS } = await vite.ssrLoadModule('/events.ts');

async function archive(directory, populate) {
	const file = path.join(directory, 'package.zip');
	const output = createWriteStream(file);
	const zip = new ZipArchive();
	zip.pipe(output);
	populate(zip);
	await zip.finalize();
	await finished(output);
	return file;
}

async function fixture() {
	const wow = await fs.mkdtemp(path.join(root, 'game-'));
	const target = path.join(wow, 'AddOns');
	await fs.mkdir(path.join(target, 'Addon'), { recursive: true });
	await fs.mkdir(path.join(target, 'Plugin'));
	await fs.writeFile(path.join(target, 'Addon', 'old.lua'), 'old');
	await fs.writeFile(path.join(target, 'Plugin', 'config.lua'), 'keep');
	await fs.writeFile(path.join(target, 'Plugin', 'plugin.lua'), 'old plugin');
	const zip = await archive(wow, zip => {
		zip.append('new', { name: 'Addon/main.lua' });
		zip.append('new plugin', { name: 'Plugin/plugin.lua' });
	});
	const fileData = await packageInfo(zip);
	const read = name => fs.readFile(path.join(target, name), 'utf8');
	return { wow, target, fileData, zip, read };
}

test('primary folder is replaced and companion files are merged', async () => {
	const { wow, target, fileData, zip, read } = await fixture();
	await installArchive(wow, fileData, zip);
	assert.deepEqual(await fs.readdir(target), ['Addon', 'Plugin']);
	assert.deepEqual(await fs.readdir(path.join(target, 'Addon')), ['main.lua']);
	assert.equal(await read('Addon/main.lua'), 'new');
	assert.equal(await read('Plugin/config.lua'), 'keep');
	assert.equal(await read('Plugin/plugin.lua'), 'new plugin');
});

test('live checks detect renamed primary files and changes inside shared companion folders', async () => {
	const { wow, target } = await fixture();
	const zip = await archive(wow, zip => {
		zip.append('metadata', { name: 'Addon/Addon.toc' });
		zip.append('library', { name: 'Plugin/lib/main.lua' });
	});
	const file = await packageInfo(zip);
	const primary = path.join(target, 'Addon');
	const library = path.join(target, 'Plugin/lib/main.lua');
	const matches = () => matchesInstallation(wow, primary, file);
	await installArchive(wow, file, zip);
	await fs.writeFile(path.join(target, 'Plugin/lib/user.lua'), 'unrelated');
	assert.equal(await matches(), true);
	await fs.rename(path.join(primary, 'Addon.toc'), path.join(primary, 'Other.toc'));
	assert.equal(await matches(), false);
	await fs.rename(path.join(primary, 'Other.toc'), path.join(primary, 'Addon.toc'));
	await fs.writeFile(library, 'modified');
	assert.equal(await matches(), false);
	await fs.unlink(library);
	assert.equal(await matches(), false);
	await installArchive(wow, file, zip);
	assert.equal(await matches(), true);
	assert.equal(await fs.readFile(path.join(target, 'Plugin/lib/user.lua'), 'utf8'), 'unrelated');
	const key = Object.keys(host.installedPackages).find(key => host.installedPackages[key].packageHash === file.packageHash);
	delete host.installedPackages[key];
	assert.equal(await matches(), false);
});

test('archive and hash failures leave the installed files intact', async () => {
	const { wow, target, fileData, zip, read } = await fixture();
	await assert.rejects(installArchive(wow, { ...fileData, hash: 'bad' }, zip), /does not match/);
	await fs.writeFile(zip, 'incomplete');
	await assert.rejects(installArchive(wow, fileData, zip));
	assert.equal(await read('Addon/old.lua'), 'old');
	assert.deepEqual(await fs.readdir(target), ['Addon', 'Plugin']);
});

test('a single Lua file is replaced only after ZIP integrity validation', async () => {
	const { wow, target, read } = await fixture();
	const zip = await archive(wow, zip => zip.append('sample script', { name: 'Example.lua', store: true }));
	const fileData = await packageInfo(zip);
	await fs.writeFile(path.join(target, 'Example.lua'), 'previous');
	const bytes = await fs.readFile(zip);
	const index = bytes.indexOf('sample script');
	assert.ok(index > 0);
	const damaged = Buffer.from(bytes);
	damaged[index] ^= 1;
	await fs.writeFile(zip, damaged);
	await assert.rejects(installArchive(wow, fileData, zip), /CRC mismatch/);
	assert.equal(await read('Example.lua'), 'previous');
	await fs.writeFile(zip, bytes);
	await installArchive(wow, fileData, zip);
	assert.equal(await read('Example.lua'), 'sample script');
	assert.equal(await matchesInstallation(wow, path.join(target, 'Example.lua'), fileData), true);
});

test('a single-root package matches files installed before receipts existed', async () => {
	const { wow, target, zip, fileData } = await fixture();
	const location = path.join(target, 'Addon');
	await installArchive(wow, { ...fileData, packageHash: undefined }, zip);
	const single = await packageInfo(await archive(wow, z => z.append('new', { name: 'Addon/main.lua' })));
	assert.equal(await matchesInstallation(wow, location, single), true);
	assert.equal(await matchesInstallation(wow, location, fileData), false);
	await fs.rename(path.join(location, 'main.lua'), path.join(location, 'other.lua'));
	assert.equal(await matchesInstallation(wow, location, single), false);
});

test('replacing a bundle with a single root clears only its companion record', async () => {
	const { wow, target, zip, fileData } = await fixture();
	const before = { ...host.installedPackages };
	await installArchive(wow, fileData, zip);
	assert.equal(Object.keys(host.installedPackages).length, Object.keys(before).length + 1);
	const singleZip = await archive(wow, z => z.append('new', { name: 'Addon/main.lua' }));
	const single = await packageInfo(singleZip);
	await installArchive(wow, single, singleZip);
	assert.deepEqual(host.installedPackages, before);
	assert.equal(await matchesInstallation(wow, path.join(target, 'Addon'), single), true);
});

test('manual retry is available after transfer failure, never for an ineligible package', async () => {
	const { fileData, wow, zip } = await fixture();
	const service = new FileManagementService(new EventEmitter());
	const updates = new AddonUpdateService(service);
	host.wow = null;
	let requests = 0;
	host.fetch = async () => {
		if (++requests === 1) throw new Error('Offline');
		return new Response(await fs.readFile(zip));
	};
	await updates.reconcile([fileData]);
	const row = updates.entries[0];
	assert.deepEqual(row.state, { status: 'nopathset', canInstall: false });
	await updates.install(fileData);
	assert.equal(requests, 0);
	host.wow = wow;
	await updates.rescan();
	assert.deepEqual(row.state, { status: 'update', canInstall: true });
	await updates.install(fileData);
	assert.deepEqual(row.state, { status: 'downloaderror', canInstall: true, error: 'Offline' });
	await updates.reconcile([{ ...fileData }]);
	assert.equal(requests, 1);
	const retry = updates.install(fileData);
	assert.deepEqual(row.state, { status: 'downloading', canInstall: false, percent: null });
	await updates.install(fileData);
	await retry;
	assert.deepEqual(row.state, { status: 'uptodate', canInstall: false });
	await updates.install(fileData);
	assert.equal(requests, 2);
});

test('auto-update is once per destination and respects an explicit manual version', async t => {
	const { fileData, wow, zip } = await fixture();
	const older = { ...fileData, timestamp: 1 };
	const olderBytes = await fs.readFile(zip);
	const newerZip = await archive(wow, z => z.append('latest', { name: 'Addon/main.lua' }));
	const newer = { ...await packageInfo(newerZip), timestamp: 2, relativePath: './addons/' };
	const other = { ...older, relativePath: 'Other' };
	const sent = [];
	host.wow = wow;
	host.autoUpdate = true;
	t.after(() => { delete host.autoUpdate; });
	host.fetch = async url => {
		const hash = new URL(url).pathname.split('/').pop();
		sent.push(hash);
		return new Response(hash === newer.hash ? await fs.readFile(newerZip) : olderBytes);
	};
	const updates = new AddonUpdateService(new FileManagementService(new EventEmitter()));
	const install = t.mock.method(updates, 'install');
	await updates.reconcile([newer, older, other]);
	await Promise.all(install.mock.calls.map(call => call.result));
	assert.deepEqual(sent.sort(), [newer.hash, other.hash].sort());
	assert.deepEqual(updates.entries.map(row => row.state.status), ['uptodate', 'update', 'uptodate']);
	await updates.install(older);
	assert.deepEqual(updates.entries.map(row => row.state.status), ['update', 'uptodate', 'uptodate']);
	await updates.reconcile([newer, older, other]);
	assert.equal(install.mock.callCount(), 3);
	assert.equal(sent.at(-1), older.hash);
});

test('enabling auto-update rechecks only pending latest packages, even without a new catalog', async t => {
	const { wow, fileData, zip, read } = await fixture();
	const current = { ...fileData, relativePath: 'Current' };
	const older = { ...fileData, hash: 'other', timestamp: 0 };
	await installArchive(wow, current, zip);
	host.wow = wow;
	host.fetch = async () => new Response(await fs.readFile(zip));
	const installer = new FileManagementService(new EventEmitter());
	const updates = new AddonUpdateService(installer);
	const install = t.mock.method(updates, 'install');
	await updates.reconcile([fileData, older, current]);
	assert.equal(install.mock.callCount(), 0);
	host.autoUpdate = true;
	t.after(() => { delete host.autoUpdate; });
	const scan = t.mock.method(installer, 'readInstallationStatus');
	await updates.resumeAutomaticUpdates('enabled');
	await updates.resumeAutomaticUpdates('reconnected');
	assert.equal(install.mock.callCount(), 1);
	await install.mock.calls[0].result;
	assert.equal(await read('Addon/main.lua'), 'new');
	assert.equal(scan.mock.callCount(), 3); // One pending version, then verify both at that path.
	await updates.resumeAutomaticUpdates('reconnected');
	assert.equal(scan.mock.callCount(), 3);
});

test('reconnect recovers an interrupted automatic transfer once, only while enabled', async t => {
	const { wow, fileData, zip, read } = await fixture();
	host.wow = wow;
	host.autoUpdate = true;
	t.after(() => { delete host.autoUpdate; });
	const socket = new EventEmitter();
	socket.connected = false;
	const installer = new FileManagementService(socket);
	const updates = new AddonUpdateService(installer);
	const install = t.mock.method(updates, 'install');
	host.fetch = async () => { throw new Error('Lost connection'); };
	await updates.reconcile([fileData]);
	await install.mock.calls[0].result;
	assert.equal(updates.entries[0].state.status, 'downloaderror');
	const scan = t.mock.method(installer, 'readInstallationStatus');
	await updates.reconcile([{ ...fileData }]);
	host.autoUpdate = false;
	await updates.resumeAutomaticUpdates('reconnected');
	assert.equal(scan.mock.callCount(), 0);
	host.autoUpdate = socket.connected = true;
	host.fetch = async () => new Response(await fs.readFile(zip));
	await updates.resumeAutomaticUpdates('reconnected');
	await install.mock.calls[1].result;
	await updates.resumeAutomaticUpdates('reconnected');
	assert.equal(await read('Addon/main.lua'), 'new');
	assert.equal(install.mock.callCount(), 2);
	assert.equal(scan.mock.callCount(), 2);
});

test('a reconnect during socket download cleanup cannot lose the retry', async t => {
	const { wow, fileData, zip } = await fixture();
	host.wow = wow;
	host.autoUpdate = true;
	t.after(() => { delete host.autoUpdate; });
	const socket = new EventEmitter();
	socket.connected = true;
	socket.timeout = () => socket;
	socket.emitWithAck = async () => ({ error: 'link unavailable' });
	const updates = new AddonUpdateService(new FileManagementService(socket));
	const install = t.mock.method(updates, 'install');
	host.fetch = async () => { throw new Error('Offline'); };
	socket.once(SOCKET_EVENTS.UPDATER_DOWNLOAD_REQUEST, () => {
		socket.connected = false;
		socket.emit('disconnect');
		socket.connected = true;
		host.fetch = async () => new Response(await fs.readFile(zip));
		void updates.resumeAutomaticUpdates('reconnected');
	});
	await updates.reconcile([fileData]);
	await install.mock.calls[0].result;
	assert.equal(install.mock.callCount(), 2);
	await install.mock.calls[1].result;
	assert.equal(updates.entries[0].state.status, 'uptodate');
});

test('reconnect never retries manual, corrupt archive or local publication failures', async t => {
	const { wow, fileData, zip } = await fixture();
	host.wow = wow;
	t.after(() => { delete host.autoUpdate; });
	const updates = new AddonUpdateService(new FileManagementService(new EventEmitter()));
	host.fetch = async () => { throw new Error('Lost connection'); };
	await updates.reconcile([fileData]);
	const install = t.mock.method(updates, 'install');
	await updates.install(fileData);
	host.autoUpdate = true;
	await updates.resumeAutomaticUpdates('reconnected');
	assert.equal(install.mock.callCount(), 1);
	host.fetch = async () => new Response('not a ZIP');
	await updates.rescan();
	await install.mock.calls[1].result;
	await updates.resumeAutomaticUpdates('reconnected');
	assert.equal(install.mock.callCount(), 2);
	host.fetch = async () => new Response(await fs.readFile(zip));
	t.mock.method(fs, 'rename', async () => { throw new Error('Busy'); });
	await updates.rescan();
	await install.mock.calls[2].result;
	await updates.resumeAutomaticUpdates('reconnected');
	assert.equal(install.mock.callCount(), 3);
	assert.equal(updates.entries[0].state.error, 'Busy');
});

test('a late folder scan cannot change eligibility or start a download for the next folder', async t => {
	const { wow, fileData } = await fixture();
	const service = new FileManagementService(new EventEmitter());
	const updates = new AddonUpdateService(service);
	const delayed = Promise.withResolvers();
	const install = t.mock.method(service, 'downloadAndInstall');
	host.autoUpdate = true;
	t.after(() => { delete host.autoUpdate; });
	host.wow = delayed.promise;
	const first = updates.reconcile([fileData]);
	host.wow = null;
	await updates.rescan();
	delayed.resolve(wow);
	await first;
	assert.deepEqual(updates.entries[0].state, { status: 'nopathset', canInstall: false });
	assert.equal(install.mock.callCount(), 0);
});

test('a failed eligibility check disables installation until a successful rescan', async t => {
	const { fileData, wow } = await fixture();
	host.wow = wow;
	const service = new FileManagementService(new EventEmitter());
	const updates = new AddonUpdateService(service);
	const scan = t.mock.method(service, 'readInstallationStatus', async () => { throw new Error('Access denied'); });
	await updates.reconcile([fileData]);
	assert.deepEqual(updates.entries[0].state, { status: 'downloaderror', error: 'Access denied', canInstall: false });
	scan.mock.restore();
	await updates.reconcile([fileData], true);
	assert.equal(updates.entries[0].state.canInstall, true);
});

test('a manual refresh checks idle files without starting a second transfer or losing progress', async t => {
	const { fileData, wow, zip } = await fixture();
	const other = { ...fileData, fileName: 'Missing' };
	host.wow = wow;
	const response = Promise.withResolvers();
	const started = Promise.withResolvers();
	const fetch = t.mock.fn(() => { started.resolve(); return response.promise; });
	host.fetch = fetch;
	const service = new FileManagementService(new EventEmitter());
	const checks = t.mock.method(service, 'readInstallationStatus');
	const updates = new AddonUpdateService(service);
	await updates.reconcile([fileData, other]);
	const active = updates.install(fileData);
	await started.promise;
	const job = updates.entries[0].state;
	assert.equal(job.status, 'downloading');
	assert.equal(job.canInstall, false);
	await updates.reconcile([{ ...fileData, publicationId: 'new-listing' }, other], true);
	await updates.install(fileData);
	assert.equal(checks.mock.callCount(), 3);
	assert.equal(updates.entries[0].state, job);
	assert.equal(updates.entries[1].state.status, 'install');
	assert.equal(fetch.mock.callCount(), 1);
	response.resolve(new Response(await fs.readFile(zip)));
	await active;
	assert.equal(checks.mock.callCount(), 4);
	assert.equal(updates.entries[0].state.status, 'uptodate');
});

test('removing an active version releases the remaining version at that destination', async () => {
	const { wow, fileData, zip, read } = await fixture();
	host.wow = wow;
	const response = Promise.withResolvers();
	const started = Promise.withResolvers();
	host.fetch = () => { started.resolve(); return response.promise; };
	const older = { ...fileData, hash: 'older', timestamp: 0 };
	const updates = new AddonUpdateService(new FileManagementService(new EventEmitter()));
	await updates.reconcile([fileData, older]);
	const active = updates.install(fileData);
	await started.promise;
	await updates.reconcile([older]);
	const state = updates.entries[0].state;
	response.resolve(new Response(await fs.readFile(zip)));
	await active;
	assert.deepEqual(state, { status: 'update', canInstall: true });
	assert.equal(updates.entries[0].state, state);
	assert.equal(await read('Addon/old.lua'), 'old');
});

test('a second ZIP waits for the first live move before entering installation', async t => {
	const { wow, fileData, zip } = await fixture();
	const first = await fs.readFile(zip);
	const otherZip = await archive(wow, z => z.append('other', { name: 'AnotherAddon/main.lua' }));
	const other = await packageInfo(otherZip);
	const second = await fs.readFile(otherZip);
	host.wow = wow;
	host.fetch = async url => new Response(url.includes(fileData.hash) ? first : second);
	const moving = Promise.withResolvers();
	const release = Promise.withResolvers();
	const queued = Promise.withResolvers();
	const rename = fs.rename;
	t.mock.method(fs, 'rename', async (from, to) => {
		await rename(from, to);
		moving.resolve();
		await release.promise;
	});
	const service = new FileManagementService(new EventEmitter());
	const download = service.downloadAndInstall.bind(service);
	t.mock.method(service, 'downloadAndInstall', (file, progress) => download(file, state => {
		progress(state);
		if (file.fileName === 'AnotherAddon' && state.status === 'queued') queued.resolve();
	}));
	const updates = new AddonUpdateService(service);
	await updates.reconcile([fileData, other]);
	const firstInstall = updates.install(fileData);
	await moving.promise;
	const secondInstall = updates.install(other);
	await queued.promise;
	assert.deepEqual(updates.entries.map(row => row.state.status), ['installing', 'queued']);
	assert.equal(service.isBusy, true);
	release.resolve();
	await Promise.all([firstInstall, secondInstall]);
	assert.deepEqual(updates.entries.map(row => row.state.status), ['uptodate', 'uptodate']);
	assert.equal(service.isBusy, false);
});

test('replacement during live moves rechecks the new version after the old install settles', async t => {
	const { fileData, wow, zip, read } = await fixture();
	const firstZip = await fs.readFile(zip);
	const path = await archive(wow, z => z.append('replacement', { name: 'Addon/main.lua' }));
	const replacement = await packageInfo(path);
	const secondZip = await fs.readFile(path);
	const moving = Promise.withResolvers();
	const resume = Promise.withResolvers();
	const rename = fs.rename;
	t.mock.method(fs, 'rename', async (from, to) => {
		await rename(from, to);
		moving.resolve();
		await resume.promise;
	});
	let requests = 0;
	host.wow = wow;
	host.fetch = async () => new Response(++requests === 1 ? firstZip : secondZip);
	const service = new FileManagementService(new EventEmitter());
	const updates = new AddonUpdateService(service);
	await updates.reconcile([fileData]);
	const first = updates.install(fileData);
	await moving.promise;
	assert.equal(updates.entries[0].state.status, 'installing');
	host.autoUpdate = true;
	t.after(() => { delete host.autoUpdate; });
	const install = t.mock.method(updates, 'install');
	const scan = updates.reconcile([replacement]);
	assert.equal(updates.entries[0].state.status, 'checking');
	resume.resolve();
	await Promise.all([first, scan]);
	assert.equal(install.mock.callCount(), 1);
	await install.mock.calls[0].result;
	assert.equal(await read('Addon/main.lua'), 'replacement');
	assert.deepEqual(updates.entries[0].state, { status: 'uptodate', canInstall: false });
	assert.equal(requests, 2);
});

test('failure during companion update rolls back all folders', async t => {
	const { wow, target, fileData, zip, read } = await fixture();
	const rename = fs.rename;
	t.mock.method(fs, 'rename', (from, to) => {
		if (from.endsWith(path.join('incoming', 'Plugin', 'plugin.lua'))) throw new Error('File busy');
		return rename(from, to);
	});
	await assert.rejects(installArchive(wow, fileData, zip), /File busy/);
	assert.deepEqual(await fs.readdir(target), ['Addon', 'Plugin']);
	assert.equal(await read('Addon/old.lua'), 'old');
	assert.equal(await read('Plugin/plugin.lua'), 'old plugin');
});

test('upload inspection and installation reject links and ambiguous file names', async () => {
	const { wow, fileData, read } = await fixture();
	for (const [populate, reason] of [
		[zip => zip.symlink('Addon/link', 'main.lua'), /symbolic link/],
		[zip => zip.append('a', { name: 'Addon/a' }).append('b', { name: 'Addon/A' }), /Duplicate/],
		[zip => zip.append('a', { name: 'Addon/CON.lua' }), /Invalid file name/],
	]) {
		const zip = await archive(wow, populate);
		await assert.rejects(packageInfo(zip), reason);
		await assert.rejects(installArchive(wow, fileData, zip), reason);
	}
	for (const relativePath of ['../outside', 'C:\\other', '\\\\server\\share']) {
		await assert.rejects(getInstallDirectory(wow, { ...fileData, relativePath }));
	}
	await assert.rejects(getInstallDirectory(wow, { ...fileData, fileName: '..' }));
	assert.equal(await read('Addon/old.lua'), 'old');
});

test('a slower download cannot overwrite a newer request for the same target', async () => {
	const { wow, fileData, zip, read } = await fixture();
	host.wow = wow;
	const older = await fs.readFile(zip);
	const latestZip = await archive(wow, zip => zip.append('latest', { name: 'Addon/main.lua' }));
	const newer = await packageInfo(latestZip);
	const latest = await fs.readFile(latestZip);
	const started = Promise.withResolvers();
	const response = Promise.withResolvers();
	host.fetch = async url => {
		if (!new URL(url).pathname.endsWith(fileData.hash)) return new Response(latest);
		started.resolve();
		return response.promise;
	};
	messages.length = 0;
	const service = new FileManagementService(new EventEmitter());
	const pending = service.downloadAndInstall(fileData);
	await started.promise;
	await service.downloadAndInstall({ ...newer, relativePath: './AddOns/', displayName: 'latest.zip' });
	assert.equal(await read('Addon/main.lua'), 'latest');
	messages.length = 0;
	response.resolve(new Response(older));
	await pending;
	assert.equal(await read('Addon/main.lua'), 'latest');
	assert.equal(await read('Plugin/plugin.lua'), 'old plugin');
	assert.deepEqual(messages, [[IPC_EVENTS.UPDATER_INSTALL_BUSY_CHANGED, false]]);
});

test('a delayed WoW folder lookup cannot resurrect an obsolete request', async () => {
	const { wow, fileData, zip, read } = await fixture();
	const lookup = Promise.withResolvers();
	const service = new FileManagementService(new EventEmitter());
	host.wow = lookup.promise;
	const requested = [];
	host.fetch = async url => {
		requested.push(url);
		return new Response(await fs.readFile(zip));
	};
	const earlier = service.downloadAndInstall({ ...fileData, hash: 'obsolete' });
	host.wow = wow;
	await service.downloadAndInstall(fileData);
	lookup.resolve(wow);
	await earlier;
	assert.equal(requested.length, 1);
	assert.equal(await read('Addon/main.lua'), 'new');
});

test('switching game folders allows the same download and discards its previous result', async () => {
	const previous = await fixture();
	const current = await fixture();
	const data = await fs.readFile(previous.zip);
	const started = Promise.withResolvers();
	const response = Promise.withResolvers();
	let requests = 0;
	host.fetch = async () => {
		if (++requests > 1) return new Response(data);
		started.resolve();
		return response.promise;
	};
	host.wow = previous.wow;
	const service = new FileManagementService(new EventEmitter());
	const pending = service.downloadAndInstall(previous.fileData);
	await started.promise;
	await service.downloadAndInstall(previous.fileData);
	assert.equal(requests, 1);
	host.wow = current.wow;
	await service.downloadAndInstall(previous.fileData);
	response.resolve(new Response(data));
	await pending;
	assert.equal(requests, 2);
	assert.equal(await previous.read('Addon/old.lua'), 'old');
	assert.equal(await current.read('Addon/main.lua'), 'new');
});

test('the folder stays locked until the last operation settles, including a retired download and a failure', async () => {
	const { wow, fileData, zip, read } = await fixture();
	const started = Promise.withResolvers();
	const response = Promise.withResolvers();
	host.wow = wow;
	messages.length = 0;
	host.fetch = async url => {
		if (new URL(url).pathname.endsWith('other')) throw new Error('offline');
		started.resolve();
		return response.promise;
	};
	const service = new FileManagementService(new EventEmitter());
	const busyEvents = () => messages.filter(([event]) => event === IPC_EVENTS.UPDATER_INSTALL_BUSY_CHANGED).map(([, busy]) => busy);
	const pending = service.downloadAndInstall(fileData);
	assert.equal(service.isBusy, true);
	await started.promise;
	await assert.rejects(service.downloadAndInstall({ ...fileData, fileName: 'Other', hash: 'other' }), /offline/);
	assert.equal(service.isBusy, true);
	service.retireFile(fileData);
	assert.deepEqual(busyEvents(), [true]);
	response.resolve(new Response(await fs.readFile(zip)));
	await pending;
	assert.equal(await read('Addon/old.lua'), 'old');
	assert.equal(service.isBusy, false);
	assert.deepEqual(busyEvents(), [true, false]);
	host.wow = null;
	await assert.rejects(service.downloadAndInstall(fileData), /WoW path/);
	assert.deepEqual(busyEvents(), [true, false, true, false]);
});

test('folder controls ignore stale initial lock state and preserve the path on cancel', async t => {
	const { effectScope } = await import('vue');
	const { useWoWPath } = await vite.ssrLoadModule('/renderer/composables/useWoWPath.ts');
	const snapshot = Promise.withResolvers();
	let listener, removed;
	const select = t.mock.fn(async () => undefined);
	globalThis.ipc = {
		on(channel, fn) { assert.equal(channel, IPC_EVENTS.UPDATER_INSTALL_BUSY_CHANGED); listener = fn; return 'sub'; },
		off(id) { removed = id; },
		invoke(channel) {
			if (channel === IPC_EVENTS.UPDATER_INSTALL_BUSY_GET) return snapshot.promise;
			if (channel === IPC_EVENTS.UPDATER_GET_WOW_PATH) return Promise.resolve('current');
			return select();
		},
	};
	t.after(() => { delete globalThis.ipc; });
	const scope = effectScope();
	const controls = scope.run(useWoWPath);
	listener(null, true);
	snapshot.resolve(false);
	await snapshot.promise;
	await controls.selectPath();
	assert.equal(select.mock.callCount(), 0);
	listener(null, false);
	await controls.selectPath();
	assert.equal(select.mock.callCount(), 1);
	assert.equal(controls.wowPath.value, 'current');
	scope.stop();
	assert.equal(removed, 'sub');
});

test('socket replacements supersede older rows, including rollback and late deletes', async () => {
	const { fileData } = await fixture();
	const sibling = { ...fileData, fileName: 'Sibling' };
	const replacement = { ...fileData, fileName: 'ADDON', relativePath: './addons/', timestamp: 1, hash: 'other' };
	const catalog = new AddonCatalog(() => {});
	host.fetch = async () => Response.json({ files: [fileData, fileData, sibling] });
	await catalog.refresh();
	assert.deepEqual(catalog.files, [fileData, sibling]);
	catalog.publish(replacement);
	assert.deepEqual(catalog.files, [sibling, replacement]);
	catalog.remove(fileData);
	catalog.publish({ ...replacement, publicationId: 'rollback' });
	catalog.remove({ ...replacement, publicationId: 'before' });
	assert.deepEqual(catalog.files, [sibling, { ...replacement, publicationId: 'rollback' }]);
});

test('internal refreshes check only changed packages and manual refresh scans every idle entry', async t => {
	const { fileData, wow } = await fixture();
	const service = new FileManagementService(new EventEmitter());
	const scans = t.mock.method(service, 'readInstallationStatus');
	const updates = new AddonUpdateService(service);
	let checking;
	const catalog = new AddonCatalog((files, rescan) => { checking = updates.reconcile(files, rescan); });
	const entries = Array.from({ length: 10 }, (_, i) => ({ ...fileData, fileName: 'Addon' + i }));
	host.wow = wow;
	host.fetch = async () => Response.json({ files: entries });
	await catalog.refresh();
	await checking;
	const stable = updates.entries[0];
	for (let i = 0; i < 5; i++) await catalog.refresh();
	entries[0].publicationId = 'restored';
	entries[1].packageHash = 'different';
	await catalog.refresh();
	await checking;
	assert.equal(updates.entries[0], stable);
	assert.equal(stable.file.publicationId, 'restored');
	assert.equal(updates.entries[1].file.packageHash, 'different');
	assert.equal(scans.mock.callCount(), 11);
	await catalog.refresh(true);
	await checking;
	assert.equal(scans.mock.callCount(), 21);
});

async function renderer(t) {
	const { useUploadedFilesStore } = await vite.ssrLoadModule('/renderer/store/UploadedFilesStore.ts');
	const listeners = new Map();
	const requested = [];
	globalThis.ipc = {
		on: (key, listener) => listeners.set(key, listener),
		send: (...args) => requested.push(args),
		invoke: async key => { assert.equal(key, IPC_EVENTS.PUSHER_UPLOADS_STATE_GET); return []; },
	};
	t.after(() => { delete globalThis.ipc; });
	const view = useUploadedFilesStore(createPinia());
	return { view, requested, send: (key, ...args) => listeners.get(key)(null, ...structuredClone(args)) };
}

test('the renderer restores active jobs, never infers a timeout and ignores progress for a retired package', async t => {
	const { fileData } = await fixture();
	const { view, requested, send } = await renderer(t);
	assert.deepEqual(requested, [[IPC_EVENTS.UPDATER_REQUEST_CATALOG]]);
	const active = { status: 'downloading', percent: 46, canInstall: false };
	send(IPC_EVENTS.UPDATER_CATALOG_CHANGED, [{ file: fileData, state: active }]);
	t.mock.timers.enable({ apis: ['Date'] });
	t.mock.timers.tick(60_000);
	assert.deepEqual(view.entries[0].state, active);
	send(IPC_EVENTS.UPDATER_INSTALL_CHANGED, fileData, { ...active, percent: 100 });
	assert.equal(view.entries[0].state.status, 'downloading');
	send(IPC_EVENTS.UPDATER_INSTALL_CHANGED, fileData, { status: 'queued', canInstall: false });
	assert.equal(view.entries[0].state.status, 'queued');
	const replacement = { ...fileData, hash: 'other' };
	const available = { status: 'update', canInstall: true };
	send(IPC_EVENTS.UPDATER_CATALOG_CHANGED, [{ file: replacement, state: available }]);
	send(IPC_EVENTS.UPDATER_INSTALL_CHANGED, fileData, { status: 'installing', canInstall: false });
	assert.deepEqual(view.entries[0].state, available);
	view.downloadFile(view.getFiles[0]);
	view.fetchFiles();
	assert.deepEqual(structuredClone(requested.slice(1)), [
		[IPC_EVENTS.UPDATER_DOWNLOAD_FILE, replacement],
		[IPC_EVENTS.UPDATER_REQUEST_CATALOG, true],
	]);
});

test('the updater tab renders real progress and retry availability in every locale', async t => {
	const { default: Tab } = await vite.ssrLoadModule('/renderer/components/TabUpdater.vue');
	const { useUploadedFilesStore } = await vite.ssrLoadModule('/renderer/store/UploadedFilesStore.ts');
	const { fileData } = await fixture();
	globalThis.ipc = {
		on() {}, off() {}, send() {}, invoke: async key => key === IPC_EVENTS.PUSHER_UPLOADS_STATE_GET ? [] : false,
	};
	globalThis.store = { get: async () => false, onSync() {} };
	t.after(() => { delete globalThis.ipc; delete globalThis.store; });
	const pinia = createPinia();
	const view = useUploadedFilesStore(pinia);
	const states = [
		{ status: 'downloading', percent: null, canInstall: false },
		{ status: 'downloading', percent: 100, canInstall: false },
		{ status: 'queued', canInstall: false },
		{ status: 'installing', canInstall: false },
		{ status: 'downloaderror', error: 'Offline', canInstall: true },
		{ status: 'downloaderror', error: 'Access denied', canInstall: false },
	];
	view.entries = states.map((state, i) => ({ file: { ...fileData, fileName: 'Addon' + i }, state }));
	for (const locale of ['en', 'ru', 'uk', 'ko']) {
		const strings = JSON.parse(await fs.readFile(new URL('../app/translations/' + locale + '.json', import.meta.url), 'utf8'));
		const app = createSSRApp(Tab).use(pinia).use(createI18n({ legacy: false, locale, messages: { [locale]: strings } }));
		const html = await renderToString(app);
		const buttons = Array.from(html.matchAll(/<button\b([^>]*)>\s*<span>([^<]+)<\/span>/g));
		assert.equal(buttons.length, states.length);
		assert.deepEqual(buttons.map(match => /\sdisabled(?:\s|=|$)/.test(match[1])), [true, true, true, true, false, true]);
		assert.deepEqual(buttons.map(match => match[2]), ['receiving', 'downloading', 'queued', 'installing', 'retry', 'checkfailed']
			.map(key => strings['downloadreason.' + key].replace('{percent}', '100')));
		for (const message of ['Offline', 'Access denied']) {
			assert.ok(html.includes(strings['downloadreason.downloaderror'].replace('{error}', message)));
		}
	}
});

test('reconnect confirms a missed publication only when the full package matches', async t => {
	ignoreRetentionTimers(t);
	const { fileData } = await fixture();
	const { view, send } = await renderer(t);
	const upload = { id: 'pending', fileData, status: 'unconfirmed' };
	const state = { status: 'checking', canInstall: false };
	send(IPC_EVENTS.PUSHER_UPLOAD_STATE_CALLBACK, upload);
	send(IPC_EVENTS.UPDATER_CATALOG_CHANGED, [{ file: { ...fileData, packageHash: 'other-version' }, state }]);
	assert.equal(view.getUploads.length, 1);
	send(IPC_EVENTS.UPDATER_CATALOG_CHANGED, [{ file: { ...fileData, publicationId: 'restored' }, state }]);
	assert.equal(view.getUploads.length, 0);
	send(IPC_EVENTS.PUSHER_UPLOAD_STATE_CALLBACK, upload);
	assert.equal(view.getUploads.length, 0);
});

function ignoreRetentionTimers(t) {
	const schedule = globalThis.setTimeout;
	t.mock.method(globalThis, 'setTimeout', (fn, ms, ...args) => {
		const timer = schedule(fn, ms, ...args);
		return ms >= 30_000 ? timer.unref() : timer;
	});
}

async function uploadService(catalog = new AddonCatalog(() => {})) {
	const { default: FileUploadService } = await vite.ssrLoadModule('/main/fileUploadService.ts');
	host.handlers = new Map();
	const window = {
		isDestroyed: () => false,
		webContents: { isDestroyed: () => false, send: (...args) => messages.push(args) },
	};
	return new FileUploadService({
		catalog, getAuthToken: () => 'test', getMainWindow: () => window,
		getRelativePath: () => 'AddOns', tempDirectory: root,
	});
}

test('an upload check cannot install the previous package over the selected live folder', async t => {
	ignoreRetentionTimers(t);
	const { wow, target, fileData, read } = await fixture();
	host.wow = wow;
	host.autoUpdate = true;
	t.after(() => { delete host.autoUpdate; });
	const updates = new AddonUpdateService(new FileManagementService(new EventEmitter()));
	const catalog = new AddonCatalog(files => updates.reconcile(files));
	const uploader = await uploadService(catalog);
	host.fetch = async () => new Response(null, { status: 503 });
	await assert.rejects(catalog.refresh(), /503/);
	host.fetch = async () => Response.json({ files: [fileData] });
	const send = t.mock.method(uploader, 'sendFile', async () => { throw new Error('Conflict'); });
	await uploader.uploadPath(path.join(target, 'Addon'));
	assert.equal(send.mock.callCount(), 1);
	assert.deepEqual(updates.entries, []);
	assert.equal(await read('Addon/old.lua'), 'old');
	// A duplicate is still rejected without transferring the same ZIP again.
	host.fetch = async () => Response.json({ files: [send.mock.calls[0].arguments[1]] });
	await uploader.uploadPath(path.join(target, 'Addon'));
	assert.equal(send.mock.callCount(), 1);
	assert.deepEqual(updates.entries, []);
});

test('a duplicate check preserves a new publication of the same ZIP while the list is in flight', async () => {
	const { fileData } = await fixture();
	const catalog = new AddonCatalog(() => {});
	catalog.publish({ ...fileData, publicationId: 'old' });
	const response = Promise.withResolvers();
	host.fetch = () => response.promise;
	const pending = catalog.checkForDuplicate(fileData);
	const current = { ...fileData, publicationId: 'current' };
	catalog.publish(current);
	response.resolve(Response.json({ files: [] }));
	await pending;
	assert.deepEqual(catalog.files, [current]);
});

test('upload confirmation ignores the old version and cannot undo a newer socket event', async () => {
	const { fileData } = await fixture();
	const uploaded = { ...fileData, hash: 'uploaded' };
	const newer = { ...fileData, hash: 'newer' };
	const catalog = new AddonCatalog(() => {});
	host.fetch = async () => Response.json({ files: [fileData] });
	await catalog.confirmUpload(uploaded);
	assert.deepEqual(catalog.files, []);
	const response = Promise.withResolvers();
	host.fetch = () => response.promise;
	const pending = catalog.confirmUpload(uploaded);
	catalog.publish(newer);
	response.resolve(Response.json({ files: [uploaded] }));
	await pending;
	assert.deepEqual(catalog.files, [newer]);
});

test('a list started before a replacement cannot restore retired files or lose a manual check', async () => {
	const { fileData } = await fixture();
	const replacement = { ...fileData, hash: 'new', timestamp: 1 };
	const older = Promise.withResolvers();
	const snapshots = [];
	const catalog = new AddonCatalog((files, rescan) => snapshots.push({ files, rescan }));
	let requests = 0;
	host.fetch = async () => ++requests === 1 ? older.promise : Response.json({ files: [replacement] });
	const pending = catalog.refresh(true);
	catalog.remove(fileData);
	catalog.publish(replacement);
	older.resolve(Response.json({ files: [fileData] }));
	await pending;
	assert.deepEqual(catalog.files, [replacement]);
	assert.equal(requests, 2);
	assert.deepEqual(snapshots.at(-1), { files: [replacement], rescan: true });
	assert.ok(snapshots.every(({ files }) => !files.some(entry => entry.hash === fileData.hash)));
});

test('a failed catalog read keeps the accepted list and does not turn a later upload into a full scan', async () => {
	const { fileData } = await fixture();
	const updates = [];
	const catalog = new AddonCatalog((files, rescan) => updates.push({ files, rescan }));
	catalog.publish(fileData);
	host.fetch = async () => Response.json({ files: null });
	await assert.rejects(catalog.refresh(true), /Invalid uploaded files/);
	assert.deepEqual(catalog.files, [fileData]);
	host.fetch = async () => Response.json({ files: [] });
	await catalog.refresh();
	assert.deepEqual(updates, [{ files: [fileData], rescan: false }, { files: [], rescan: false }]);
});

test('a stalled confirmation cannot extend the deadline and a late catalog read still reconciles', async t => {
	const { fileData } = await fixture();
	const catalog = new AddonCatalog(() => {});
	const service = await uploadService(catalog);
	const response = Promise.withResolvers();
	host.fetch = () => response.promise;
	t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
	const pending = service.waitForUploadedFileConfirmation(fileData);
	t.mock.timers.tick(120_000);
	assert.equal(await pending, false);
	response.resolve(Response.json({ files: [fileData] }));
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(catalog.files, [fileData]);
});

for (const [statusCode, code, expected] of [
	[503, 'UPLOAD_PUBLICATION_UNCONFIRMED', 'unconfirmed'],
	[502, 'UPLOAD_PUBLICATION_FAILED', 'error'],
	[409, undefined, 'error'],
]) {
	test('publication response ' + (code ?? statusCode) + ' reports ' + expected, async t => {
		ignoreRetentionTimers(t);
		const { view, send } = await renderer(t);
		messages.length = 0;
		const catalog = new AddonCatalog(files => messages.push([
			IPC_EVENTS.UPDATER_CATALOG_CHANGED, files.map(file => ({ file, state: { status: 'uptodate', canInstall: false } })),
		]));
		const service = await uploadService(catalog);
		const { fileData, zip } = await fixture();
		// The client missed a deletion before the admin retried the same ZIP.
		catalog.publish({ ...fileData, publicationId: 'retired' });
		const submitted = Promise.withResolvers();
		host.fetch = async () => Response.json({ files: [] });
		host.request = Object.assign(new EventEmitter(), { end: () => submitted.resolve() });
		const poll = t.mock.method(catalog, 'confirmUpload');
		const pending = service.uploadPath(zip);
		await submitted.promise;
		t.mock.timers.enable({ apis: ['Date'] });
		const response = Object.assign(new EventEmitter(), { statusCode });
		host.request.emit('response', response);
		response.emit('data', Buffer.from(JSON.stringify({ code, error: 'Upload failed' })));
		response.emit('end');
		t.mock.timers.tick(120_000);
		await pending;
		for (const message of messages) send(...message);
		assert.deepEqual(view.getFiles, []);
		assert.equal(view.getUploads.length, 1);
		const [state] = view.getUploads;
		assert.equal(state.status, expected);
		assert.equal(poll.mock.callCount(), expected === 'error' ? 0 : 1);
		if (expected === 'unconfirmed') {
			assert.equal(state.error, undefined);
			assert.equal(state.percent, 100);
		}
	});
}

test('a late upload response cannot republish a file that another admin already replaced', async t => {
	const catalog = new AddonCatalog(() => {});
	const service = await uploadService(catalog);
	const { fileData, zip } = await fixture();
	const replacement = { ...fileData, hash: 'new' };
	const submitted = Promise.withResolvers();
	let listed = [];
	host.fetch = async () => Response.json({ files: listed });
	host.request = Object.assign(new EventEmitter(), { end: () => submitted.resolve() });
	messages.length = 0;
	ignoreRetentionTimers(t);
	const pending = service.uploadPath(zip);
	await submitted.promise;
	catalog.publish(fileData);
	catalog.remove(fileData);
	catalog.publish(replacement);
	listed = [replacement];
	const response = Object.assign(new EventEmitter(), { statusCode: 200 });
	host.request.emit('response', response);
	response.emit('end');
	await pending;
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(catalog.files, [replacement]);
});

test('multi-root packages track companion-only changes', async () => {
	const { wow, target, zip, fileData } = await fixture();
	const bytes = await fs.readFile(zip);
	const newZip = await archive(wow, z => {
		z.append('new', { name: 'Addon/main.lua' });
		z.append('changed', { name: 'Plugin/plugin.lua' });
	});
	const next = await packageInfo(newZip);
	assert.equal(next.hash, fileData.hash);
	assert.equal(isSameFile(next, fileData), false);
	await assert.rejects(installArchive(wow, fileData, newZip), /does not match/);
	host.wow = wow;
	host.fetch = async () => new Response(bytes);
	await new FileManagementService(new EventEmitter()).downloadAndInstall(fileData);
	const location = path.join(target, 'Addon');
	assert.equal(await matchesInstallation(wow, location, fileData), true);
	assert.equal(await matchesInstallation(wow, location, next), false);
	assert.equal(await matchesInstallation(wow, location, { ...next, packageHash: undefined }), true);
	await fs.writeFile(path.join(location, 'main.lua'), 'local edits');
	assert.equal(await matchesInstallation(wow, location, fileData), false);
});

test('multi-folder uploads automatically replace the alphabetically first folder and send the validated snapshot', async t => {
	ignoreRetentionTimers(t);
	const { wow } = await fixture();
	const zip = await archive(wow, z => {
		z.append('main', { name: 'BossTimers/main.lua' });
		z.append('library', { name: 'AceSupport/util.lua' });
	});
	const snapshot = await fs.readFile(zip);
	const service = await uploadService();
	messages.length = 0;
	host.fetch = async () => {
		await fs.writeFile(zip, 'replaced by another program');
		return Response.json({ files: [] });
	};
	let submitted;
	host.request = Object.assign(new EventEmitter(), { end: data => {
		submitted = data;
		const response = Object.assign(new EventEmitter(), { statusCode: 200 });
		host.request.emit('response', response);
		response.emit('end');
	} });
	await service.uploadPath(zip);
	assert.deepEqual(submitted, snapshot);
	const state = messages.at(-1)[1];
	assert.equal(state.status, 'completed');
	assert.equal(state.fileData.fileName, 'AceSupport');
});

test('empty folders never submit replacements', async t => {
	ignoreRetentionTimers(t);
	const { wow } = await fixture();
	const service = await uploadService();
	messages.length = 0;
	let requests = 0;
	host.fetch = async () => { requests++; return Response.json({ files: [] }); };
	const empty = path.join(wow, 'Empty');
	await fs.mkdir(empty);
	await service.uploadPath(empty);
	assert.equal(messages.at(-1)[1].status, 'error');
	assert.equal(requests, 0);
	assert.deepEqual(await fs.readdir(path.join(root, 'uploads')), []);
});

test('a reconnect listing retires a download even when the socket missed its delete', async () => {
	const { wow, fileData, zip, read } = await fixture();
	const service = new FileManagementService(new EventEmitter());
	const updates = new AddonUpdateService(service);
	const catalog = new AddonCatalog(files => updates.reconcile(files));
	host.wow = wow;
	const download = Promise.withResolvers();
	const started = Promise.withResolvers();
	const slow = Promise.withResolvers();
	let requests = 0;
	host.fetch = async url => {
		if (url.includes('/download/')) { started.resolve(); return download.promise; }
		return ++requests === 1 ? slow.promise : Response.json({ files: [] });
	};
	await updates.reconcile([fileData]);
	const pending = updates.install(fileData);
	await started.promise;
	const stale = catalog.refresh();
	await catalog.refresh();
	slow.resolve(Response.json({ files: [fileData] }));
	await stale;
	assert.deepEqual(catalog.files, []);
	download.resolve(new Response(await fs.readFile(zip)));
	await pending;
	await updates.install(fileData);
	assert.deepEqual(updates.entries, []);
	assert.equal(await read('Addon/old.lua'), 'old');
});

test('an interrupted scan and a scan during rollback see the restored installation', async t => {
	const { wow, fileData, zip, read } = await fixture();
	host.wow = wow;
	host.fetch = async () => new Response(await fs.readFile(zip));
	const service = new FileManagementService(new EventEmitter());
	const opening = Promise.withResolvers();
	const restoring = Promise.withResolvers();
	const resume = Promise.withResolvers();
	const rename = fs.rename;
	t.mock.method(fs, 'rename', async (from, to) => {
		if (from.endsWith(path.join('incoming', 'Addon'))) throw new Error('Busy');
		if (from.endsWith('previous-0')) {
			restoring.resolve();
			await resume.promise;
		}
		await rename(from, to);
	});
	let scans = 0;
	const check = async () => {
		if (++scans === 1) await opening.promise;
		return read('Addon/old.lua');
	};
	const before = service.readInstallationStatus(check);
	const pending = assert.rejects(service.downloadAndInstall(fileData), /Busy/);
	await restoring.promise;
	const during = service.readInstallationStatus(check);
	opening.reject(new Error('Folder moved'));
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(scans, 1);
	assert.ok(service.pendingPublication);
	resume.resolve();
	await pending;
	assert.deepEqual(await Promise.all([before, during]), ['old', 'old']);
	await assert.rejects(service.readInstallationStatus(() => read('Addon/missing.lua')), /ENOENT/);
});

test('retirement during live moves holds the exit guard through the last move', async t => {
	const { wow, fileData, zip, read } = await fixture();
	host.wow = wow;
	host.fetch = async () => new Response(await fs.readFile(zip));
	let closing = false;
	const service = new FileManagementService(new EventEmitter(), () => closing);
	const rename = fs.rename;
	const moving = Promise.withResolvers();
	const resume = Promise.withResolvers();
	t.mock.method(fs, 'rename', async (from, to) => {
		await rename(from, to);
		moving.resolve();
		await resume.promise;
	});
	messages.length = 0;
	const pending = service.downloadAndInstall(fileData);
	await moving.promise;
	const guard = service.pendingPublication;
	assert.ok(guard);
	closing = true;
	service.retireFile(fileData);
	resume.resolve();
	await guard;
	assert.equal(await read('Addon/main.lua'), 'new');
	assert.equal(await read('Plugin/plugin.lua'), 'new plugin');
	assert.equal(service.pendingPublication, null);
	assert.equal(await pending, true);
});

test('changing the game folder during extraction stops publication without a replacement request', async t => {
	const { wow, fileData, zip, read, target } = await fixture();
	const next = await fixture();
	host.wow = wow;
	host.fetch = async () => new Response(await fs.readFile(zip));
	const readFile = fs.readFile;
	t.mock.method(fs, 'readFile', async (name, ...args) => {
		if (String(name).endsWith(path.join('Addon', 'main.lua'))) host.wow = next.wow;
		return readFile(name, ...args);
	});
	await new FileManagementService(new EventEmitter()).downloadAndInstall(fileData);
	assert.equal(host.wow, next.wow);
	assert.equal(await read('Addon/old.lua'), 'old');
	assert.deepEqual(await fs.readdir(target), ['Addon', 'Plugin']);
});

async function downloadedUpdate(t, pendingPublication = () => null) {
	const { default: AppUpdateService } = await vite.ssrLoadModule('/main/appUpdateService.ts');
	host.handlers = new Map();
	t.mock.timers.enable({ apis: ['setTimeout'] });
	const backup = Object.assign(new EventEmitter(), {
		running: false, IsBackupInProgress() { return this.running; }, GetBackupProgress: () => null,
	});
	const updater = Object.assign(new EventEmitter(), {
		downloadUpdate: t.mock.fn(async () => {}), quitAndInstall: t.mock.fn(),
	});
	const setAppQuitting = t.mock.fn();
	const updates = new AppUpdateService({
		updater, backupService: backup, getMainWindow: () => null, pendingPublication,
		showDialog: async () => ({ response: 0 }), setAppQuitting,
	});
	t.after(() => updates.dispose());
	updater.emit('update-available', { version: '2.0.0' });
	await Promise.resolve();
	updater.emit('update-downloaded', { version: '2.0.0' });
	return {
		updater, backup, setAppQuitting,
		state: host.handlers.get(IPC_EVENTS.APP_UPDATE_DOWNLOAD_STATE_GET),
		retry: host.handlers.get(IPC_EVENTS.APP_UPDATE_RETRY),
	};
}

test('self-update waits through live rollback, then checks backup state again before quitting', async t => {
	const rollback = Promise.withResolvers();
	let pending = rollback.promise;
	const { updater, backup, setAppQuitting } = await downloadedUpdate(t, () => pending);
	t.mock.timers.tick(5000);
	assert.equal(setAppQuitting.mock.callCount(), 0);
	backup.running = true;
	pending = null;
	rollback.resolve();
	await rollback.promise;
	assert.equal(setAppQuitting.mock.callCount(), 0);
	backup.running = false;
	backup.emit('backup-completed');
	t.mock.timers.tick(5000);
	assert.equal(setAppQuitting.mock.calls[0].arguments[0], true);
	assert.equal(updater.quitAndInstall.mock.callCount(), 1);
});

test('backup events cannot retry a failed install or clear its error', async t => {
	const { updater, backup, state, retry, setAppQuitting } = await downloadedUpdate(t);
	updater.quitAndInstall.mock.mockImplementationOnce(() => { throw new Error('Installer rejected'); });
	t.mock.timers.tick(5000);
	const failed = state();
	assert.equal(failed.status, 'error');
	assert.equal(failed.canRetry, true);
	assert.equal(failed.error, 'Installer rejected');
	assert.deepEqual(setAppQuitting.mock.calls.map(call => call.arguments[0]), [true, false]);

	backup.running = true;
	backup.emit('backup-started');
	backup.emit('backup-progress', { percent: 50 });
	assert.deepEqual(state(), failed);
	backup.running = false;
	backup.emit('backup-completed');
	t.mock.timers.tick(5000);
	assert.deepEqual(state(), failed);
	assert.equal(updater.quitAndInstall.mock.callCount(), 1);

	retry();
	assert.equal(state().status, 'downloaded');
	retry();
	t.mock.timers.tick(5000);
	assert.equal(updater.quitAndInstall.mock.callCount(), 2);
	assert.equal(updater.downloadUpdate.mock.callCount(), 1);
});

test('manual install retry during a backup still waits for it to finish', async t => {
	const { updater, backup, state, retry } = await downloadedUpdate(t);
	updater.quitAndInstall.mock.mockImplementationOnce(() => updater.emit('error', new Error('Installer failed')));
	t.mock.timers.tick(5000);
	backup.running = true;
	backup.emit('backup-started');
	assert.equal(state().status, 'error');
	retry();
	assert.equal(state().status, 'waiting-for-backup');
	t.mock.timers.tick(5000);
	assert.equal(updater.quitAndInstall.mock.callCount(), 1);
	backup.running = false;
	backup.emit('backup-completed');
	t.mock.timers.tick(5000);
	assert.equal(updater.quitAndInstall.mock.callCount(), 2);
	assert.equal(updater.downloadUpdate.mock.callCount(), 1);
});

test('local publication failures and unsafe ZIPs never try a second transport', async t => {
	const { wow, zip, fileData, read } = await fixture();
	host.wow = wow;
	const socket = new EventEmitter();
	socket.connected = true;
	let requests = 0;
	socket.timeout = () => { requests++; return socket; };
	host.fetch = async () => new Response(await fs.readFile(zip));
	const service = new FileManagementService(socket);
	const rename = t.mock.method(fs, 'rename', async () => { throw new Error('Busy'); });
	await assert.rejects(service.downloadAndInstall(fileData), /Busy/);
	rename.mock.restore();
	await archive(wow, zip => zip.symlink('Addon/link', 'main.lua'));
	await assert.rejects(service.downloadAndInstall(fileData), /symbolic link/);
	assert.equal(requests, 0);
	assert.equal(await read('Addon/old.lua'), 'old');
});

for (const route of ['direct', 'signed']) {
	test(`a disk failure during the ${route} transfer does not retry another source or reconnect`, async t => {
		const { wow, zip, fileData, read } = await fixture();
		host.wow = wow;
		host.autoUpdate = true;
		t.after(() => { delete host.autoUpdate; });
		const diskError = Object.assign(new Error('No space left'), { code: 'ENOSPC' });
		const order = [];
		const socket = new EventEmitter();
		socket.connected = true;
		socket.timeout = () => socket;
		socket.emitWithAck = async () => {
			order.push('request link');
			return { signedURL: 'https://storage.invalid/file' };
		};
		socket.on(SOCKET_EVENTS.UPDATER_DOWNLOAD_REQUEST, ({ requestId }) => {
			order.push('socket');
			socket.emit(SOCKET_EVENTS.UPDATER_DOWNLOAD_ERROR, { requestId, error: 'Wrong cause' });
		});
		host.fetch = async url => {
			const direct = url.startsWith('https://updater.invalid/');
			order.push(direct ? 'direct' : 'signed');
			if (direct && route === 'signed') return new Response(null, { status: 503 });
			return new Response(await fs.readFile(zip));
		};
		t.mock.method(nativeFs, 'createWriteStream', () => new Writable({
			write(_chunk, _encoding, callback) { callback(diskError); },
		}));
		const service = new FileManagementService(socket);
		const updates = new AddonUpdateService(service);
		const install = t.mock.method(updates, 'install');
		await updates.reconcile([fileData]);
		await install.mock.calls[0].result;
		await updates.resumeAutomaticUpdates('reconnected');
		assert.equal(install.mock.callCount(), 1);
		assert.deepEqual(order, route === 'direct' ? ['direct'] : ['direct', 'request link', 'signed']);
		assert.deepEqual(updates.entries[0].state, { status: 'downloaderror', canInstall: true, error: diskError.message });
		assert.equal(await read('Addon/old.lua'), 'old');
		assert.equal(service.isBusy, false);
	});
}

test('a local read error during ZIP validation preserves the disk error without another download', async t => {
	const { wow, fileData, zip, read } = await fixture();
	host.wow = wow;
	const bytes = await fs.readFile(zip);
	const firstData = 30 + bytes.readUInt16LE(26) + bytes.readUInt16LE(28);
	const diskError = Object.assign(new Error('Cannot read local file'), { code: 'EIO', syscall: 'read' });
	const readBytes = nativeFs.read;
	t.mock.method(nativeFs, 'read', (fd, buffer, offset, length, position, callback) => {
		if (position === firstData) return setImmediate(callback, diskError);
		return readBytes(fd, buffer, offset, length, position, callback);
	});
	host.fetch = async () => new Response(bytes);
	const socket = { connected: true, timeout: t.mock.fn() };
	const service = new FileManagementService(socket);
	await assert.rejects(service.downloadAndInstall(fileData), { code: 'EIO', message: diskError.message });
	assert.equal(socket.timeout.mock.callCount(), 0);
	assert.equal(await read('Addon/old.lua'), 'old');
	assert.equal(service.isBusy, false);
});

for (const route of ['direct', 'signed', 'socket', 'signing failed', 'truncated', 'invalid zip', 'corrupt directory', 'wrong content', 'broken stream']) {
	test('download fallback and cleanup, ' + route, async () => {
		const { wow, fileData, zip, read } = await fixture();
		const data = await fs.readFile(zip);
		const wrong = route === 'wrong content'
			? await fs.readFile(await archive(wow, zip => zip.append('wrong', { name: 'Addon/main.lua' })))
			: null;
		const order = [];
		messages.length = 0;
		host.wow = wow;
		host.fetch = async (url, options) => {
			const direct = url.startsWith('https://updater.invalid/');
			if (direct) {
				assert.equal(new URL(url).searchParams.get('relativePath'), fileData.relativePath);
				assert.equal(new URL(url).searchParams.get('fileName'), fileData.fileName);
				assert.equal(new URL(url).searchParams.get('packageHash'), fileData.packageHash);
			}
			order.push(direct ? 'direct' : 'signed');
			assert.equal(options.headers.Authorization, direct ? 'Bearer test-only' : undefined);
			if (direct && route === 'invalid zip') return new Response('Maintenance', { status: 200 });
			if (direct && route === 'broken stream') return new Response(new ReadableStream({
				start(controller) { controller.error(new Error('Connection reset')); },
			}));
			if (direct && route === 'corrupt directory') {
				const damaged = Buffer.from(data);
				const offset = damaged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
				assert.ok(offset > 0);
				damaged[offset] = 0;
				return new Response(damaged);
			}
			if (wrong) return new Response(wrong);
			if (direct && route !== 'direct') throw new Error('Offline');
			if (!direct && !['signed', 'invalid zip', 'corrupt directory', 'broken stream'].includes(route)) return new Response('Not available', { status: 503 });
			return new Response(data, { headers: { 'content-length': String(data.length) } });
		};
		const socket = new EventEmitter();
		socket.connected = true;
		socket.timeout = () => socket;
		socket.emitWithAck = async (channel, requested) => {
			assert.equal(channel, 'request-download-url');
			assert.equal(requested.displayName, fileData.displayName);
			order.push('request link');
			return route === 'signing failed'
				? { error: 'Failed to get signed URL' }
				: { signedURL: 'https://storage.invalid/file' };
		};
		socket.on(SOCKET_EVENTS.UPDATER_DOWNLOAD_REQUEST, ({ requestId }) => {
			order.push('socket');
			const totalSize = data.length;
			socket.emit(SOCKET_EVENTS.UPDATER_DOWNLOAD_CHUNK, { requestId: 'other', chunk: data, totalSize });
			socket.emit(SOCKET_EVENTS.UPDATER_DOWNLOAD_CHUNK, {
				requestId, chunk: route === 'truncated' ? data.subarray(0, 5) : data, totalSize,
			});
			socket.emit(SOCKET_EVENTS.UPDATER_DOWNLOAD_COMPLETE, { requestId, totalSize });
		});
		const service = new FileManagementService(socket);
		const progress = [];
		const result = service.downloadAndInstall(fileData, state => progress.push(state));
		if (route === 'truncated') {
			await assert.rejects(result, /Incomplete socket/);
			assert.equal(await read('Addon/old.lua'), 'old');
		} else {
			await result;
			assert.equal(await read('Addon/main.lua'), 'new');
		}
		const expected = ['direct'];
		if (route !== 'direct') {
			expected.push('request link');
			if (route !== 'signing failed') expected.push('signed');
			if (!['signed', 'invalid zip', 'corrupt directory', 'broken stream'].includes(route)) expected.push('socket');
		}
		assert.deepEqual(order, expected);
		if (route === 'truncated') {
			assert.equal(progress.some(item => item.status === 'installing'), false);
		} else {
			assert.deepEqual(progress.slice(-2).map(item => item.status), ['queued', 'installing']);
		}
		if (route === 'direct') assert.deepEqual(progress[0], { status: 'downloading', percent: 100 });
		assert.deepEqual(socket.eventNames(), [SOCKET_EVENTS.UPDATER_DOWNLOAD_REQUEST]);
	});
}
