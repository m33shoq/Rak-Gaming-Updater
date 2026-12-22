import log from 'electron-log/renderer';
import { onBeforeUnmount, onMounted, ref, type Ref } from 'vue';

import { IPC_EVENTS } from '@/events';
import type { ReviewSyncMarkerCapture } from '@/reviewSyncMarker';
import {
	createReviewSyncAnchor,
	evaluateReviewSyncReanchor,
	getActiveReviewSyncAnchor,
	getReviewMarkerTimestampForLogTimestamp,
	YOUTUBE_DELAY_OFFSET_SECONDS,
	type ReviewSyncMarkerAnchor,
	type ReviewSyncReanchorCandidate,
} from '@/reviewSynchronization';
import { decodeReviewSyncMarkerImage } from '@/renderer/reviewSyncMarkerDecoder';
import type { ReviewPlaybackSession } from '@/renderer/composables/useReviewPlaybackSession';
import type { ReviewYoutubePlayerState, useReviewYoutubePlayer } from '@/renderer/composables/useReviewYoutubePlayer';

const AUTO_READ_INTERVAL_MS = 10_000;
const REANCHOR_THRESHOLD_MS = 250;
const AUTO_FAILURE_LOG_INTERVAL_MS = 5 * 60_000;
const STATE_CHANGE_READ_DELAY_MS = 500;
const SEEK_SETTLE_READ_DELAY_MS = 750;
const MIN_AUTO_READ_GAP_MS = 2_000;
const REANCHOR_CONFIRMATION_TOLERANCE_MS = 250;
const REANCHOR_CONFIRMATION_MAX_AGE_MS = 30_000;
const SEEK_FIRST_READ_DELAY_MS = 150;
const SEEK_OBSERVATION_INTERVAL_MS = 250;
const SEEK_OBSERVATION_MIN_SEPARATION_MS = 175;
const SEEK_OBSERVATION_TOLERANCE_MS = 175;
const SEEK_LANDING_EARLY_TOLERANCE_MS = 250;
const SEEK_LANDING_LATE_TOLERANCE_MS = 350;
const SEEK_VERIFICATION_ORIGIN_TOLERANCE_MS = 1_000;
const SEEK_CORRECTION_TOLERANCE_MS = 250;
const SEEK_CORRECTION_MAX_MS = 60_000;
const SEEK_CORRECTION_MAX_AGE_MS = 30_000;
const SEEK_CORRECTION_MAX_ATTEMPTS = 2;
const SEEK_MAX_OBSERVATION_ATTEMPTS = 16;
const SEEK_MAX_READ_FAILURES = 6;
const SEEK_READ_FAILURE_BACKOFF_MAX_MS = 2_000;

type ReviewSyncCaptureTrigger = 'manual' | 'periodic' | 'player-state';

type SyncMarkerSeekObservation = {
	markerTimestampMs: number;
	videoTimeSeconds: number;
	timelineOriginMs: number;
	observedAt: number;
};

type PendingSyncMarkerSeek = {
	videoId: string;
	targetMarkerTimestampMs: number;
	startedAt: number;
	requestedVideoTimeSeconds: number;
	phase: 'initial' | 'verification';
	correctionAttempts: number;
	pausedFrame?: { seconds: number; markerMs?: number };
	previousObservation?: SyncMarkerSeekObservation;
	playedAtStart: number;
	lastFrame?: { seconds: number; playedMs: number };
	observationAttempts: number;
	readFailures: number;
};

type ReviewVideoSynchronizationOptions = {
	session: ReviewPlaybackSession;
	youtube: ReturnType<typeof useReviewYoutubePlayer>;
	videoContainer: Readonly<Ref<HTMLElement | null>>;
	keepControlsVisible: () => void;
	revealControls: () => void;
};

