import log from 'electron-log/main';
import { IPC_EVENTS, type AddonEntry, type AddonInstallState } from '../events';
import { getInstallTarget, isSameFile } from '../fileDataIdentity';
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
			return (this.interrupted.has(row.state) || (reason === 'enabled' && pending)) && this.isLatest(row);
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
		const retiredTargets = new Set<string>();
		for (const entry of previous) {
			if (this.rows.includes(entry)) continue;
			this.installer.retireFile(entry.file);
			retiredTargets.add(getInstallTarget(entry.file));
		}
		const contents = mainWindowWrapper.webContents;
		if (contents && !contents.isDestroyed()) contents.send(IPC_EVENTS.UPDATER_CATALOG_CHANGED, this.rows);

		// A retired job may have been blocking another version at the same destination.
		return this.rescan(this.rows.filter(row =>
			rescan || !previous.includes(row) || retiredTargets.has(getInstallTarget(row.file))));
	}

	rescan(entries = this.rows) {
		const busy = new Set(this.rows.filter(inProgress).map(row => getInstallTarget(row.file)));
		return this.check(entries.filter(row => !busy.has(getInstallTarget(row.file))), true);
	}

	private update(row: AddonEntry, state: AddonInstallState) {
		const previous = row.state;
		row.state = state;
		if (previous.status === 'checking' && state.status === 'checking') return;
		const contents = mainWindowWrapper.webContents;
		if (contents && !contents.isDestroyed()) contents.send(IPC_EVENTS.UPDATER_INSTALL_CHANGED, row.file, state);
	}

	private forTarget(file: FileData) {
		const target = getInstallTarget(file);
		return this.rows.filter(row => getInstallTarget(row.file) === target);
	}

	// Older catalogs can list several versions for one destination. The last
	// entry wins ties, matching the selection in previous updater releases.
	private isLatest(row: AddonEntry) {
		return this.forTarget(row.file).reduce((a, b) => b.file.timestamp >= a.file.timestamp ? b : a) === row;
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
				if (autoUpdate && store.get('autoUpdate') && this.isLatest(row)) void this.install(row.file, 'automatic');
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
		for (const other of this.forTarget(row.file)) {
			if (other !== row) this.update(other, { status: 'checking', canInstall: false });
		}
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
				if (connection !== this.connection && store.get('autoUpdate')) return this.rescan(this.forTarget(row.file));
			}
			return this.check(this.forTarget(row.file).filter(other => other !== row), false);
		}
		// A replacement already scheduled its own check behind the live moves.
		// Never undo an explicit version choice by auto-updating after a successful install.
		if (this.rows.includes(row)) await this.check(this.forTarget(row.file), false);
	}
}
