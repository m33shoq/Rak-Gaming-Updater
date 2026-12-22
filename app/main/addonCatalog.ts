import { net } from 'electron';
import { getInstallTarget, isSameFile } from '../fileDataIdentity';
import { SERVER_EXISTING_FILES_ENDPOINT } from './serverEndpoints';
import store from './store';

// Both the installer and the screen consume this list. The server reads it
// from memory, so a refresh never needs to enumerate cloud storage.
export class AddonCatalog {
	private current: FileData[] = [];
	private rescanRequested = false;
	private latestList: Promise<void> | null = null;

	constructor(private readonly onChange: (files: FileData[], rescan: boolean) => void) {}

	get files() {
		return this.current;
	}

	private replace(files: FileData[], rescan = false) {
		this.current = files;
		this.onChange(files, rescan);
	}

	publish(file: FileData) {
		// An intentional rollback can have an older mtime than its predecessor.
		const target = getInstallTarget(file);
		this.replace([...this.current.filter(entry => getInstallTarget(entry) !== target), file]);
	}

	remove(file: FileData) {
		this.replace(this.current.filter(entry =>
			!isSameFile(entry, file) || entry.publicationId !== file.publicationId));
	}

	private async readFiles(): Promise<FileData[]> {
		const response = await net.fetch(SERVER_EXISTING_FILES_ENDPOINT, {
			cache: 'no-store',
			headers: { Authorization: `Bearer ${store.get('authToken')}` },
			signal: AbortSignal.timeout(30_000),
		});
		if (!response.ok) throw new Error(`Could not check uploaded files: HTTP ${response.status}`);
		const { files } = await response.json() as { files?: FileData[] };
		if (!Array.isArray(files)) throw new Error('Invalid uploaded files response');
		return files;
	}

	async checkForDuplicate(upload: FileData) {
		const previous = this.current.find(file => isSameFile(file, upload));
		const files = await this.readFiles();
		if (files.some(file => isSameFile(file, upload))) throw new Error('This exact file is already uploaded.');

		// A missed deletion could falsely confirm this upload. Retire just that
		// listing without sending other packages to Auto-update.
		if (previous) this.remove(previous);
	}

	// A lost upload reply can leave the previous version listed for minutes.
	// Only a confirmed publication may reach the installer through this poll.
	async confirmUpload(upload: FileData) {
		const before = this.current;
		const match = (await this.readFiles()).find(file => isSameFile(file, upload));
		if (match && this.current === before) this.publish(match);
	}

	refresh(rescan = false): Promise<void> {
		// A manual check applies to the winning list, even if another refresh overtakes it.
		this.rescanRequested ||= rescan;
		const before = this.current;
		const request: Promise<void> = this.readFiles().then(files => {
			// A newer list wins. If only a socket event intervened, fetch the
			// complete list again so we still recover any other missed changes.
			if (this.latestList !== request) return this.latestList;
			if (this.current !== before) return this.refresh();
			const checkAll = this.rescanRequested;
			this.rescanRequested = false;
			this.replace(files.filter((file, index) =>
				files.findIndex(entry => isSameFile(entry, file)) === index), checkAll);
		}).catch(error => {
			if (this.latestList === request) this.rescanRequested = false;
			throw error;
		});
		this.latestList = request;
		return request;
	}
}
