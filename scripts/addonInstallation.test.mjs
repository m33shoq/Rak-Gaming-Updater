import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import { finished } from 'node:stream/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { ZipArchive } from 'archiver';
import { createServer } from 'vite';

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
const { inspectUpload, matchesInstallation } = await vite.ssrLoadModule('/main/fileDataUtility.ts');

async function packageInfo(zip) {
	const directory = await fs.mkdtemp(path.join(root, 'inspect-'));
	const metadata = await inspectUpload(zip, directory);
	return { ...metadata, relativePath: 'AddOns', displayName: path.basename(zip), timestamp: (await fs.stat(zip)).mtimeMs / 1000 };
}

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
