import log from 'electron-log/renderer';
import { computed, nextTick, ref, watch, type ComputedRef, type Ref } from 'vue';

import type { ReviewReportListItem } from '@/reviewReports';
import {
	reconcileReviewVideoSelection,
	reviewVideoOverlapsWindow,
	shouldConstrainReviewVideoSelection,
} from '@/reviewVideoSelection';

type YoutubeVideoInfo = {
	byId?: Record<string, YouTubeVideo>;
};

type ReviewVideoSelectionOptions = {
	youtubeVideoInfo: Ref<YoutubeVideoInfo>;
	refreshYoutubeVideoInfo: () => Promise<unknown>;
	selectedReportCode: Ref<string | null>;
	selectedReportIsCustom: ComputedRef<boolean>;
	selectedReport: ComputedRef<ReviewReportListItem | null>;
	reportDetails: Ref<reportDetails | null>;
	selectedFightID: Ref<number | null>;
	selectedFight: ComputedRef<fightDetails | null>;
};

export function useReviewVideoSelection(options: ReviewVideoSelectionOptions) {
	const selectedVideoInfo = ref<YouTubeVideo | null>(null);
	const pendingDirectVideoSeekSeconds = ref<number | null>(null);

	const getSelectedVideoId = computed(() => selectedVideoInfo.value?.id || null);
	const selectionIsTimeConstrained = computed(() => shouldConstrainReviewVideoSelection(
		options.selectedReportCode.value,
		options.selectedReportIsCustom.value,
	));

	function setSelectedVideoInfo(video: YouTubeVideo | null): void {
		selectedVideoInfo.value = video;
	}

	function consumePendingDirectVideoSeekSeconds(): number | null {
		const value = pendingDirectVideoSeekSeconds.value;
		pendingDirectVideoSeekSeconds.value = null;
		return value;
	}

	function getSelectedFightAbsoluteWindow(): { start: number; end: number } | null {
		const reportStart = options.selectedReport.value?.startTime ?? options.reportDetails.value?.startTime;
		const fight = options.selectedFight.value;
		if (!Number.isFinite(reportStart) || !fight) return null;
		return {
			start: reportStart! + fight.startTime,
			end: reportStart! + fight.endTime,
		};
	}

	const videoList = computed<YouTubeVideo[]>(() => {
		const selectedReport = options.selectedReport.value;
		const reportStart = selectedReport?.startTime ?? options.reportDetails.value?.startTime;
		// The fight dropdown refreshes details independently of the report list.
		const reportEnd = Math.max(selectedReport?.endTime ?? 0, options.reportDetails.value?.endTime ?? 0);
		const fight = getSelectedFightAbsoluteWindow();
		const now = Date.now();
		const videos = Object.values(options.youtubeVideoInfo.value.byId || {});

		return videos.filter(video => (
			!selectionIsTimeConstrained.value
			|| !Number.isFinite(reportStart)
			|| (!fight && !reportEnd)
			|| reviewVideoOverlapsWindow(video, fight?.start ?? reportStart!, fight?.end ?? reportEnd, now)
		)).sort((left, right) => (right.startTime || 0) - (left.startTime || 0));
	});

	function ensureSelectedVideoIsAvailable(reportCode: string | null): void {
		const nextSelection = reconcileReviewVideoSelection(
			selectedVideoInfo.value,
			videoList.value,
			shouldConstrainReviewVideoSelection(reportCode, options.selectedReportIsCustom.value),
		);
		if (nextSelection !== selectedVideoInfo.value) setSelectedVideoInfo(nextSelection);
	}

	watch(videoList, () => {
		ensureSelectedVideoIsAvailable(options.selectedReportCode.value);
	}, { flush: 'sync' });

	async function openVideoFromDeepLink(videoId: string, timestampSeconds: number) {
		const normalizedVideoId = videoId.trim();
		if (!normalizedVideoId) {
			return { success: false, error: 'Deep link is missing a video ID.' };
		}

		await options.refreshYoutubeVideoInfo();

		const targetVideo = options.youtubeVideoInfo.value.byId?.[normalizedVideoId] ?? null;
		if (!targetVideo) {
			return { success: false, error: `Video ${normalizedVideoId} was not found.` };
		}

		// Reject invalid links before changing the current report, fight or player.
		if (!Number.isFinite(timestampSeconds) || timestampSeconds < 0
			|| (targetVideo.duration > 0 && timestampSeconds > targetVideo.duration / 1000)) {
			return { success: false, error: 'That timestamp is outside the selected stream.' };
		}

		if (options.selectedReportCode.value && !videoList.value.some(video => video.id === targetVideo.id)) {
			log.info('Deep linked video is not relevant to currently selected report/fight, clearing selection');
			options.selectedFightID.value = null;

			if (options.selectedReportCode.value !== null) {
				options.selectedReportCode.value = null;
				options.reportDetails.value = null;
				await nextTick();
			}
		}

		setSelectedVideoInfo(targetVideo);
		pendingDirectVideoSeekSeconds.value = timestampSeconds;
		log.info('Opened video from deep link', { videoId: normalizedVideoId, timestampSeconds });

		return { success: true };
	}

	return {
		consumePendingDirectVideoSeekSeconds,
		ensureSelectedVideoIsAvailable,
		getSelectedVideoId,
		openVideoFromDeepLink,
		pendingDirectVideoSeekSeconds,
		selectedVideoInfo,
		setSelectedVideoInfo,
		videoList,
	};
}
