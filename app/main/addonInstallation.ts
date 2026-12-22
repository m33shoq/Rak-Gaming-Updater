import fs from 'node:fs/promises';
import path from 'node:path';
import log from 'electron-log/main';
import { inspectPackage, matchesInstallation, recordInstall } from './fileDataUtility';
import { ArchiveIntegrityError, assertSafeFileName, unzipFile } from './zipHandler';

async function statIfPresent(file: string) {
	try {
		return await fs.lstat(file);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
		return undefined;
	}
}

// Server paths are relative to the selected game directory, including on fresh installs.
export async function getInstallDirectory(wowPath: string, { relativePath, fileName }: FileData) {
	assertSafeFileName(fileName);
	if (typeof relativePath !== 'string' || path.win32.isAbsolute(relativePath)) {
		throw new Error('Invalid install directory');
	}
	let directory = wowPath;
	for (const part of relativePath.split(/[\\/]/)) {
		if (!part || part === '.') continue;
		assertSafeFileName(part);
		directory = path.join(directory, part);
		const stat = await statIfPresent(directory);
		if (stat && !stat.isDirectory()) throw new Error(`Invalid install directory: ${directory}`);
	}
	return directory;
}

export async function checkInstalledAddon(wowPath: string | null, file: FileData) {
	if (!wowPath) return 'nopathset';
	const directory = await getInstallDirectory(wowPath, file);
	const localPath = path.join(directory, file.fileName);
	const stat = await statIfPresent(localPath);
	if (!stat) return 'install';
	if (stat.isSymbolicLink()) return 'symlink';
	return await matchesInstallation(wowPath, localPath, file) ? 'uptodate' : 'update';
}

export async function installArchive(
	wowPath: string,
	file: FileData,
	archive: string,
	canPublish?: () => Promise<boolean>,
) {
	const directory = await getInstallDirectory(wowPath, file);
	await fs.mkdir(directory, { recursive: true });
	// Keep rename operations on the same volume. Never extract into a live add-on.
	const staging = await fs.mkdtemp(path.join(directory, '.rg-install-'));
	const incoming = path.join(staging, 'incoming');
	const undo: [string, string][] = [];
	let retainBackup = false;

	async function move(from: string, to: string) {
		await fs.rename(from, to);
		undo.push([to, from]);
	}

	async function publish(source: string, destination: string, replace: boolean) {
		const existing = await statIfPresent(destination);
		if (existing?.isSymbolicLink()) throw new Error(`Refusing to overwrite a link: ${destination}`);
		// Multi-folder ZIPs replace the primary add-on but merge companion folders.
		if (existing && !replace) {
			const folder = (await fs.stat(source)).isDirectory();
			if (folder !== existing.isDirectory()) throw new Error(`Conflicting add-on path: ${destination}`);
			if (folder) {
				for (const child of await fs.readdir(source)) {
					await publish(path.join(source, child), path.join(destination, child), false);
				}
				return;
			}
		}
		if (existing) await move(destination, path.join(staging, `previous-${undo.length}`));
		await move(source, destination);
	}

	try {
		await unzipFile(archive, incoming);
		const primary = path.join(incoming, file.fileName);
		const content = await inspectPackage(incoming, file.fileName);
		if (!content.hash || content.hash !== file.hash || (file.packageHash && content.packageHash !== file.packageHash)) {
			throw new ArchiveIntegrityError(`Downloaded content does not match ${file.fileName}`);
		}
		const names = await fs.readdir(incoming);
		// Once the first rename starts, finish or roll back the entire transaction.
		if (canPublish && !await canPublish()) return false;
		for (const name of names) {
			const source = path.join(incoming, name);
			const destination = path.join(directory, name);
			if (path.relative(staging, destination) === '') {
				throw new Error('Archive conflicts with its own installation files');
			}
			await publish(source, destination, path.relative(primary, source) === '');
		}
		try {
			recordInstall(wowPath, file, content.companions);
		} catch (error) {
			log.warn('Could not save the installed package version', error);
		}
		return true;
	} catch (error) {
		const failures: unknown[] = [];
		for (const [from, to] of undo.reverse()) {
			try {
				await fs.rename(from, to);
			} catch (failure) {
				failures.push(failure);
			}
		}
		if (failures.length) {
			retainBackup = true;
			throw new AggregateError([error, ...failures], `Restore incomplete. Recovery files: ${staging}`);
		}
		throw error;
	} finally {
		if (!retainBackup) {
			await fs.rm(staging, { recursive: true, force: true }).catch(error => log.warn('Could not remove installation files', staging, error));
		}
	}
}
