import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import crc32 from 'crc/crc32';
import { assertSafeFileName, unzipFile } from './zipHandler';
import store, { type CompanionTree } from './store';
import { getInstallTarget } from '../fileDataIdentity';

// Keep the primary CRC used by existing clients. The package fingerprint also
// includes relative names and every companion, independent of ZIP order/mtime.
// Keep in sync with the server's uploadArchive.ts.
type Content = { hash: string; fingerprint: string; files: number; tree: CompanionTree | null };

async function inspect(entry: string, fingerprint: boolean, expected?: CompanionTree | null): Promise<Content> {
	const stat = await fs.lstat(entry);
	if (stat.isSymbolicLink()) throw new Error(`Cannot inspect a symbolic link: ${entry}`);
	if (expected !== undefined && stat.isDirectory() !== (expected !== null)) {
		return { hash: '', fingerprint: '', files: 0, tree: null };
	}
	if (!stat.isDirectory()) {
		const bytes = await fs.readFile(entry);
		return {
			hash: crc32(bytes).toString(16),
			fingerprint: fingerprint ? createHash('sha256').update(bytes).digest('hex') : '',
			files: 1,
			tree: null,
		};
	}
	let combined = '';
	let files = 0;
	const children: [string, string][] = [];
	const tree: CompanionTree = [];
	const subset = expected && new Map(expected);
	const names = subset ? subset.keys() : (await fs.readdir(entry)).sort();
	for (const name of names) {
		if (subset) assertSafeFileName(name);
		const child = await inspect(path.join(entry, name), fingerprint, subset?.get(name));
		if (fingerprint) tree.push([name, child.tree]);
		combined += child.hash;
		files += child.files;
		if (fingerprint) children.push([name, child.fingerprint]);
	}
	return {
		hash: crc32(combined).toString(16),
		fingerprint: fingerprint ? folderFingerprint(children) : '',
		files,
		tree,
	};
}

function folderFingerprint(children: [string, string][]) {
	return createHash('sha256').update('directory:').update(JSON.stringify(children)).digest('hex');
}

export async function inspectPackage(directory: string, primary: string, expected?: CompanionTree) {
	const companions: CompanionTree = [];
	const subset = expected && new Map(expected);
	const names = subset ? [primary, ...subset.keys()] : await fs.readdir(directory);
	const entries: [string, string][] = [];
	let hash: string | undefined;
	for (const name of names.sort()) {
		if (subset) assertSafeFileName(name);
		const entry = await inspect(path.join(directory, name), true, subset?.get(name));
		entries.push([name, entry.fingerprint]);
		if (name !== primary) companions.push([name, entry.tree]);
		if (name === primary && entry.files) hash = entry.hash;
	}
	return { hash, packageHash: folderFingerprint(entries), companions };
}

export async function inspectUpload(archive: string, directory: string) {
	await unzipFile(archive, directory);
	// The first top-level name alphabetically defines the replacement target,
	// independent of the order in which the ZIP was written.
	const [fileName] = (await fs.readdir(directory)).sort();
	if (!fileName) throw new Error('The archive is empty.');
	const { hash, packageHash } = await inspectPackage(directory, fileName);
	if (!hash) throw new Error('The primary folder contains no files.');
	return { fileName, hash, packageHash };
}

// Companion folders are merged. Hashing the entire live folder would include
// files owned by other add-ons, so record which paths each package supplied.
function receiptKey(wowPath: string, file: FileData) {
	const target = path.resolve(wowPath, getInstallTarget(file)).toLowerCase();
	return createHash('sha256').update(target).digest('hex');
}

export function recordInstall(wowPath: string, file: FileData, companions: CompanionTree) {
	const receipts = store.get('installedPackages') || {};
	const key = receiptKey(wowPath, file);
	if (file.packageHash) receipts[key] = { packageHash: file.packageHash, companions };
	else delete receipts[key];
	store.set('installedPackages', receipts);
}

export async function matchesInstallation(wowPath: string, localPath: string, file: FileData) {
	try {
		if (!file.packageHash) return (await inspect(localPath, false)).hash === file.hash;
		const receipt = store.get('installedPackages')?.[receiptKey(wowPath, file)];
		if ((typeof receipt === 'string' ? receipt : receipt?.packageHash) !== file.packageHash) return false;
		// Old receipts only stored a hash. Single-root ZIPs can still be verified,
		// while a multi-root ZIP needs one reinstall to recover its companion paths.
		const companions = typeof receipt === 'object' ? receipt.companions : [];
		const live = await inspectPackage(path.dirname(localPath), file.fileName, companions);
		return live.hash === file.hash && live.packageHash === file.packageHash;
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code === 'ENOENT' || code === 'ENOTDIR') return false;
		throw error;
	}
}
