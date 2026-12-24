import { net } from 'electron';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { PassThrough, Readable } from 'node:stream';
import type { ReadableStream } from 'node:stream/web';
import { pipeline } from 'node:stream/promises';
import log from 'electron-log/main';
import { nanoid } from 'nanoid';
import type { Socket } from 'socket.io-client';
import { IPC_EVENTS, SOCKET_EVENTS, type AddonInstallProgress } from '../events';
import { getInstallTarget, isSameFile } from '../fileDataIdentity';
import { ArchiveIntegrityError } from './zipHandler';
import { getInstallDirectory, installArchive } from './addonInstallation';
import mainWindowWrapper from './MainWindowWrapper';
import { SERVER_DOWNLOAD_ENDPOINT } from './serverEndpoints';
import store from './store';
import { getWoWPath } from './wowPathUtility';

const DOWNLOAD_TIMEOUT_MS = 30_000;

type DownloadProgress = (size: number, total: number) => void;

type ReportProgress = (progress: AddonInstallProgress) => void;

// Another source can resolve a rejected request or broken transfer. Only
// interrupted transfers qualify for automatic retry on reconnect.
class DownloadSourceError extends Error {}
export class DownloadInterruptedError extends DownloadSourceError {}

function interrupted(error: unknown): never {
	throw new DownloadInterruptedError(error instanceof Error ? error.message : String(error), { cause: error });
}

async function downloadHttp(file: FileData, output: string, progress: DownloadProgress, signedURL?: string) {
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
	try {
		const endpoint = `${SERVER_DOWNLOAD_ENDPOINT}/${encodeURIComponent(file.displayName)}/${encodeURIComponent(file.hash)}`;
		const target = new URLSearchParams({ relativePath: file.relativePath, fileName: file.fileName });
		if (file.packageHash) target.set('packageHash', file.packageHash);
		const response = await net.fetch(signedURL ?? `${endpoint}?${target}`, {
			headers: signedURL ? {} : { Authorization: `Bearer ${store.get('authToken')}` },
			credentials: 'omit',
			signal: controller.signal,
		}).catch(interrupted);
		if (!response.ok || !response.body) throw new DownloadSourceError(`Download failed (HTTP ${response.status})`);
		const length = response.headers.has('content-encoding') ? 0 : Number(response.headers.get('content-length'));
		let size = 0;
		const input = Readable.fromWeb(response.body as ReadableStream<Uint8Array>);
		input.on('data', chunk => {
			timeout.refresh();
			size += chunk.byteLength;
			progress(size, length);
		});
		// pipeline propagates either side's error to the other. Record whether
		// the response failed first so a disk write failure stays local.
		const destination = fs.createWriteStream(output);
		let networkFailure = false;
		input.once('error', () => { networkFailure = !destination.errored; });
		try {
			await pipeline(input, destination, { signal: controller.signal });
		} catch (error) {
			if (controller.signal.aborted || networkFailure) interrupted(error);
			throw error;
		}
		if (!size || (length && length !== size)) throw new DownloadInterruptedError('Incomplete HTTP download');
	} finally {
		clearTimeout(timeout);
		controller.abort();
	}
}

export class FileManagementService {
	private installing = Promise.resolve();
	private pendingDownloads = 0;
	private resolving = new Map<string, { file: FileData }>();
	private active = new Map<string, { file: FileData; wowPath: string }>();

	private publication: Promise<void> | null = null;
	private installRevision = 0;

	constructor(private socket: Socket, private readonly isClosing = () => false) {}

	get pendingPublication() {
		return this.publication;
	}

	// The primary folder can be missing between renames. A scan that began
	// before a move may also see mixed contents or get ENOENT during rollback.
	async readInstallationStatus<T>(check: () => Promise<T>): Promise<T> {
		for (;;) {
			if (this.publication) await this.publication;
			const revision = this.installRevision;
			try {
				const result = await check();
				if (revision === this.installRevision) return result;
			} catch (error) {
				if (revision === this.installRevision) throw error;
			}
		}
	}

	private async downloadSocket(file: FileData, output: string, progress: DownloadProgress) {
		const requestId = nanoid();
		const stream = new PassThrough();
		let size = 0;
		let total = 0;
		const timeout = setTimeout(() => stream.destroy(new DownloadInterruptedError('Socket download timed out')), DOWNLOAD_TIMEOUT_MS);
		const onDisconnect = () => stream.destroy(new DownloadInterruptedError('Socket disconnected during download'));
		const onError = (message: { requestId: string; error: string }) => {
			if (message.requestId === requestId) stream.destroy(new Error(message.error));
		};
		const onChunk = (message: { requestId: string; chunk: Buffer | ArrayBuffer; totalSize: number }) => {
			if (message.requestId !== requestId) return;
			timeout.refresh();
			total = message.totalSize;
			// Socket.IO delivers binary chunks as ArrayBuffers in the Electron client.
			if (!Buffer.isBuffer(message.chunk) && !(message.chunk instanceof ArrayBuffer)) {
				stream.destroy(new Error('Invalid socket download chunk'));
				return;
			}
			const chunk = Buffer.isBuffer(message.chunk) ? message.chunk : Buffer.from(message.chunk);
			stream.write(chunk);
			size += chunk.length;
			progress(size, total);
		};
		const onComplete = (message: { requestId: string; totalSize: number }) => {
			if (message.requestId !== requestId) return;
			total = message.totalSize ?? total;
			if (!size || (total && size !== total)) stream.destroy(new DownloadInterruptedError('Incomplete socket download'));
			else stream.end();
		};

		this.socket.on(SOCKET_EVENTS.UPDATER_DOWNLOAD_CHUNK, onChunk);
		this.socket.on(SOCKET_EVENTS.UPDATER_DOWNLOAD_COMPLETE, onComplete);
		this.socket.on(SOCKET_EVENTS.UPDATER_DOWNLOAD_ERROR, onError);
		this.socket.on('disconnect', onDisconnect);
		try {
			const written = pipeline(stream, fs.createWriteStream(output));
			this.socket.emit(SOCKET_EVENTS.UPDATER_DOWNLOAD_REQUEST, { fileData: file, requestId });
			await written;
		} catch (error) {
			if (this.socket.connected) this.socket.emit(SOCKET_EVENTS.UPDATER_DOWNLOAD_ABORT, { requestId });
			throw error;
		} finally {
			clearTimeout(timeout);
			this.socket.off(SOCKET_EVENTS.UPDATER_DOWNLOAD_CHUNK, onChunk);
			this.socket.off(SOCKET_EVENTS.UPDATER_DOWNLOAD_COMPLETE, onComplete);
			this.socket.off(SOCKET_EVENTS.UPDATER_DOWNLOAD_ERROR, onError);
			this.socket.off('disconnect', onDisconnect);
		}
	}

