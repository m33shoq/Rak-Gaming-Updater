import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ZipArchive } from 'archiver';
import { createServer } from 'vite';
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
	plugins: [{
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
	host.installedPackages[key] = file.packageHash;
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
	const key = Object.keys(host.installedPackages).find(key => host.installedPackages[key].packageHash === fileData.packageHash);
	host.installedPackages[key] = fileData.packageHash;
	assert.equal(await matchesInstallation(wow, path.join(target, 'Example.lua'), fileData), true);
});

test('the updater allows manual retry after download failure and protects ineligible files', async t => {
	const { useUploadedFilesStore } = await vite.ssrLoadModule('/renderer/store/UploadedFilesStore.ts');
	const { fileData } = await fixture();
	const callbacks = new Map();
	const sent = [];
	let eligible = true;
	globalThis.store = { get: async () => false };
	globalThis.ipc = {
		on: (channel, callback) => callbacks.set(channel, callback),
		send: channel => { if (channel === IPC_EVENTS.UPDATER_DOWNLOAD_FILE) sent.push(channel); },
		invoke: async channel => channel === IPC_EVENTS.UPDATER_SHOULD_DOWNLOAD_FILE ? [eligible, 'check'] : [],
	};
	t.after(() => { delete globalThis.ipc; delete globalThis.store; });
	const files = useUploadedFilesStore(createPinia());
	await files.setFiles([fileData]);
	await files.downloadFile(fileData);
	assert.equal(files.getShouldDownload(fileData), false);
	callbacks.get(IPC_EVENTS.UPDATER_FILE_ERROR_CALLBACK)(null, fileData, 'Offline');
	assert.equal(files.getShouldDownload(fileData), true);
	assert.equal(files.files[0].downloadError, 'Offline');
	await files.downloadFile(fileData);
	assert.equal(files.files[0].downloadError, undefined);
	assert.deepEqual(sent, [IPC_EVENTS.UPDATER_DOWNLOAD_FILE, IPC_EVENTS.UPDATER_DOWNLOAD_FILE]);
	eligible = false;
	await files.setFiles([fileData], true);
	callbacks.get(IPC_EVENTS.UPDATER_FILE_ERROR_CALLBACK)(null, fileData, 'Late error');
	assert.equal(files.getShouldDownload(fileData), false);
});