function formatVideoTime(seconds: number): string {
	const safeSeconds = Math.max(0, seconds);
	const hours = Math.floor(safeSeconds / 3600);
	const minutes = Math.floor((safeSeconds % 3600) / 60);
	const wholeSeconds = Math.floor(safeSeconds % 60);
	const deciseconds = Math.floor((safeSeconds % 1) * 10);
	return hours > 0
		? `${hours}:${minutes.toString().padStart(2, '0')}:${wholeSeconds.toString().padStart(2, '0')}.${deciseconds}`
		: `${minutes}:${wholeSeconds.toString().padStart(2, '0')}.${deciseconds}`;
}

function formatSignedSeconds(seconds: number): string {
	return `${seconds >= 0 ? '+' : ''}${seconds.toFixed(1)}s`;
}

export function useReviewVideoSynchronization(options: ReviewVideoSynchronizationOptions) {
	const { session, youtube } = options;
	const status = ref('');
	const statusTone = ref<'success' | 'error' | 'info'>('info');
	const isCapturing = ref(false);
	let autoReadInterval: number | null = null;
	let scheduledReadTimeout: number | null = null;
	let lastAutoFailureLogTime = 0;
	let lastCaptureStartedAt = 0;
	let pendingReanchor: ReviewSyncReanchorCandidate | null = null;
	let pendingSeek: PendingSyncMarkerSeek | null = null;

	function showStatus(message: string, tone: 'success' | 'error' | 'info'): void {
		statusTone.value = tone;
		status.value = message;
	}

	function getActiveAnchor(): ReviewSyncMarkerAnchor | null {
		return getActiveReviewSyncAnchor(session.anchor, session.videoID);
	}

	function clearScheduledRead(): void {
		if (scheduledReadTimeout === null) return;
		window.clearTimeout(scheduledReadTimeout);
		scheduledReadTimeout = null;
	}

	function cancelPendingSeek(): void {
		pendingSeek = null;
		if (isCapturing.value) status.value = '';
	}

	// Either the picture or the API clock can still show the old paused
	// frame after a jump. Only a measured offset can identify its marker.
	function pausedFrame() {
		const player = youtube.player.value;
		if (!youtube.isSelectedVideoLoaded() || player.getState() !== 'paused') return;
		const seconds = player.getCurrentTime();
		const anchor = getActiveAnchor();
		const markerMs = anchor ? anchor.timestampMs + (seconds - anchor.videoTimeSeconds) * 1000 : undefined;
		return { seconds, markerMs };
	}

	function queueSeek(
		targetMarkerTimestampMs: number,
		requestedVideoTimeSeconds: number,
		videoId: string,
	): void {
		pendingSeek = null;
		if (
			!videoId
			|| !Number.isFinite(targetMarkerTimestampMs)
			|| !Number.isFinite(requestedVideoTimeSeconds)
		) return;

		status.value = '';
		const now = Date.now();
		pendingSeek = {
			videoId,
			targetMarkerTimestampMs: getReviewMarkerTimestampForLogTimestamp(
				targetMarkerTimestampMs,
				session.manualOffsetSeconds,
			),
			startedAt: now,
			requestedVideoTimeSeconds,
			phase: 'initial',
			correctionAttempts: 0,
			pausedFrame: pausedFrame(),
			playedAtStart: youtube.playedMs(),
			observationAttempts: 0,
			readFailures: 0,
		};
	}

	function getPendingSeek(): PendingSyncMarkerSeek | null {
		const pending = pendingSeek;
		if (!pending) return null;
		if (
			pending.videoId !== session.videoID
			|| Date.now() - pending.startedAt > SEEK_CORRECTION_MAX_AGE_MS
		) {
			pendingSeek = null;
			return null;
		}
		return pending;
	}

	// After the session has accepted a frame, a jump outside normal playback
	// belongs to YouTube's own controls. Never undo it with a marker correction.
	function onPosition(seconds: number): void {
		if (!pendingSeek) return;
		const pending = getPendingSeek();
		if (!pending) return;
		const playedMs = youtube.playedMs();
		const previous = pending.lastFrame;
		if (previous) {
			const deltaMs = (seconds - previous.seconds) * 1000;
			if (deltaMs < -SEEK_LANDING_EARLY_TOLERANCE_MS
				|| deltaMs > playedMs - previous.playedMs + SEEK_LANDING_LATE_TOLERANCE_MS) {
				cancelPendingSeek();
				return;
			}
		}
		pending.lastFrame = { seconds, playedMs };
	}

	function scheduleAutomaticRead(delayMilliseconds?: number): void {
		clearScheduledRead();
		const delay = delayMilliseconds ?? (
			getPendingSeek() ? SEEK_FIRST_READ_DELAY_MS : STATE_CHANGE_READ_DELAY_MS
		);
		scheduledReadTimeout = window.setTimeout(() => {
			scheduledReadTimeout = null;
			void capture('player-state');
		}, Math.max(0, delay));
	}

	function shouldApplyAnchor(
		automatic: boolean,
		videoId: string,
		differenceMs: number | null,
		markerTimelineOriginMs: number,
	): boolean {
		const decision = evaluateReviewSyncReanchor({
			automatic,
			videoId,
			differenceMs,
			markerTimelineOriginMs,
			observedAt: Date.now(),
			pendingCandidate: pendingReanchor,
			reanchorThresholdMs: REANCHOR_THRESHOLD_MS,
			confirmationToleranceMs: REANCHOR_CONFIRMATION_TOLERANCE_MS,
			confirmationMaxAgeMs: REANCHOR_CONFIRMATION_MAX_AGE_MS,
		});
		pendingReanchor = decision.pendingCandidate;
		if (decision.confirmPromptly) scheduleAutomaticRead(MIN_AUTO_READ_GAP_MS);
		return decision.apply;
	}

	function isStaleFrame(
		pending: PendingSyncMarkerSeek,
		frame: SyncMarkerSeekObservation,
		playedMs: number,
	): boolean {
		const elapsed = playedMs - pending.playedAtStart;
		const deltaMs = (frame.videoTimeSeconds - pending.requestedVideoTimeSeconds) * 1000;
		if (deltaMs < -SEEK_CORRECTION_MAX_MS || deltaMs > elapsed + SEEK_CORRECTION_MAX_MS) return true;

		const paused = pending.pausedFrame;
		if (paused && frame.videoTimeSeconds === paused.seconds && pending.requestedVideoTimeSeconds !== paused.seconds) return true;
		if (paused?.markerMs != null) {
			// A short scrub can put both pictures inside the correction tolerance.
			const previousDistance = Math.abs(frame.markerTimestampMs - paused.markerMs);
			const targetDistance = Math.abs(frame.markerTimestampMs - pending.targetMarkerTimestampMs);
			if (previousDistance <= SEEK_OBSERVATION_TOLERANCE_MS && previousDistance < targetDistance) return true;
		}

		// A correction already has a confirmed origin. An incompatible pair
		// of API time and pixels cannot establish a second correction.
		const originMs = pending.targetMarkerTimestampMs - pending.requestedVideoTimeSeconds * 1000;
		return pending.phase === 'verification'
			&& Math.abs(frame.timelineOriginMs - originMs) > SEEK_VERIFICATION_ORIGIN_TOLERANCE_MS;
	}

	function isSeekTargetReached(
		pending: PendingSyncMarkerSeek,
		markerTimestampMs: number,
		playedMs: number,
	): boolean {
		const playbackSinceSeekMs = playedMs - pending.playedAtStart;
		const landingErrorMs = markerTimestampMs - pending.targetMarkerTimestampMs;
		return landingErrorMs >= -SEEK_LANDING_EARLY_TOLERANCE_MS
			&& landingErrorMs <= playbackSinceSeekMs + SEEK_LANDING_LATE_TOLERANCE_MS;
	}

	function applyConfirmedOrigin(
		videoId: string,
		videoTimeSeconds: number,
		timelineOriginMs: number,
	): void {
		session.anchor = createReviewSyncAnchor(videoId, videoTimeSeconds, timelineOriginMs);
		pendingReanchor = null;
	}

	function processPendingSeek(
		markerTimestampMs: number,
		videoTimeSeconds: number,
		observedAt: number,
		playedMs: number,
		showFeedback: boolean,
	): boolean {
		const pending = getPendingSeek();
		if (!pending) return false;
		pending.observationAttempts++;
		pending.readFailures = 0;
		if (pending.observationAttempts > SEEK_MAX_OBSERVATION_ATTEMPTS) {
			pendingSeek = null;
			if (showFeedback) showStatus('Seek sync stopped · rendered frame did not stabilize', 'error');
			log.warn('Could not obtain coherent RG sync marker frames after YouTube seek', {
				videoId: pending.videoId,
				phase: pending.phase,
				correctionAttempts: pending.correctionAttempts,
			});
			return true;
		}

		const observation: SyncMarkerSeekObservation = {
			markerTimestampMs,
			videoTimeSeconds,
			timelineOriginMs: markerTimestampMs - videoTimeSeconds * 1000,
			observedAt,
		};
		if (isStaleFrame(pending, observation, playedMs)) {
			pending.previousObservation = undefined;
			log.debug('Ignored stale RG sync marker frame after seek', {
				videoId: pending.videoId,
				phase: pending.phase,
				videoTimeSeconds,
				markerTimestampMs,
			});
			scheduleAutomaticRead(SEEK_OBSERVATION_INTERVAL_MS);
			return true;
		}
		const { previousObservation } = pending;
		if (!previousObservation) {
			pending.previousObservation = observation;
			scheduleAutomaticRead(SEEK_OBSERVATION_INTERVAL_MS);
			return true;
		}

		const observationSeparationMs = observation.observedAt - previousObservation.observedAt;
		if (observationSeparationMs < SEEK_OBSERVATION_MIN_SEPARATION_MS) {
			scheduleAutomaticRead(SEEK_OBSERVATION_MIN_SEPARATION_MS - observationSeparationMs);
			return true;
		}

		const markerProgressMs = observation.markerTimestampMs
			- previousObservation.markerTimestampMs;
		const videoProgressMs = (
			observation.videoTimeSeconds - previousObservation.videoTimeSeconds
		) * 1000;
		const progressionDifferenceMs = markerProgressMs - videoProgressMs;
		if (Math.abs(progressionDifferenceMs) > SEEK_OBSERVATION_TOLERANCE_MS) {
			// A seek may update the iframe API before Chromium paints the new video
			// frame. Start the pair again from the newest observation in that case.
			pending.previousObservation = observation;
			log.debug('Waiting for two coherent RG sync marker frames after seek', {
				videoId: pending.videoId,
				phase: pending.phase,
				progressionDifferenceMs,
			});
			scheduleAutomaticRead(SEEK_OBSERVATION_INTERVAL_MS);
			return true;
		}

		const confirmedTimelineOriginMs = (
			previousObservation.timelineOriginMs + observation.timelineOriginMs
		) / 2;
		const expectedTimelineOriginMs = pending.targetMarkerTimestampMs
			- pending.requestedVideoTimeSeconds * 1000;
		const mappingErrorMs = confirmedTimelineOriginMs - expectedTimelineOriginMs;
		const targetReached = isSeekTargetReached(
			pending,
			observation.markerTimestampMs,
			playedMs,
		);
		if (Math.abs(mappingErrorMs) > SEEK_CORRECTION_MAX_MS) {
			pendingSeek = null;
			if (showFeedback) {
				showStatus(
					`Seek sync stopped · implausible ${formatSignedSeconds(mappingErrorMs / 1000)} mapping change`,
					'error',
				);
			}
			log.warn('Rejected an implausible RG sync marker mapping after YouTube seek', {
				videoId: pending.videoId,
				phase: pending.phase,
				mappingErrorMs,
			});
			return true;
		}
		applyConfirmedOrigin(
			pending.videoId,
			observation.videoTimeSeconds,
			confirmedTimelineOriginMs,
		);

		if (Math.abs(mappingErrorMs) <= SEEK_CORRECTION_TOLERANCE_MS && targetReached) {
			pendingSeek = null;
			if (showFeedback) {
				showStatus(`Seek synchronized · ${formatSignedSeconds(mappingErrorMs / 1000)} residual`, 'success');
			}
			log.info('Verified YouTube seek against coherent RG sync marker frames', {
				videoId: pending.videoId,
				phase: pending.phase,
				mappingErrorMs,
				landingErrorMs: observation.markerTimestampMs - pending.targetMarkerTimestampMs,
				correctionAttempts: pending.correctionAttempts,
			});
			return true;
		}

		if (
			Math.abs(observation.markerTimestampMs - pending.targetMarkerTimestampMs)
				> SEEK_CORRECTION_MAX_MS
			|| pending.correctionAttempts >= SEEK_CORRECTION_MAX_ATTEMPTS
		) {
			pendingSeek = null;
			if (showFeedback) {
				showStatus(`Seek sync stopped · ${formatSignedSeconds(mappingErrorMs / 1000)} residual`, 'error');
			}
			log.warn('Could not safely converge YouTube seek with RG sync marker', {
				videoId: pending.videoId,
				phase: pending.phase,
				mappingErrorMs,
				landingErrorMs: observation.markerTimestampMs - pending.targetMarkerTimestampMs,
				correctionAttempts: pending.correctionAttempts,
			});
			return true;
		}

		const correctedVideoTimeSeconds = youtube.clampSeconds(
			(pending.targetMarkerTimestampMs - confirmedTimelineOriginMs) / 1000,
		);
		const correctionDeltaMs = (
			correctedVideoTimeSeconds - observation.videoTimeSeconds
		) * 1000;
		pending.phase = 'verification';
		pending.pausedFrame = pausedFrame();
		pending.correctionAttempts++;
		pending.requestedVideoTimeSeconds = correctedVideoTimeSeconds;
		pending.previousObservation = undefined;
		pending.playedAtStart = youtube.playedMs();
		pending.lastFrame = undefined;
		pending.observationAttempts = 0;
		pending.readFailures = 0;
		if (showFeedback) {
			showStatus(`Correcting seek · ${formatSignedSeconds(correctionDeltaMs / 1000)}`, 'info');
		}
		log.info('Correcting YouTube seek from confirmed RG sync marker mapping', {
			videoId: pending.videoId,
			mappingErrorMs,
			landingErrorMs: observation.markerTimestampMs - pending.targetMarkerTimestampMs,
			toVideoTimeSeconds: correctedVideoTimeSeconds,
			attempt: pending.correctionAttempts,
		});
		youtube.dispatchSeek(correctedVideoTimeSeconds);
		return true;
	}

	async function capture(trigger: ReviewSyncCaptureTrigger = 'manual'): Promise<void> {
		if (session.syncUnavailable) return;
		const automatic = trigger !== 'manual';
		if (isCapturing.value) {
			if (trigger === 'player-state') scheduleAutomaticRead(250);
			return;
		}
		const millisecondsSinceLastCapture = Date.now() - lastCaptureStartedAt;
		if (
			automatic
			&& ((trigger === 'periodic' && !youtube.isPlaying.value)
				|| document.visibilityState !== 'visible')
		) return;
		if (automatic && !getPendingSeek() && millisecondsSinceLastCapture < MIN_AUTO_READ_GAP_MS) {
			if (trigger === 'player-state') {
				scheduleAutomaticRead(MIN_AUTO_READ_GAP_MS - millisecondsSinceLastCapture);
			}
			return;
		}
		const selectedVideo = session.video;
		const container = options.videoContainer.value;
		if (!selectedVideo || !youtube.player.value || !youtube.isLoaded.value || !container) {
			if (!automatic) {
				showStatus('Load a YouTube video before reading its sync marker', 'error');
			}
			return;
		}
		if (!youtube.isSelectedVideoLoaded()) {
			if (getPendingSeek()) {
				scheduleAutomaticRead(SEEK_OBSERVATION_INTERVAL_MS);
			} else if (!automatic) {
				showStatus('Waiting for the selected YouTube video to load', 'info');
			}
			return;
		}
		const player = youtube.player.value;
		const state = player.getState();
		if (state === 'unstarted' || state === 'buffering' || player.isCued()) {
			// A cued video can stay on the thumbnail indefinitely. Playback schedules a fresh read.
			if (state !== 'cued' && getPendingSeek()) {
				scheduleAutomaticRead(SEEK_OBSERVATION_INTERVAL_MS);
			} else if (!automatic) {
				showStatus('Waiting for the YouTube frame to finish loading', 'info');
			}
			return;
		}

		// A paused frame can move without a YouTube event. Feed the same
		// observation path used by the playback clock before trying to correct it.
		const videoTimeBeforeCapture = player.getCurrentTime();
		youtube.observe(videoTimeBeforeCapture);
		clearScheduledRead();
		isCapturing.value = true;
		lastCaptureStartedAt = Date.now();
		// Use the same identity check after each async step. A superseded read
		// cannot update the anchor or spend a newer jump's retry budget.
		const stateRevision = youtube.stateRevision.value;
		const seekRevision = youtube.seekRevision.value;
		const activeSeek = getPendingSeek();
		const isCurrent = () => youtube.player.value === player
			&& youtube.stateRevision.value === stateRevision
			&& youtube.seekRevision.value === seekRevision
			&& session.videoID === selectedVideo.id && youtube.isSelectedVideoLoaded()
			&& !session.syncUnavailable && getPendingSeek() === activeSeek;
		const readingStatus = 'Reading RG sync marker...';
		if (!automatic) {
			showStatus(readingStatus, 'info');
			options.keepControlsVisible();
		}

		try {
			const bounds = container.getBoundingClientRect();
			const videoTimeBeforeCapturedAt = Date.now();
			const markerCapture = await ipc.invoke(IPC_EVENTS.REVIEW_SYNC_CAPTURE_VIDEO_FRAME, {
				x: bounds.left,
				y: bounds.top,
				width: bounds.width,
				height: bounds.height,
			}) as ReviewSyncMarkerCapture;
			if (!isCurrent()) return;
			const videoTimeAfterCapture = player.getCurrentTime();
			const videoTimeAfterCapturedAt = Date.now();
			const playedMs = youtube.playedMs();
			if (!markerCapture?.dataUrl || typeof markerCapture.dataUrl !== 'string') {
				throw new Error('Electron did not return a captured YouTube frame');
			}
			if (
				!Number.isFinite(markerCapture.captureStartedAtMs)
				|| !Number.isFinite(markerCapture.captureFinishedAtMs)
				|| markerCapture.captureFinishedAtMs < markerCapture.captureStartedAtMs
			) {
				throw new Error('Electron returned invalid sync marker capture timing');
			}
			const frameCapturedAt = (
				markerCapture.captureStartedAtMs + markerCapture.captureFinishedAtMs
			) / 2;
			const sampleDurationMs = Math.max(1, videoTimeAfterCapturedAt - videoTimeBeforeCapturedAt);
			const allowedVideoMovementSeconds = sampleDurationMs / 1000
				* player.getPlaybackRate()
				+ 0.5;
			if (
				!Number.isFinite(videoTimeBeforeCapture)
				|| !Number.isFinite(videoTimeAfterCapture)
				|| Math.abs(videoTimeAfterCapture - videoTimeBeforeCapture)
					> allowedVideoMovementSeconds
			) {
				throw new Error('Video moved too far while the marker was being captured');
			}

			const captureProgress = Math.max(0, Math.min(
				1,
				(frameCapturedAt - videoTimeBeforeCapturedAt) / sampleDurationMs,
			));
			const videoTimeSeconds = videoTimeBeforeCapture
				+ (videoTimeAfterCapture - videoTimeBeforeCapture) * captureProgress;
			const anchorAtCaptureStart = getActiveAnchor();
			const approximateTimestampMs = anchorAtCaptureStart
				? anchorAtCaptureStart.timestampMs
					+ (videoTimeSeconds - anchorAtCaptureStart.videoTimeSeconds) * 1000
				: selectedVideo.startTime + videoTimeSeconds * 1000;
			const marker = await decodeReviewSyncMarkerImage(
				markerCapture.dataUrl,
				markerCapture.markerBounds,
				approximateTimestampMs,
			);
			if (!isCurrent()) return;
			const previousAnchor = getActiveAnchor();
			const anchorDifferenceMs = previousAnchor
				? marker.timestampMs - (
					previousAnchor.timestampMs
						+ (videoTimeSeconds - previousAnchor.videoTimeSeconds) * 1000
				)
				: null;
			const handledBySeekSynchronization = processPendingSeek(
				marker.timestampMs,
				videoTimeSeconds,
				frameCapturedAt,
				playedMs,
				!automatic,
			);
			const shouldApply = !handledBySeekSynchronization && shouldApplyAnchor(
				automatic,
				selectedVideo.id,
				anchorDifferenceMs,
				marker.timestampMs - videoTimeSeconds * 1000,
			);
			if (shouldApply) {
				applyConfirmedOrigin(
					selectedVideo.id,
					videoTimeSeconds,
					marker.timestampMs - videoTimeSeconds * 1000,
				);
			}

			const markerOffsetSeconds = videoTimeSeconds
				- (marker.timestampMs - selectedVideo.startTime) / 1000;
			const correctionSeconds = markerOffsetSeconds - YOUTUBE_DELAY_OFFSET_SECONDS;
			const markerTime = new Date(marker.timestampMs).toISOString().slice(11, 23);
			if (!handledBySeekSynchronization && shouldApply && !automatic) {
				showStatus(
					`Prototype active · ${markerTime}Z at ${formatVideoTime(videoTimeSeconds)} · offset ${formatSignedSeconds(markerOffsetSeconds)} · correction ${formatSignedSeconds(correctionSeconds)} · ${Math.round(marker.confidence * 100)}% contrast`,
					'success',
				);
			} else if (!handledBySeekSynchronization && !automatic) {
				showStatus(
					`Sync stable · measured change ${formatSignedSeconds((anchorDifferenceMs || 0) / 1000)} · ${Math.round(marker.confidence * 100)}% contrast`,
					'success',
				);
			}
			if (!handledBySeekSynchronization && (shouldApply || !automatic)) {
				log[shouldApply ? 'info' : 'debug'](
					shouldApply
						? 'Applied prototype review sync marker'
						: 'Kept existing prototype review sync marker',
					{
						videoId: selectedVideo.id,
						videoTimeSeconds,
						markerTimestampMs: marker.timestampMs,
						markerOffsetSeconds,
						correctionSeconds,
						anchorDifferenceMs,
						automatic,
						confidence: marker.confidence,
					},
				);
			}
			lastAutoFailureLogTime = 0;
		} catch (error) {
			if (!isCurrent()) return;
			if (automatic) {
				const now = Date.now();
				if (now - lastAutoFailureLogTime >= AUTO_FAILURE_LOG_INTERVAL_MS) {
					lastAutoFailureLogTime = now;
					log.debug('Automatic review sync marker capture skipped after a failed read', error);
				}
			} else {
				showStatus(
					error instanceof Error
						? `Sync marker not read: ${error.message}`
						: 'Sync marker could not be read',
					'error',
				);
				log.warn('Prototype review sync marker capture failed', error);
			}
			if (activeSeek) {
				activeSeek.readFailures++;
				if (activeSeek.readFailures >= SEEK_MAX_READ_FAILURES) {
					pendingSeek = null;
					if (!automatic) {
						showStatus(
							activeSeek.phase === 'verification'
								? 'Seek correction could not be verified'
								: 'Seek completed, but its sync marker could not be verified',
							'error',
						);
					}
					log.debug('Stopped seek synchronization after repeated marker read failures', {
						videoId: activeSeek.videoId,
						readFailures: activeSeek.readFailures,
					});
				} else {
					const retryDelayMs = Math.min(
						SEEK_OBSERVATION_INTERVAL_MS
							* 2 ** (activeSeek.readFailures - 1),
						SEEK_READ_FAILURE_BACKOFF_MAX_MS,
					);
					scheduleAutomaticRead(retryDelayMs);
				}
			}
		} finally {
			isCapturing.value = false;
			if (!automatic) {
				if (status.value === readingStatus) status.value = '';
				options.revealControls();
			}
		}
	}

	function onPlayerStateChange(playerState: ReviewYoutubePlayerState): void {
		switch (playerState) {
			case 'unstarted':
			case 'buffering':
				if (getPendingSeek()) scheduleAutomaticRead(SEEK_OBSERVATION_INTERVAL_MS);
				else clearScheduledRead();
				break;
			case 'cued':
				clearScheduledRead();
				break;
			case 'playing':
			case 'paused':
			case 'ended':
				scheduleAutomaticRead();
		}
	}

	function onPlayerSeekDispatched(): void {
		// The iframe does not consistently emit a state transition for paused or
		// short seeks. Start the guarded observation loop promptly for synchronized
		// seeks; ordinary relative seeks only need the slower anchor-maintenance read.
		scheduleAutomaticRead(getPendingSeek() ? SEEK_FIRST_READ_DELAY_MS : SEEK_SETTLE_READ_DELAY_MS);
	}

	function onSelectedVideoChange(): void {
		clearScheduledRead();
		status.value = '';
		pendingReanchor = null;
		cancelPendingSeek();
	}

	function onPlayerBeforeChange(): void {
		clearScheduledRead();
		// An iframe retry keeps the jump, but never pair samples across players.
		if (pendingSeek) {
			pendingSeek.pausedFrame = undefined;
			pendingSeek.previousObservation = undefined;
			pendingSeek.lastFrame = undefined;
		}
		pendingReanchor = null;
	}

	function failActiveSeek(message: string): void {
		clearScheduledRead();
		if (pendingSeek) reportSeekFailure(message);
		pendingSeek = null;
	}

	function reportSeekFailure(message: string): void {
		// Direct action failures stay visible even with automatic sync feedback off.
		showStatus(message, 'error');
		log.warn('Review seek failed', message);
	}

	function dismissStatus(): void {
		status.value = '';
	}

	function onVisibilityChange(): void {
		if (document.visibilityState !== 'visible') return;
		if (getPendingSeek()) scheduleAutomaticRead(0);
	}

	onMounted(() => {
		document.addEventListener('visibilitychange', onVisibilityChange);
		autoReadInterval = window.setInterval(() => {
			void capture('periodic');
		}, AUTO_READ_INTERVAL_MS);
	});

	onBeforeUnmount(() => {
		document.removeEventListener('visibilitychange', onVisibilityChange);
		clearScheduledRead();
		cancelPendingSeek();
		if (autoReadInterval !== null) {
			window.clearInterval(autoReadInterval);
			autoReadInterval = null;
		}
	});

	return {
		cancelPendingSeek,
		capture,
		dismissStatus,
		failActiveSeek,
		isCapturing,
		onPlayerBeforeChange,
		onPosition,
		onPlayerSeekDispatched,
		onPlayerStateChange,
		onSelectedVideoChange,
		queueSeek,
		reportSeekFailure,
		status,
		statusTone,
	};
}
