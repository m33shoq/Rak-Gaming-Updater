import fs from 'fs';
import path from 'path';
import { ZipArchive } from 'archiver';
import extract from 'extract-zip';
import log from 'electron-log/main';
import crc32 from 'crc/crc32';
import * as yauzl from 'yauzl';
import type { Readable } from 'stream';

const ZIP_ENTRY_INACTIVITY_TIMEOUT_MS = 30_000;

// Only invalid download bytes justify trying another source. Path policy,
// filesystem errors and installation failures must still stop the update.
export class ArchiveIntegrityError extends Error {}

export type ZipProgress = {
	processedBytes: number;
	totalBytes: number;
};

export type ZipValidationProgress = {
	processedBytes: number;
	entries: number;
};

function getAbortError(signal: AbortSignal): Error {
	if (signal.reason instanceof Error) return signal.reason;
	const error = new Error('Backup aborted');
	error.name = 'AbortError';
	return error;
}

export async function zipFile(
	sourcePath: string,
	destinationPath: string,
	onProgress?: (progress: ZipProgress) => void,
	signal?: AbortSignal,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(getAbortError(signal));
			return;
		}
		const isFolder = fs.lstatSync(sourcePath)?.isDirectory();

		log.info(`Zipping ${isFolder ? 'folder' : 'file'}: ${sourcePath} to ${destinationPath}`);

		const output = fs.createWriteStream(destinationPath);
		const archive = new ZipArchive({
			zlib: { level: 9 }, // Sets the compression level
		});
		let settled = false;
		let failureError: Error | null = null;

		const fail = (error: Error) => {
			if (settled || failureError) return;
			failureError = error;
			signal?.removeEventListener('abort', abort);
			try {
				archive.abort();
			} catch (abortError) {
				log.warn('Could not abort failed ZIP creation:', abortError);
			}
			output.destroy();
		};
		const abort = () => fail(getAbortError(signal as AbortSignal));
		signal?.addEventListener('abort', abort, { once: true });

		output.once('error', fail);
		output.once('close', () => {
			if (settled) return;
			settled = true;
			signal?.removeEventListener('abort', abort);
			if (failureError) {
				reject(failureError);
				return;
			}
			log.info(`Zipped ${archive.pointer()} total bytes`);
			resolve();
		});

		// A warning generally means a source file disappeared or could not be read.
		// Treat that as an incomplete backup instead of silently producing a partial archive.
		archive.once('warning', fail);
		archive.once('error', fail);
		archive.on('progress', (progress) => {
			if (!onProgress) return;
			try {
				onProgress({
					processedBytes: progress.fs.processedBytes,
					totalBytes: progress.fs.totalBytes,
				});
			} catch (error) {
				log.warn('Zip progress callback failed:', error);
			}
		});

		archive.pipe(output);
		if (isFolder) {
			archive.directory(sourcePath, path.basename(sourcePath)); // Include folder name in zip
		} else {
			archive.file(sourcePath, { name: path.basename(sourcePath) }); // Include file with its name
		}
		void archive.finalize().catch(fail);
	});
}

/**
 * Reads every entry to prove the central directory, compressed streams, sizes,
 * and CRC-32 values are intact before a staged archive is published.
 */
