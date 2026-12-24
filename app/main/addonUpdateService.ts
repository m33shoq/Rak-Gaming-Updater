import log from 'electron-log/main';
import { IPC_EVENTS, type AddonEntry, type AddonInstallState } from '../events';
import { isSameFile } from '../fileDataIdentity';
import { checkInstalledAddon } from './addonInstallation';
import { DownloadInterruptedError, type FileManagementService } from './fileManagement';
import mainWindowWrapper from './MainWindowWrapper';
import store from './store';
import { getWoWPath } from './wowPathUtility';

function inProgress(entry: AddonEntry) {
	const status = entry.state.status;
	return status === 'downloading' || status === 'queued' || status === 'installing';
}

// Keep the disk result with the catalog entry that was checked. Entries survive
// a metadata refresh, but replacing a package retires its pending work.
export class AddonUpdateService {
	private rows: AddonEntry[] = [];
	private readonly interrupted = new WeakSet<AddonInstallState>();
	private connection = 0;

	constructor(private readonly installer: FileManagementService) {}

	get entries() {
		return this.rows;
	}

	resumeAutomaticUpdates(reason: 'enabled' | 'reconnected') {
		if (reason === 'reconnected') this.connection++;
		if (!store.get('autoUpdate')) return;
		return this.rescan(this.rows.filter(row => {
			const pending = row.state.status === 'install' || row.state.status === 'update';
			return this.interrupted.has(row.state) || (reason === 'enabled' && pending);
		}));
	}

	reconcile(files: FileData[], rescan = false) {
		const previous = this.rows;
		this.rows = files.map(file => {
			const row = previous.find(entry => isSameFile(entry.file, file));
			if (row) {
				row.file = file;
				return row;
			}
			return { file, state: { status: 'checking', canInstall: false } };
		});
		for (const entry of previous) {
			if (!this.rows.includes(entry)) this.installer.retireFile(entry.file);
		}
		const contents = mainWindowWrapper.webContents;
		if (contents && !contents.isDestroyed()) contents.send(IPC_EVENTS.UPDATER_CATALOG_CHANGED, this.rows);

		return this.rescan(rescan ? this.rows : this.rows.filter(row => !previous.includes(row)));
	}

	rescan(entries = this.rows) {
		return this.check(entries.filter(row => !inProgress(row)), true);
	}

	private update(row: AddonEntry, state: AddonInstallState) {
		const previous = row.state;
		row.state = state;
		if (previous.status === 'checking' && state.status === 'checking') return;
		const contents = mainWindowWrapper.webContents;
		if (contents && !contents.isDestroyed()) contents.send(IPC_EVENTS.UPDATER_INSTALL_CHANGED, row.file, state);
	}

	private async check(pending: AddonEntry[], autoUpdate: boolean) {
		if (!pending.length) return;
		// One object per scan. A folder change or newer check supersedes a slow read.
		const checking = { status: 'checking', canInstall: false } as const;
		for (const row of pending) this.update(row, checking);
		const wowPath = getWoWPath();
		for (const row of pending) {
			const current = () => this.rows.includes(row) && row.state === checking;
			try {
				const root = await wowPath;
				if (!current()) continue;
				const status = await this.installer.readInstallationStatus(() => checkInstalledAddon(root, row.file));
				if (!current()) continue;
				if (status !== 'install' && status !== 'update') {
					this.update(row, { status, canInstall: false });
					continue;
				}
				this.update(row, { status, canInstall: true });
				if (autoUpdate && store.get('autoUpdate')) void this.install(row.file, 'automatic');
			} catch (error) {
				if (current()) this.fail(row, error, false);
			}
		}
	}

	private fail(row: AddonEntry, error: unknown, canRetry: boolean) {
		log.error('Add-on update failed', row.file.displayName, error);
		this.update(row, {
			status: 'downloaderror', canInstall: canRetry,
			error: error instanceof Error ? error.message : String(error),
		});
	}

	async install(file: FileData, origin: 'automatic' | 'manual' = 'manual') {
		const row = this.rows.find(entry => isSameFile(entry.file, file));
		if (!row?.state.canInstall) return;
		const connection = this.connection;
		this.update(row, { status: 'downloading', percent: null, canInstall: false });
		try {
			await this.installer.downloadAndInstall(row.file, progress => {
				if (this.rows.includes(row)) this.update(row, { ...progress, canInstall: false });
			});
		} catch (error) {
			if (!this.rows.includes(row)) return;
			this.fail(row, error, true);
			if (origin === 'automatic' && error instanceof DownloadInterruptedError) {
				this.interrupted.add(row.state);
				// Reconnect can finish while the old transfer is cleaning up.
				if (connection !== this.connection && store.get('autoUpdate')) return this.rescan([row]);
			}
			return;
		}
		// Verify the result without starting another download. A replacement has its own check.
		if (this.rows.includes(row)) await this.check([row], false);
	}
}