	private async downloadFromStorage(file: FileData, output: string, progress: DownloadProgress) {
		const link = await this.socket.timeout(DOWNLOAD_TIMEOUT_MS).emitWithAck('request-download-url', file).catch(interrupted);
		const signedURL = link?.signedURL;
		if (!signedURL || URL.parse(signedURL)?.protocol !== 'https:') throw new DownloadSourceError('Storage link unavailable');
		await downloadHttp(file, output, progress, signedURL);
	}

	get isBusy() {
		return this.pendingDownloads > 0;
	}

	private notifyBusyChanged() {
		const contents = mainWindowWrapper.webContents;
		if (contents && !contents.isDestroyed()) contents.send(IPC_EVENTS.UPDATER_INSTALL_BUSY_CHANGED, this.isBusy);
	}

	async downloadAndInstall(file: FileData, report?: ReportProgress) {
		this.pendingDownloads++;
		try {
			if (this.pendingDownloads === 1) this.notifyBusyChanged();
			return await this.runDownload(file, report);
		} finally {
			this.pendingDownloads--;
			if (!this.isBusy) this.notifyBusyChanged();
		}
	}

	// The server retired this version. Invalidate pending work even when
	// auto-update is off and no replacement download will supersede it.
	retireFile(file: FileData) {
		const target = getInstallTarget(file);
		const lookup = this.resolving.get(target);
		if (lookup && isSameFile(lookup.file, file)) this.resolving.delete(target);
		const job = this.active.get(target);
		if (job && isSameFile(job.file, file)) this.active.delete(target);
	}

	private async runDownload(file: FileData, report?: ReportProgress) {
		if (this.isClosing()) return;
		// Registry lookups may finish out of order. Only the latest request can
		// start a download, even if it has already finished by the time an older lookup returns.
		const target = getInstallTarget(file);
		const lookup = { file };
		this.resolving.set(target, lookup);
		let wowPath;
		try {
			wowPath = await getWoWPath();
			if (this.resolving.get(target) !== lookup) return;
		} finally {
			if (this.resolving.get(target) === lookup) this.resolving.delete(target);
		}
		if (!wowPath) throw new Error('WoW path is not set or invalid.');
		const active = this.active.get(target);
		if (active?.wowPath === wowPath && isSameFile(active.file, file)) return;

		const job = { wowPath, file };
		this.active.set(target, job);
		const isCurrent = () => this.active.get(target) === job;
		const canPublish = async () => (await getWoWPath()) === wowPath && isCurrent() && !this.isClosing();
		let lastPercent: number | null = null;
		const progress: DownloadProgress = (size, total) => {
			if (!isCurrent() || !total) return;
			const percent = Math.min(100, Math.floor(size / total * 100));
			if (percent === lastPercent) return;
			lastPercent = percent;
			report?.({ status: 'downloading', percent });
		};
		const output = path.join(tmpdir(), `rg-download-${nanoid()}.zip`);
		const sources = [
			() => downloadHttp(file, output, progress),
			() => this.downloadFromStorage(file, output, progress),
			() => this.downloadSocket(file, output, progress),
		];
		try {
			await getInstallDirectory(wowPath, file);
			for (const [index, download] of sources.entries()) {
				if (!isCurrent()) return;
				try {
					if (index > 0) {
						lastPercent = null;
						report?.({ status: 'downloading', percent: null });
					}
					await download();
					if (!isCurrent()) return;
					report?.({ status: 'queued' });
					// Packages can share companion folders. Only serialize the install,
					// so a corrupt archive never holds the queue during its next fetch.
					const install = this.installing.then(async () => {
						if (!await canPublish()) return;
						try {
							report?.({ status: 'installing' });
							return await installArchive(wowPath, file, output, async () => {
								if (!await canPublish()) return false;
								// Only the live rename/rollback section must block normal exit.
								this.installRevision++;
								this.publication = finished;
								return true;
							});
						} finally {
							this.publication = null;
						}
					});
					const finished = install.then(() => {}, () => {});
					this.installing = finished;
					return await install;
				} catch (error) {
					if (!(error instanceof DownloadSourceError || error instanceof ArchiveIntegrityError)) throw error;
					if (!await canPublish()) return;
					if (index === sources.length - 1 || !this.socket.connected) throw error;
					// Fetch errors can contain the signed URL.
					log.warn(index === 0 ? 'Direct download failed, trying storage' : 'Storage download failed, trying socket', file.displayName);
				}
			}
		} finally {
			if (isCurrent()) this.active.delete(target);
			await fsp.rm(output, { force: true }).catch(error => log.warn('Could not remove download', error));
		}
	}
}
