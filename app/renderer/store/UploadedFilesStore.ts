import { defineStore } from 'pinia';
import log from 'electron-log/renderer';
import { ref, computed } from 'vue';
import { IPC_EVENTS } from '@/events';
import type { FileUploadState } from '@/events';
import { getInstallTarget, isSameFile } from '@/fileDataIdentity';

import {
	DOWNLOAD_REASON_DOWNLOADING,
	DOWNLOAD_REASON_UNZIPPING,
	DOWNLOAD_REASON_CHECKING,
	DOWNLOAD_REASON_ERROR,
} from '@/constants';

interface FileDataInfo extends FileData {
	lastPacketTimestamp?: number
	shouldDownload?: boolean;
	downloadReason?: string;
	percentDownloaded?: number;
	isFullyDownloaded?: boolean;
	downloadError?: string;
}

// const dummyFileData = {
// 	fileName: 'xxxxxxxxxxxx',
// 	displayName: 'xxxxxxxxxxxx',
// 	hash: 'xxxxxxxxxxxx',
// 	relativePath: 'xxxxxxxxxxxx',
// 	timestamp: 1346789,
// 	lastPacketTimestamp: 0,
// 	shouldDownload: false,
// 	downloadReason: 'Checking...',
// 	percentDownloaded: 0,
// 	isFullyDownloaded: false,
// } as FileDataInfo;

// const dummyFileDataArray = [dummyFileData, dummyFileData, dummyFileData, dummyFileData, dummyFileData, dummyFileData, dummyFileData, dummyFileData]

function isWithin10Seconds(timestamp?: number): boolean {
	if (!timestamp) return false; // If timestamp is undefined or null, return false
	const now = Date.now();
	return now - timestamp < 10000;
}

function isDownloading(file: FileDataInfo): boolean {
	return isWithin10Seconds(file.lastPacketTimestamp) && file.percentDownloaded !== undefined && file.percentDownloaded < 100;
}

function isUnzipping(file: FileDataInfo): boolean {
	return isWithin10Seconds(file.lastPacketTimestamp) && file.percentDownloaded === 100 && !file.isFullyDownloaded;
}

function wasRecentlyDownloaded(file: FileDataInfo): boolean {
	return isWithin10Seconds(file.lastPacketTimestamp) && file.percentDownloaded !== undefined;
}

