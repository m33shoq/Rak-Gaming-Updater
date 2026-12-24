import log from 'electron-log/renderer';
import { computed, watch, type ComputedRef, type Ref } from 'vue';

import type { ReviewPlaybackSession } from '@/renderer/composables/useReviewPlaybackSession';
import { useYoutubeVideoInfo } from '@/renderer/composables/useYoutubeVideoInfo';
import { isReviewVideoTimeValid, shouldPlayReviewSeek, type ReviewSeekSource } from '@/renderer/reviewPlayback';
import type { ReviewReportListItem } from '@/reviewReports';
import {
	reconcileReviewVideoSelection,
	reviewVideoOverlapsWindow,
	shouldConstrainReviewVideoSelection,
} from '@/reviewVideoSelection';

type ReviewVideoSelectionOptions = {
	playback: ReviewPlaybackSession;
	requestReportDataForCode: (reportCode: string) => Promise<boolean>;
	pinReportForSession: (reportCode: string) => boolean;
	setSelectedReport: (reportCode: string | null) => void;
	setSelectedFight: (fightID: number | null) => void;
	selectedReportCode: Ref<string | null>;
	selectedReportIsCustom: ComputedRef<boolean>;
	selectedReport: ComputedRef<ReviewReportListItem | null>;
	reportDetails: Ref<reportDetails | null>;
	selectedFightID: Ref<number | null>;
	selectedFight: ComputedRef<fightDetails | null>;
	fightStartMs: ComputedRef<number>;
};