export async function validateZipFile(
	archivePath: string,
	onProgress?: (progress: ZipValidationProgress) => void,
	signal?: AbortSignal,
	checkEntry?: (entry: yauzl.Entry) => void,
): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		if (signal?.aborted) {
			reject(getAbortError(signal));
			return;
		}

		let openCompleted = false;
		const abortWhileOpening = () => {
			if (openCompleted) return;
			openCompleted = true;
			reject(getAbortError(signal as AbortSignal));
		};
		signal?.addEventListener('abort', abortWhileOpening, { once: true });
		yauzl.open(archivePath, {
			autoClose: true,
			lazyEntries: true,
			// Match extract-zip's normalization of Windows separators for imported ZIPs.
			strictFileNames: !checkEntry,
			validateEntrySizes: true,
		}, (openError, zipFile) => {
			if (openCompleted) {
				zipFile?.close();
				return;
			}
			openCompleted = true;
			signal?.removeEventListener('abort', abortWhileOpening);
			if (openError || !zipFile) {
				if (openError && 'code' in openError) reject(openError);
				else reject(new ArchiveIntegrityError(`ZIP archive could not be opened: ${openError?.message || 'Unknown ZIP error'}`));
				return;
			}

			let settled = false;
			let processedBytes = 0;
			let entries = 0;
			let activeStreamTimeout: NodeJS.Timeout | null = null;
			let activeStream: Readable | null = null;
			let abortValidation: (() => void) | null = null;

			const clearActiveStreamTimeout = () => {
				if (!activeStreamTimeout) return;
				clearTimeout(activeStreamTimeout);
				activeStreamTimeout = null;
			};

			const fail = (error: Error) => {
				if (settled) return;
				settled = true;
				clearActiveStreamTimeout();
				if (abortValidation) signal?.removeEventListener('abort', abortValidation);
				activeStream?.destroy();
				activeStream = null;
				reject(error);
				try {
					zipFile.close();
				} catch (closeError) {
					log.warn('Could not close invalid ZIP archive:', closeError);
				}
			};
			abortValidation = () => fail(getAbortError(signal as AbortSignal));
			signal?.addEventListener('abort', abortValidation, { once: true });
			if (signal?.aborted) {
				abortValidation();
				return;
			}

			// yauzl also emits path-policy errors here. Only retry known structural
			// failures, which have no separate error codes in yauzl.
			zipFile.once('error', error => {
				const corrupt = /^(unexpected EOF|invalid central directory file header signature|compressed\/uncompressed size mismatch)/.test(error.message);
				fail(corrupt ? new ArchiveIntegrityError(error.message) : error);
			});
			zipFile.once('end', () => {
				if (settled) return;
				if (entries !== zipFile.entryCount) {
					fail(new ArchiveIntegrityError(`ZIP archive entry count mismatch: expected ${zipFile.entryCount}, read ${entries}`));
					return;
				}
				settled = true;
				clearActiveStreamTimeout();
				if (abortValidation) signal?.removeEventListener('abort', abortValidation);
				resolve();
			});
			zipFile.on('entry', (entry: yauzl.Entry) => {
				if (settled) return;
				entries += 1;
				try {
					checkEntry?.(entry);
				} catch (error) {
					fail(error as Error);
					return;
				}
				if (entry.isEncrypted()) {
					fail(new Error(`ZIP archive contains an encrypted entry: ${entry.fileName}`));
					return;
				}

				if (entry.fileName.endsWith('/') && (entry.uncompressedSize !== 0 || entry.crc32 !== 0)) {
					fail(new Error(`Invalid ZIP directory entry: ${entry.fileName}`));
					return;
				}
				if (entry.fileName.endsWith('/') && entry.compressedSize === 0) {
					try {
						onProgress?.({ processedBytes, entries });
					} catch (error) {
						log.warn('ZIP validation progress callback failed:', error);
					}
					zipFile.readEntry();
					return;
				}

				zipFile.openReadStream(entry, (streamError, stream) => {
					if (settled) {
						stream?.destroy();
						return;
					}
					if (streamError || !stream) {
						const message = `Could not read ZIP entry ${entry.fileName}: ${streamError?.message || 'Unknown ZIP error'}`;
						const corrupt = /^(unexpected EOF|invalid local file header signature|file data overflows file bounds)/.test(streamError?.message ?? '');
						fail(corrupt ? new ArchiveIntegrityError(message) : new Error(message));
						return;
					}
					activeStream = stream;

					let entryCrc: number | undefined;
					let streamEnded = false;
					let streamTimeout: NodeJS.Timeout | null = null;
					const clearStreamTimeout = () => {
						if (!streamTimeout) return;
						clearTimeout(streamTimeout);
						if (activeStreamTimeout === streamTimeout) activeStreamTimeout = null;
						streamTimeout = null;
					};
					const resetStreamTimeout = () => {
						clearStreamTimeout();
						streamTimeout = setTimeout(() => {
							fail(new Error(`Timed out while validating ZIP entry: ${entry.fileName}`));
						}, ZIP_ENTRY_INACTIVITY_TIMEOUT_MS);
						activeStreamTimeout = streamTimeout;
					};
					resetStreamTimeout();
					stream.on('data', (chunk: Buffer) => {
						resetStreamTimeout();
						entryCrc = crc32(chunk, entryCrc);
						processedBytes += chunk.length;
						try {
							onProgress?.({ processedBytes, entries });
						} catch (error) {
							log.warn('ZIP validation progress callback failed:', error);
						}
					});
					stream.once('error', (error) => {
						clearStreamTimeout();
						// yauzl forwards filesystem read errors through the inflate stream.
						if ('syscall' in error) return fail(error);
						fail(new ArchiveIntegrityError(`Could not decompress ZIP entry ${entry.fileName}: ${error.message}`));
					});
					stream.once('close', () => {
						clearStreamTimeout();
						if (activeStream === stream) activeStream = null;
						if (!streamEnded && !settled) {
							fail(new ArchiveIntegrityError(`ZIP entry closed before it was fully read: ${entry.fileName}`));
						}
					});
					stream.once('end', () => {
						streamEnded = true;
						clearStreamTimeout();
						if (activeStream === stream) activeStream = null;
						if (settled) return;
						if (((entryCrc ?? 0) >>> 0) !== (entry.crc32 >>> 0)) {
							fail(new ArchiveIntegrityError(`CRC mismatch in ZIP entry: ${entry.fileName}`));
							return;
						}
						zipFile.readEntry();
					});
				});
			});

			zipFile.readEntry();
		});
	});
}

export function assertSafeFileName(name: string) {
	if (typeof name !== 'string' || !name || /[\\/:*?"<>|\x00-\x1f]|[. ]$/.test(name)
		|| /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
		throw new Error(`Invalid file name: ${name}`);
	}
}

function checkInstallEntry(entry: yauzl.Entry) {
	if (((entry.externalFileAttributes >>> 16) & fs.constants.S_IFMT) === fs.constants.S_IFLNK) {
		throw new Error(`Archive contains a symbolic link: ${entry.fileName}`);
	}
	for (const part of entry.fileName.replace(/\/$/, '').split('/')) assertSafeFileName(part);
}

export async function unzipFile(targetPath: string, destinationPath: string) {
	const names = new Set<string>();
	await validateZipFile(targetPath, undefined, undefined, entry => {
		checkInstallEntry(entry);
		const name = entry.fileName.replace(/\/$/, '').toLowerCase();
		if (names.has(name)) throw new Error(`Duplicate ZIP entry: ${entry.fileName}`);
		names.add(name);
	});
	// Enforce the link restriction in the extractor as well, before it creates any link.
	await extract(targetPath, { dir: destinationPath, onEntry: checkInstallEntry });
}