export const useUploadedFilesStore = defineStore('UploadedFiles', () => {
	const files = ref<FileDataInfo[]>([]);
	const latestByTarget = computed(() => {
		const latest = new Map<string, FileDataInfo>();
		for (const file of files.value) {
			const target = getInstallTarget(file);
			const previous = latest.get(target);
			if (!previous || file.timestamp >= previous.timestamp) latest.set(target, file);
		}
		return latest;
	});
	const pendingChecks = new WeakMap<FileDataInfo, symbol>();
	const uploads = ref<FileUploadState[]>([]);
	const completedUploadTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const mergedUploadIds = new Set<string>();

	const getFiles = computed(() => files.value);
	const getUploads = computed(() => uploads.value);
	const getLastPacketTimestamp = computed(() => (file: FileData) => {
		const fileData = files.value.find((f) => isSameFile(f, file));
		return fileData ? fileData.lastPacketTimestamp : undefined;
	});
	const getShouldDownload = computed(() => (file: FileData) => {
		const fileData = files.value.find((f) => isSameFile(f, file));
		if (!fileData) return false;
		if (isUnzipping(fileData)) return false;
		if (wasRecentlyDownloaded(fileData)) return false;
		return fileData.shouldDownload || false;
	});
	const getDownloadStatusText = computed(() => (file: FileDataInfo) => {
		if (file.downloadError) return DOWNLOAD_REASON_ERROR;
		if (isUnzipping(file)) return DOWNLOAD_REASON_UNZIPPING;
		if (isDownloading(file)) return DOWNLOAD_REASON_DOWNLOADING;
		return file.downloadReason || DOWNLOAD_REASON_CHECKING;
	});


	const setFiles = async (newFiles: FileData[]) => {
		const uniqueFiles = newFiles.filter((file, index) => (
			newFiles.findIndex(candidate => isSameFile(candidate, file)) === index
		));
		files.value = uniqueFiles.map(file => ({
			...file,
			lastPacketTimestamp: 0,
			shouldDownload: false,
			downloadReason: DOWNLOAD_REASON_CHECKING,
			percentDownloaded: 0,
			isFullyDownloaded: false
		}));
		// A reconnect can be the first confirmation after a missed socket event.
		for (const { id, fileData } of uploads.value) {
			if (fileData && uniqueFiles.some(file => isSameFile(file, fileData))) mergeUpload(id);
		}
		for (const file of files.value) {
			if (!files.value.includes(file)) continue;
			await checkDownloadStatus(file).catch((err) => {
				log.error('Error checking download status for file:', file, err);
			});
		}
	};
	const addFile = (file: FileData) => {
		const existing = files.value.find(row => isSameFile(row, file));
		if (existing) {
			existing.publicationId = file.publicationId;
			existing.timestamp = file.timestamp;
			return;
		}
		const fileData: FileDataInfo = {
			...file,
			lastPacketTimestamp: 0,
			shouldDownload: false,
			downloadReason: DOWNLOAD_REASON_CHECKING,
			percentDownloaded: 0,
			isFullyDownloaded: false
		};
		// The upload HTTP response can arrive before the old file's deletion event.
		const target = getInstallTarget(fileData);
		files.value = files.value.filter(existing => getInstallTarget(existing) !== target);
		files.value.push(fileData);
		checkDownloadStatus(fileData).catch((err) => {
			log.error('Error checking download status for file:', fileData, err);
		});
	};
	const deleteFile = (file: FileData) => {
		files.value = files.value.filter(f => !isSameFile(f, file) || f.publicationId !== file.publicationId);
	};
	const updateLastPacketInfo = (file: FileData, percent: number, timestamp: number) => {
		const foundFile = files.value.find(f => isSameFile(f, file));
		if (foundFile) {
			foundFile.lastPacketTimestamp = timestamp;
			foundFile.percentDownloaded = percent;
		}
	};
	const checkDownloadStatus = async (file: FileData, allowAutoUpdate = true) => {
		log.info('Checking download status for file:', file.displayName);
		const foundFile = files.value.find(f => isSameFile(f, file));
		if (!foundFile) return;

		// A folder change or a completed install can start another check while IPC is pending.
		const check = Symbol();
		pendingChecks.set(foundFile, check);
		const current = () => pendingChecks.get(foundFile) === check && files.value.includes(foundFile);
		foundFile.shouldDownload = false;
		foundFile.downloadReason = DOWNLOAD_REASON_CHECKING;

		const unreactiveFile = { ...file };
		try {
			const [shouldDownload, downloadReason] = await ipc.invoke(IPC_EVENTS.UPDATER_SHOULD_DOWNLOAD_FILE, unreactiveFile);
			if (!current()) return;
			foundFile.shouldDownload = shouldDownload;
			foundFile.downloadReason = downloadReason;
			foundFile.downloadError = undefined;
		} catch (error) {
			if (!current()) return;
			foundFile.downloadError = error instanceof Error ? error.message : String(error);
			foundFile.downloadReason = DOWNLOAD_REASON_ERROR;
			log.error('Could not check installed file', file.displayName, error);
			return;
		}

		if (allowAutoUpdate && foundFile.shouldDownload && await store.get('autoUpdate')
			&& current() && latestByTarget.value.get(getInstallTarget(file)) === foundFile) {
			downloadFile(file).catch((err) => {
				log.error('Error downloading file:', file.displayName, err);
			});
		}
	};
	const checkDownLoadStatusForAll = async () => {
		log.info('Checking download status for all files...');
		for (const file of files.value) {
			pendingChecks.delete(file);
			file.lastPacketTimestamp = 0;
			file.isFullyDownloaded = false;
			file.shouldDownload = false;
		}
		for (const file of files.value) {
			await checkDownloadStatus(file).catch((err) => {
				log.error('Error checking download status for file:', file, err);
			});
		}
		log.info('Download status check completed.');
	};
	const setIsFullyDownloaded = (file: FileData, isFullyDownloaded: boolean) => {
		const foundFile = files.value.find(f => isSameFile(f, file));
		if (foundFile) {
			foundFile.isFullyDownloaded = isFullyDownloaded;
			if (isFullyDownloaded) {
				foundFile.percentDownloaded = 100;
			}
		} else {
			log.warn('File not found in store:', file);
		}
	};
	let refreshNumber = 0;
	const fetchFiles = async () => {
		const request = ++refreshNumber;
		log.info('Fetching files data from API...');
		const filesData = await ipc.invoke(IPC_EVENTS.UPDATER_FETCH_FILES_LIST);
		log.info('Files data fetched:', filesData);
		if (request === refreshNumber && filesData?.files) await setFiles(filesData.files);
	};
	const downloadFile = async (file: FileData) => {
		log.info('Downloading file:', file);
		const target = getInstallTarget(file);
		for (const other of files.value) {
			if (getInstallTarget(other) === target) other.lastPacketTimestamp = 0;
		}
		const foundFile = files.value.find(f => isSameFile(f, file));
		if (foundFile) {
			foundFile.downloadError = undefined;
			foundFile.isFullyDownloaded = false;
			foundFile.percentDownloaded = 0;
			foundFile.lastPacketTimestamp = Date.now();
		}
		const unreactiveFile = { ...file };
		ipc.send(IPC_EVENTS.UPDATER_DOWNLOAD_FILE, unreactiveFile);
	};
	const mergeUpload = (id: string) => {
		mergedUploadIds.add(id);
		setTimeout(() => mergedUploadIds.delete(id), 30_000);
		dismissUpload(id);
	};
	const updateUploadState = (upload: FileUploadState) => {
		if (mergedUploadIds.has(upload.id)) return;
		if (upload.fileData && files.value.some(file => isSameFile(file, upload.fileData as FileData))) {
			mergeUpload(upload.id);
			return;
		}
		const existingIndex = uploads.value.findIndex(item => item.id === upload.id);
		if (existingIndex === -1) {
			uploads.value.push(upload);
		} else {
			uploads.value[existingIndex] = upload;
		}

		const existingTimer = completedUploadTimers.get(upload.id);
		if (existingTimer) {
			clearTimeout(existingTimer);
			completedUploadTimers.delete(upload.id);
		}
		if (upload.status === 'completed') {
			completedUploadTimers.set(upload.id, setTimeout(() => {
				dismissUpload(upload.id);
			}, 5000));
		}
	};
	const mergePublishedFile = (file: FileData) => {
		for (const upload of uploads.value) {
			if (upload.fileData && isSameFile(upload.fileData, file)) mergeUpload(upload.id);
		}
		addFile(file);
	};
	const dismissUpload = (uploadId: string) => {
		const timer = completedUploadTimers.get(uploadId);
		if (timer) clearTimeout(timer);
		completedUploadTimers.delete(uploadId);
		uploads.value = uploads.value.filter(upload => upload.id !== uploadId);
	};

	ipc.on(IPC_EVENTS.SOCKET_CONNECTED_CALLBACK, async () => {
		fetchFiles();
	});

	ipc.on(IPC_EVENTS.UPDATER_FILE_CHUNK_RECEIVED_CALLBACK, (event, fileData: FileData, percent: number) => {
		updateLastPacketInfo(fileData, percent, Date.now());
	});

	ipc.on(IPC_EVENTS.UPDATER_FILE_ERROR_CALLBACK, (event, fileData: FileData, errorCode: string) => {
		const foundFile = files.value.find(f => isSameFile(f, fileData));
		if (foundFile) {
			foundFile.downloadError = errorCode;
			foundFile.lastPacketTimestamp = 0;
		}
	});

	ipc.on(IPC_EVENTS.UPDATER_FILE_DOWNLOADED_CALLBACK, async (event, fileData: FileData, retired = false) => {
		log.info('File downloaded:', fileData.displayName);
		// All versions share the installed contents. Refresh their status without
		// triggering another auto-update after an explicit manual version choice.
		const target = getInstallTarget(fileData);
		const affected = files.value.filter(file => getInstallTarget(file) === target);
		const recheckLatest = retired || !affected.some(file => isSameFile(file, fileData));
		await Promise.all(affected.map(file => {
			file.lastPacketTimestamp = 0;
			setIsFullyDownloaded(file, isSameFile(file, fileData));
			return checkDownloadStatus(file, recheckLatest && !isSameFile(file, fileData));
		}));
	});

	ipc.on(IPC_EVENTS.UPDATER_FILE_NOT_FOUND_CALLBACK, (event, fileData: FileData) => {
		log.info('File not found:', fileData);
	});

	ipc.on(IPC_EVENTS.UPDATER_NEW_FILE_CALLBACK, async (event, fileData: FileData) => {
		log.info('New file received:', fileData);
		mergePublishedFile(fileData);
	});

	ipc.on(IPC_EVENTS.UPDATER_FILE_DELETED_CALLBACK, (event, fileData: FileData) => {
		log.info('File deleted:', fileData);
		deleteFile(fileData);
	});

	ipc.on(IPC_EVENTS.PUSHER_UPLOAD_STATE_CALLBACK, (event, upload: FileUploadState) => {
		updateUploadState(upload);
	});
	void ipc.invoke(IPC_EVENTS.PUSHER_UPLOADS_STATE_GET).then((currentUploads: FileUploadState[]) => {
		for (const upload of currentUploads) {
			if (!uploads.value.some(currentUpload => currentUpload.id === upload.id)) {
				updateUploadState(upload);
			}
		}
	}).catch((error) => {
		log.warn('Failed to restore file upload progress', error);
	});

	return {
		files,

		getFiles,
		getUploads,
		getLastPacketTimestamp,
		getShouldDownload,
		getDownloadStatusText,

		setFiles,
		addFile,
		deleteFile,
		updateLastPacketInfo,
		checkDownloadStatus,
		checkDownLoadStatusForAll,
		setIsFullyDownloaded,
		fetchFiles,
		downloadFile,
		updateUploadState,
		dismissUpload,
	};
})
