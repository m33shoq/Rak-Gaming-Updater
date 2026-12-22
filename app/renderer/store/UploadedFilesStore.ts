import { defineStore } from 'pinia';
import log from 'electron-log/renderer';
import { ref, computed } from 'vue';
import { IPC_EVENTS, type AddonEntry, type AddonInstallState, type FileUploadState } from '@/events';
import { isSameFile } from '@/fileDataIdentity';

export const useUploadedFilesStore = defineStore('UploadedFiles', () => {
	const entries = ref<AddonEntry[]>([]);
	const uploads = ref<FileUploadState[]>([]);
	const completedUploadTimers = new Map<string, ReturnType<typeof setTimeout>>();
	const mergedUploadIds = new Set<string>();

	const getFiles = computed(() => entries.value.map(row => row.file));
	const getUploads = computed(() => uploads.value);

	function fetchFiles() {
		ipc.send(IPC_EVENTS.UPDATER_REQUEST_CATALOG, true);
	}

	function downloadFile(file: FileData) {
		ipc.send(IPC_EVENTS.UPDATER_DOWNLOAD_FILE, { ...file });
	}

	const mergeUpload = (id: string) => {
		mergedUploadIds.add(id);
		setTimeout(() => mergedUploadIds.delete(id), 30_000);
		dismissUpload(id);
	};
	const updateUploadState = (upload: FileUploadState) => {
		if (mergedUploadIds.has(upload.id)) return;
		const { fileData } = upload;
		if (fileData && getFiles.value.some(file => isSameFile(file, fileData))) {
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
	const dismissUpload = (uploadId: string) => {
		const timer = completedUploadTimers.get(uploadId);
		if (timer) clearTimeout(timer);
		completedUploadTimers.delete(uploadId);
		uploads.value = uploads.value.filter(upload => upload.id !== uploadId);
	};

	ipc.on(IPC_EVENTS.UPDATER_CATALOG_CHANGED, (_event, catalog: AddonEntry[]) => {
		entries.value = catalog;
		for (const { id, fileData } of uploads.value) {
			if (fileData && catalog.some(row => isSameFile(row.file, fileData))) mergeUpload(id);
		}
	});

	ipc.on(IPC_EVENTS.UPDATER_INSTALL_CHANGED, (_event, file: FileData, state: AddonInstallState) => {
		const row = entries.value.find(entry => isSameFile(entry.file, file));
		if (row) row.state = state;
	});
	ipc.send(IPC_EVENTS.UPDATER_REQUEST_CATALOG);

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

	return { entries, getFiles, getUploads, fetchFiles, downloadFile, dismissUpload };
});
