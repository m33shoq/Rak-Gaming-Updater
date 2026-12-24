import log from 'electron-log/renderer';
import { ref, shallowRef } from 'vue';

import { IPC_EVENTS } from '@/events';
import { useIpcOn } from '@/renderer/composables/useIpcOn';

type YoutubeVideoInfo = {
	byId: Record<string, YouTubeVideo>;
};

export function useYoutubeVideoInfo() {
	const youtubeVideoInfo = shallowRef<YoutubeVideoInfo>({ byId: {} });
	const videoCatalogStatus = ref<'loading' | 'ready' | 'error'>('loading');
	let requestID = 0;
	let appliedID = 0;
	let refreshID = 0;

	async function fetchYoutubeVideoInfo() {
		const id = ++requestID;
		let videos: YoutubeVideoInfo | null;
		try {
			videos = await ipc.invoke(IPC_EVENTS.YOUTUBE_VIDEO_INFO_GET);
		} catch (error) {
			log.warn('Failed to refresh YouTube videos', error);
			return null;
		}
		if (!videos) return null;

		// A link validates its target before publishing. If a newer snapshot
		// already landed, use that catalog and never write the old one back.
		return {
			get videos() { return id < appliedID ? youtubeVideoInfo.value : videos; },
			apply() {
				if (id <= appliedID) return;
				appliedID = id;
				youtubeVideoInfo.value = videos;
				videoCatalogStatus.value = 'ready';
			},
		};
	}

	async function refreshVideoCatalog(): Promise<void> {
		const id = ++refreshID;
		if (videoCatalogStatus.value === 'error') videoCatalogStatus.value = 'loading';
		const snapshot = await fetchYoutubeVideoInfo();
		if (id !== refreshID) return;
		if (snapshot) snapshot.apply();
		else if (videoCatalogStatus.value === 'loading') videoCatalogStatus.value = 'error';
	}

	useIpcOn(IPC_EVENTS.SOCKET_CONNECTED_CALLBACK, refreshVideoCatalog);
	useIpcOn(IPC_EVENTS.YOUTUBE_VIDEO_INFO_UPDATED, refreshVideoCatalog);
	void refreshVideoCatalog();

	return { youtubeVideoInfo, videoCatalogStatus, fetchYoutubeVideoInfo, refreshVideoCatalog };
}