test('auto-update chooses the newest version per install path and respects manual selection', async t => {
	const { useUploadedFilesStore } = await vite.ssrLoadModule('/renderer/store/UploadedFilesStore.ts');
	const { fileData } = await fixture();
	const older = { ...fileData, timestamp: 1 };
	const newer = { ...fileData, timestamp: 2, hash: 'latest', relativePath: './addons/' };
	const other = { ...older, relativePath: 'Other' };
	const sent = [];
	const callbacks = new Map();
	let installed;
	globalThis.store = { get: async () => true };
	globalThis.ipc = {
		on: (channel, callback) => callbacks.set(channel, callback),
		send: (channel, file) => { if (channel === IPC_EVENTS.UPDATER_DOWNLOAD_FILE) sent.push(file.hash); },
		invoke: async (channel, file) => channel === IPC_EVENTS.UPDATER_SHOULD_DOWNLOAD_FILE
			? [file.hash !== installed, 'check'] : [],
	};
	t.after(() => { delete globalThis.ipc; delete globalThis.store; });
	const files = useUploadedFilesStore(createPinia());
	await files.setFiles([newer, older, other]);
	assert.deepEqual(sent, [newer.hash, other.hash]);
	const complete = callbacks.get(IPC_EVENTS.UPDATER_FILE_DOWNLOADED_CALLBACK);
	installed = newer.hash;
	await complete(null, newer);
	assert.equal(files.getShouldDownload(older), true);
	assert.equal(files.getShouldDownload(newer), false);
	await files.downloadFile(older);
	installed = older.hash;
	await complete(null, older);
	assert.equal(files.getShouldDownload(older), false);
	assert.equal(files.getShouldDownload(newer), true);
	assert.deepEqual(sent, [newer.hash, other.hash, older.hash]);
	// A retirement that overtook publication must re-enable auto-update.
	await complete(null, older, true);
	assert.deepEqual(sent, [newer.hash, other.hash, older.hash, newer.hash]);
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

test('internal refreshes reach Vue, preserve progress and check only changed packages', async t => {
	const { useUploadedFilesStore } = await vite.ssrLoadModule('/renderer/store/UploadedFilesStore.ts');
	const { fileData } = await fixture();
	const callbacks = new Map();
	const checks = [];
	const requested = [];
	globalThis.store = { get: async () => false };
	globalThis.ipc = {
		on: (key, listener) => callbacks.set(key, listener),
		send: (...args) => requested.push(args),
		invoke: async (key, file) => {
			if (key !== IPC_EVENTS.UPDATER_SHOULD_DOWNLOAD_FILE) return [];
			checks.push(file.fileName);
			return [true, 'update'];
		},
	};
	t.after(() => { delete globalThis.ipc; delete globalThis.store; });
	const view = useUploadedFilesStore(createPinia());
	assert.deepEqual(requested, [[IPC_EVENTS.UPDATER_REQUEST_CATALOG]]);
	const catalog = new AddonCatalog((files, rescan) => callbacks.get(IPC_EVENTS.UPDATER_CATALOG_CHANGED)(null, files, rescan));
	const entries = Array.from({ length: 10 }, (_, i) => ({ ...fileData, fileName: 'Addon' + i }));
	host.fetch = async () => Response.json({ files: entries });
	await catalog.refresh();
	await new Promise(resolve => setImmediate(resolve));
	const stable = view.files[0];
	callbacks.get(IPC_EVENTS.UPDATER_FILE_CHUNK_RECEIVED_CALLBACK)(null, entries[0], 46);
	for (let i = 0; i < 5; i++) await catalog.refresh();
	entries[0].publicationId = 'restored';
	entries[1].packageHash = 'different';
	await catalog.refresh();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.files[0], stable);
	assert.equal(stable.publicationId, 'restored');
	assert.equal(stable.percentDownloaded, 46);
	assert.equal(view.files[1].packageHash, 'different');
	assert.deepEqual(checks, [...entries.map(file => file.fileName), 'Addon1']);
	view.fetchFiles();
	assert.deepEqual(requested.at(-1), [IPC_EVENTS.UPDATER_REQUEST_CATALOG, true]);
	await catalog.refresh(true);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(checks.length, 21);
});

test('reconnect confirms a missed publication only when the full package matches', async t => {
	ignoreRetentionTimers(t);
	const { useUploadedFilesStore } = await vite.ssrLoadModule('/renderer/store/UploadedFilesStore.ts');
	const { fileData } = await fixture();
	globalThis.store = { get: async () => false };
	globalThis.ipc = {
		on() {}, send() {},
		invoke: async channel => channel === IPC_EVENTS.UPDATER_SHOULD_DOWNLOAD_FILE ? [false, 'current'] : [],
	};
	t.after(() => { delete globalThis.ipc; delete globalThis.store; });
	const state = useUploadedFilesStore(createPinia());
	const upload = { id: 'pending', fileData, status: 'unconfirmed' };
	state.updateUploadState(upload);
	await state.setFiles([{ ...fileData, packageHash: 'other-version' }]);
	assert.equal(state.getUploads.length, 1);
	await state.setFiles([{ ...fileData, publicationId: 'restored' }]);
	assert.equal(state.getUploads.length, 0);
	state.updateUploadState(upload);
	assert.equal(state.getUploads.length, 0);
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
		const catalog = new AddonCatalog(() => {});
		const service = await uploadService(catalog);
		const { fileData, zip } = await fixture();
		// The client missed a deletion before the admin retried the same ZIP.
		catalog.publish({ ...fileData, publicationId: 'retired' });
		const submitted = Promise.withResolvers();
		host.fetch = async () => Response.json({ files: [] });
		host.request = Object.assign(new EventEmitter(), { end: () => submitted.resolve() });
		const poll = t.mock.method(catalog, 'confirmUpload');
		messages.length = 0;
		const pending = service.uploadPath(zip);
		await submitted.promise;
		t.mock.timers.enable({ apis: ['Date'] });
		const response = Object.assign(new EventEmitter(), { statusCode });
		host.request.emit('response', response);
		response.emit('data', Buffer.from(JSON.stringify({ code, error: 'Upload failed' })));
		response.emit('end');
		t.mock.timers.tick(120_000);
		await pending;
		assert.deepEqual(catalog.files, []);
		const state = messages.filter(([event]) => event === IPC_EVENTS.PUSHER_UPLOAD_STATE_CALLBACK).at(-1)[1];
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
	const catalog = new AddonCatalog(files => service.reconcileCatalog(files));
	host.wow = wow;
	const download = Promise.withResolvers();
	const started = Promise.withResolvers();
	const slow = Promise.withResolvers();
	let requests = 0;
	host.fetch = async url => {
		if (url.includes('/download/')) { started.resolve(); return download.promise; }
		return ++requests === 1 ? slow.promise : Response.json({ files: [] });
	};
	const pending = service.downloadAndInstall(fileData);
	await started.promise;
	const stale = catalog.refresh();
	await catalog.refresh();
	slow.resolve(Response.json({ files: [fileData] }));
	await stale;
	assert.deepEqual(catalog.files, []);
	download.resolve(new Response(await fs.readFile(zip)));
	await pending;
	await service.downloadAndInstall(fileData);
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

test('retirement during live moves holds the exit guard and reports the changed destination', async t => {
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
	service.reconcileCatalog([]);
	resume.resolve();
	await guard;
	assert.equal(await read('Addon/main.lua'), 'new');
	assert.equal(await read('Plugin/plugin.lua'), 'new plugin');
	assert.equal(service.pendingPublication, null);
	assert.deepEqual(messages.find(([event]) => event === IPC_EVENTS.UPDATER_FILE_DOWNLOADED_CALLBACK),
		[IPC_EVENTS.UPDATER_FILE_DOWNLOADED_CALLBACK, fileData, true]);
	await pending;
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

for (const route of ['direct', 'signed', 'socket', 'signing failed', 'truncated', 'invalid zip', 'corrupt directory', 'wrong content']) {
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
			if (direct && route === 'corrupt directory') {
				const damaged = Buffer.from(data);
				const offset = damaged.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
				assert.ok(offset > 0);
				damaged[offset] = 0;
				return new Response(damaged);
			}
			if (wrong) return new Response(wrong);
			if (direct && route !== 'direct') throw new Error('Offline');
			if (!direct && !['signed', 'invalid zip', 'corrupt directory'].includes(route)) return new Response('Not available', { status: 503 });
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
		const result = service.downloadAndInstall(fileData);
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
			if (!['signed', 'invalid zip', 'corrupt directory'].includes(route)) expected.push('socket');
		}
		assert.deepEqual(order, expected);
		assert.equal(messages.filter(([event]) => event === IPC_EVENTS.UPDATER_FILE_DOWNLOADED_CALLBACK).length, route === 'truncated' ? 0 : 1);
		assert.deepEqual(socket.eventNames(), [SOCKET_EVENTS.UPDATER_DOWNLOAD_REQUEST]);
	});
}