export function useReviewVideoSelection(options: ReviewVideoSelectionOptions) {
	const { youtubeVideoInfo, videoCatalogStatus, fetchYoutubeVideoInfo, refreshVideoCatalog } = useYoutubeVideoInfo();
	const { playback } = options;
	// Both kinds of links need an async lookup. A later navigation wins
	// even if an earlier request is the last one to finish.
	let navigationID = 0;

	const selectionIsTimeConstrained = computed(() => shouldConstrainReviewVideoSelection(
		options.selectedReportCode.value,
		options.selectedReportIsCustom.value,
	));

	const reportStartMs = computed(() => options.selectedReport.value?.startTime ?? options.reportDetails.value?.startTime);
	const recordings = computed(() => Object.values(youtubeVideoInfo.value.byId)
		.sort((left, right) => right.startTime - left.startTime));

	function recordingsInWindow(start: number, end: number): YouTubeVideo[] {
		const now = Date.now();
		return recordings.value.filter(video => reviewVideoOverlapsWindow(video, start, end, now));
	}

	// The indicator describes the whole report, even for a selected pull or
	// a custom report whose video picker intentionally lists every recording.
	function getReportVideoCount(report: ReviewReportListItem): number | undefined {
		if (videoCatalogStatus.value !== 'ready' || !report.endTime) return;
		return recordingsInWindow(report.startTime, report.endTime).length;
	}

	const videoList = computed<YouTubeVideo[]>(() => {
		const start = reportStartMs.value;
		if (!selectionIsTimeConstrained.value || start == null) return recordings.value;

		const fight = options.selectedFight.value;
		const windowStart = fight ? start + fight.startTime : start;
		const windowEnd = fight ? start + fight.endTime
			: options.selectedReport.value?.endTime ?? options.reportDetails.value?.endTime;
		return windowEnd ? recordingsInWindow(windowStart, windowEnd) : recordings.value;
	});

	function reconcileVideo(): boolean {
		const previousID = playback.videoID;
		// Prefer the current stream until its saved offset is known. With no
		// previous choice, show the best match for the opening immediately.
		const preferred = previousID ? youtubeVideoInfo.value.byId[previousID]
			: reportStartMs.value != null ? recordingAt(options.fightStartMs.value) : null;
		playback.video = reconcileReviewVideoSelection(
			preferred,
			videoList.value,
			selectionIsTimeConstrained.value,
		) ?? videoList.value[0] ?? null;
		return playback.videoID !== previousID;
	}

	// Selections start playback. Scrubbing, clearing filters and catalog
	// changes carry their current Play or Pause choice into the new request.
	function requestSelectionPlayback(
		source: ReviewSeekSource,
		{ seconds = 0, play = shouldPlayReviewSeek(source, playback.playing), changingPull = false } = {},
	): void {
		const fightID = options.selectedFightID.value;
		if (fightID) {
			playback.navigate({
				kind: 'fight-time', source, fightID, play, changingPull, fightTimestampSeconds: seconds,
			});
		} else if (reportStartMs.value != null) {
			playback.navigate({ kind: 'report-start', source, play, reportStartMs: reportStartMs.value });
		} else {
			playback.navigate({ kind: 'video-time', source, play, videoTimeSeconds: 0 });
		}
	}

	// Catalog updates can arrive while Reviews is closed. Keep the selected
	// recording and the detached controls current without creating an iframe.
	function recordingAt(timestampMs: number) {
		return videoList.value.find(video => playback.timeInVideo(video, timestampMs) !== undefined);
	}

	function matchDestination(): void {
		const request = playback.request;
		if (!request || playback.loadingOffsets) return;
		if (request.kind === 'video-time' || request.source === 'video-selection') return;
		const timestamp = request.kind === 'report-start'
			? request.reportStartMs
			: options.fightStartMs.value + playback.fightSeconds * 1000;
		if (playback.video && playback.timeInVideo(playback.video, timestamp) !== undefined) return;
		const match = recordingAt(timestamp);
		if (match) playback.video = match;
		else if (!playback.video && request.kind === 'fight-time') playback.unlinkedFightSeconds = playback.fightSeconds;
	}

	watch(videoList, videos => {
		const { videoID, request } = playback;
		if (!videoID && !request) return;
		const current = videos.find(video => video.id === videoID);
		if (current) {
			playback.video = current;
			matchDestination();
			return;
		}
		const seconds = playback.fightSeconds;
		const hasFight = Boolean(options.selectedFightID.value);
		const play = hasFight && (request?.play ?? playback.playing);
		playback.video = (hasFight ? recordingAt(options.fightStartMs.value + seconds * 1000) : videos[0]) ?? null;
		if (videoID) requestSelectionPlayback('catalog', { seconds, play });
		else matchDestination();
	});
	watch([() => playback.request, () => playback.loadingOffsets], matchDestination);

	function selectReport(reportCode: string | null, fightID?: number | null): void {
		const changed = options.selectedReportCode.value !== reportCode;
		options.setSelectedReport(reportCode);
		if (fightID && options.reportDetails.value?.fights.some(fight => fight.id === fightID)) {
			selectFight(fightID);
		} else if (changed) {
			navigationID++;
			if (!reportCode) return clearFight();
			playback.unlinkedFightSeconds = null;
			reconcileVideo();
			requestSelectionPlayback('report-selection');
		}
	}

	function clearFight(): void {
		options.setSelectedFight(null);
		playback.unlinkedFightSeconds = null;
		// Clearing either filter broadens the list. Keep a link or an existing
		// frame. Otherwise wait for a recording, even if the catalog is empty.
		const changed = reconcileVideo();
		if (!changed && playback.request?.kind === 'video-time') return;
		if (!changed && playback.hasPosition) return playback.navigate(null);
		requestSelectionPlayback(playback.videoID ? 'video-selection' : 'catalog', {
			play: playback.request?.play ?? playback.playing,
		});
	}

	watch(options.reportDetails, details => {
		// A refresh can remove a live pull. It is not a user navigation and
		// must not cancel an unrelated video link that is still resolving.
		if (details && options.selectedFightID.value && !options.selectedFight.value) clearFight();
	});

	function selectFight(fightID: number | null): void {
		if (fightID === options.selectedFightID.value) return;
		navigationID++;
		if (!fightID) return clearFight();
		options.setSelectedFight(fightID);
		playback.unlinkedFightSeconds = null;
		reconcileVideo();
		requestSelectionPlayback('fight-selection', { changingPull: true });
	}

	function selectVideo(video: YouTubeVideo): void {
		navigationID++;
		const seconds = playback.fightSeconds;
		playback.video = video;
		requestSelectionPlayback('video-selection', { seconds });
	}

	function requestFightSeek(fightID: number, seconds: number, source: ReviewSeekSource): void {
		if (!options.reportDetails.value?.fights.some(fight => fight.id === fightID)) return;
		navigationID++;
		const changingPull = options.selectedFightID.value !== fightID;
		// Clearing the outgoing recording stops its player synchronously.
		const play = playback.playing;
		if (changingPull) {
			options.setSelectedFight(fightID);
			reconcileVideo();
		}
		requestSelectionPlayback(source, { seconds, play, changingPull });
	}

	function cancelPendingPlayback(): void {
		navigationID++;
		playback.navigate(null);
	}

	async function openCustomReport(reportCode: string, fightID?: number | null) {
		const requestID = ++navigationID;
		const loaded = await options.requestReportDataForCode(reportCode);
		if (requestID !== navigationID) return 'superseded';
		if (!loaded) return 'failed';
		options.pinReportForSession(reportCode);
		selectReport(reportCode, fightID);
		return 'selected';
	}

	async function openVideoFromDeepLink(videoId: string, timestampSeconds: number, signal?: AbortSignal) {
		const normalizedVideoId = videoId.trim();
		if (!normalizedVideoId) {
			return { success: false, error: 'Deep link is missing a video ID.' };
		}

		const requestID = ++navigationID;
		const snapshot = await fetchYoutubeVideoInfo();
		if (requestID !== navigationID || signal?.aborted) return;

		if (!snapshot) return { success: false, error: 'Could not load the video list.' };
		const targetVideo = snapshot.videos.byId[normalizedVideoId];
		if (!targetVideo) {
			return { success: false, error: `Video ${normalizedVideoId} was not found.` };
		}

		// Reject invalid links before changing the current report, fight or player.
		if (!isReviewVideoTimeValid(targetVideo, timestampSeconds)) {
			return { success: false, error: 'That timestamp is outside the selected stream.' };
		}

		snapshot.apply();
		if (options.selectedReportCode.value && !videoList.value.some(video => video.id === targetVideo.id)) {
			options.setSelectedReport(null);
		}
		// A link outside this pull keeps the last combat time until a
		// covered jump or recording reconnects the two clocks.
		playback.unlinkedFightSeconds = options.selectedFightID.value ? playback.fightSeconds : null;
		playback.video = targetVideo;
		playback.navigate({
			kind: 'video-time', source: 'deep-link', videoTimeSeconds: timestampSeconds, play: true,
		});
		log.info('Opened video from deep link', { videoId: normalizedVideoId, timestampSeconds });

		return { success: true };
	}

	return {
		cancelPendingPlayback,
		getReportVideoCount,
		openCustomReport,
		openVideoFromDeepLink,
		refreshVideoCatalog,
		requestFightSeek,
		requestSelectionPlayback,
		selectFight,
		selectReport,
		selectVideo,
		youtubeVideoInfo,
		videoCatalogStatus,
		videoList,
	};
}
