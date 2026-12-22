import log from 'electron-log/renderer';
import { toRef, watch, type Ref } from 'vue';

import { useReviewVideoSynchronization } from '@/renderer/composables/useReviewVideoSynchronization';
import { useReviewYoutubePlayer } from '@/renderer/composables/useReviewYoutubePlayer';
import { isReviewVideoTimeValid, type ReviewPlaybackRequest, type ReviewSeekSource } from '@/renderer/reviewPlayback';
import type { useReviewsStore } from '@/renderer/store/ReviewsStore';

type ReviewPlaybackCoordinatorOptions = {
	reviewsStore: ReturnType<typeof useReviewsStore>;
	iframe: Readonly<Ref<HTMLIFrameElement | null>>;
	videoContainer: Readonly<Ref<HTMLElement | null>>;
	clearQueuedSeek: () => void;
	resetPlayerOverlay: () => void;
	keepControlsVisible: () => void;
	revealControls: () => void;
};

export function useReviewPlaybackCoordinator(options: ReviewPlaybackCoordinatorOptions) {
	const { reviewsStore } = options;
	const session = reviewsStore.playback;
	const { timeInVideo } = session;
	void session.loadManualOffsets();
	const youtube = useReviewYoutubePlayer({
		iframe: options.iframe,
		session,
		onReady: requestSelectedVideoPlayback,
		onStateChange: state => synchronization.onPlayerStateChange(state),
		onPosition: seconds => synchronization.onPosition(seconds),
		onSeekTimeout: () => synchronization.cancelPendingSeek(),
		onBeforePlayerChange() {
			options.clearQueuedSeek();
			synchronization.onPlayerBeforeChange();
		},
		onPlaybackError(message) {
			options.clearQueuedSeek();
			synchronization.failActiveSeek(message);
		},
		keepControlsVisible: options.keepControlsVisible,
		revealControls: options.revealControls,
	});

	const synchronization = useReviewVideoSynchronization({
		session,
		youtube,
		videoContainer: options.videoContainer,
		keepControlsVisible: options.keepControlsVisible,
		revealControls: options.revealControls,
	});

	watch(youtube.seekRevision, () => synchronization.onPlayerSeekDispatched());

	function setManualSyncOffset(seconds: number): void {
		const previous = session.manualOffsetSeconds;
		const delta = session.setManualOffsetSeconds(seconds) - previous;
		if (session.syncUnavailable || !session.hasPosition || session.request || Math.abs(delta) < 0.0005) return;

		options.clearQueuedSeek();
		synchronization.cancelPendingSeek();
		const target = youtube.clampSeconds(session.videoSeconds + delta);
		if (!youtube.isLoaded.value) session.videoSeconds = target;
		else youtube.dispatchSeek(target);
	}

	function getStreamTimestamp(video: YouTubeVideo): number | undefined {
		const pending = session.request;
		const selected = session.videoID === video.id;
		if (pending?.kind === 'video-time') return selected ? pending.videoTimeSeconds : undefined;
		if (pending?.kind === 'report-start') return timeInVideo(video, pending.reportStartMs);
		if (pending?.kind === 'fight-time') {
			return timeInVideo(video, reviewsStore.getFightStartTime + session.fightSeconds * 1000);
		}
		if (!session.hasPosition) return;
		if (selected) return session.videoSeconds;
		if (!session.syncUnavailable) {
			return timeInVideo(video, session.logTimestampForVideoTime(session.videoSeconds));
		}
	}

	function playRequest(request: ReviewPlaybackRequest): void {
		const video = session.video;
		if (request.kind !== 'fight-time') {
			const seconds = request.kind === 'video-time'
				? request.videoTimeSeconds
				: timeInVideo(video, request.reportStartMs) ?? 0;
			if (!isReviewVideoTimeValid(video, seconds)) {
				// A live recording may have acquired an end time since link validation.
				if (!session.hasPosition) youtube.dispatchSeek(0, { play: false });
				return synchronization.reportSeekFailure('That timestamp is outside the selected stream');
			}
			if (!session.syncUnavailable) session.unlinkedFightSeconds = null;
			youtube.dispatchSeek(seconds, { play: request.play });
			return;
		}

		if (reviewsStore.getSelectedFight?.id !== request.fightID) {
			return synchronization.reportSeekFailure('The requested pull is no longer available');
		}
		const fightSeconds = session.fightSeconds;
		const timestamp = reviewsStore.getFightStartTime + fightSeconds * 1000;
		const explicitVideo = request.source === 'video-selection';
		const seconds = timeInVideo(video, timestamp);
		if (seconds === undefined) {
			// A missed jump inside the current pull leaves its clock alone. A
			// new pull or recording must not inherit the old playback clock.
			const changed = !session.hasPosition;
			if (request.changingPull || changed || explicitVideo || session.syncUnavailable) {
				session.unlinkedFightSeconds = fightSeconds;
			}
			if (changed || explicitVideo || (request.changingPull && !reviewsStore.selectedReportIsCustom)) {
				youtube.dispatchSeek(0, { play: request.play });
			}
			if (explicitVideo && reviewsStore.selectedReportIsCustom) return;
			return synchronization.reportSeekFailure('No stream contains that point in the pull');
		}

		session.unlinkedFightSeconds = null;
		synchronization.queueSeek(timestamp, seconds, video.id);
		log.info('Dispatching coordinated review seek', {
			source: request.source,
			fightID: request.fightID,
			fightTimestampSeconds: fightSeconds,
			videoID: video.id,
			videoTimeSeconds: seconds,
		});
		youtube.dispatchSeek(seconds, { play: request.play });
	}

	function seekToFightTimestamp(
		fightTimestamp: number,
		source: ReviewSeekSource = 'timeline',
	): void {
		const fightID = reviewsStore.selectedFightID;
		if (fightID) seekToPullTimestamp(fightID, fightTimestamp, source);
	}

	function seekToPullTimestamp(
		fightID: number,
		timestampSeconds: number,
		source: ReviewSeekSource = 'comparison',
	): void {
		reviewsStore.requestFightSeek(fightID, timestampSeconds, source);
	}

	function stepFight(seconds: number): void {
		seekToFightTimestamp(session.fightSeconds + seconds);
	}

	// A stream picked by a seek needs the same marker cleanup as a manual
	// switch. Do it before queuing verification for the new recording.
	watch(() => session.videoID, videoID => {
		synchronization.onSelectedVideoChange();
		if (!videoID) {
			options.resetPlayerOverlay();
			if (youtube.isLoaded.value) youtube.player.value.stop();
		}
	}, { flush: 'sync' });

	function dispatchPendingPlayback(): void {
		const { request } = session;
		if (!request) return;
		options.clearQueuedSeek();
		synchronization.cancelPendingSeek();
		if (!session.video || !youtube.isLoaded.value || session.loadingOffsets) return;
		try {
			playRequest(request);
		} catch (error) {
			session.setPlaying(false);
			synchronization.cancelPendingSeek();
			synchronization.reportSeekFailure(error instanceof Error ? error.message : 'Review seek failed');
		} finally {
			session.request = null;
		}
	}

	watch([() => session.request, () => session.videoID, () => session.loadingOffsets], dispatchPendingPlayback);
	watch(() => reviewsStore.selectedFightID, fightID => {
		if (fightID) return;
		session.unlinkedFightSeconds = null;
		options.clearQueuedSeek();
		synchronization.cancelPendingSeek();
	});

	function requestSelectedVideoPlayback(): void {
		if (!session.request && !session.hasPosition) {
			if (!session.video) session.video = reviewsStore.videoList[0] ?? null;
			reviewsStore.requestSelectionPlayback(session.videoID ? 'video-selection' : 'report-selection');
		}
		if (session.request) dispatchPendingPlayback();
		else synchronization.dismissStatus();
		// A rejected detached jump can leave a saved position and a blank
		// iframe. Restore it only if no load was issued to this player.
		if (!session.request && session.hasPosition && !youtube.player.value.videoId) {
			youtube.dispatchSeek(session.videoSeconds, { play: session.playing });
		}
	}

	return {
		youtube,
		cancelActiveSeek() {
			reviewsStore.cancelPendingPlayback();
			synchronization.cancelPendingSeek();
		},
		captureReviewSyncMarker: synchronization.capture,
		currentFightCursor: toRef(session, 'fightCursor'),
		dismissReviewSyncStatus: synchronization.dismissStatus,
		getStreamTimestamp,
		isSyncPrototypeCapturing: synchronization.isCapturing,
		manualSyncOffsetSeconds: toRef(session, 'manualOffsetSeconds'),
		playbackRequested: toRef(session, 'playing'),
		requestSelectedVideoPlayback,
		seekToFightTimestamp,
		seekToPullTimestamp,
		setManualSyncOffset,
		stepFight,
		syncUnavailable: toRef(session, 'syncUnavailable'),
		syncPrototypeStatus: synchronization.status,
		syncPrototypeStatusTone: synchronization.statusTone,
	};
}
