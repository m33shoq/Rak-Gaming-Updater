import log from 'electron-log/renderer';
import { computed, reactive, ref, shallowRef, watch, type Ref } from 'vue';

import { isReviewVideoTimeValid, type ReviewPlaybackRequest } from '@/renderer/reviewPlayback';
import {
	getActiveReviewSyncAnchor,
	getReviewLogTimestampForVideoTime,
	getReviewVideoTimeForLogTimestamp,
	YOUTUBE_DELAY_OFFSET_SECONDS,
	type ReviewSyncMarkerAnchor,
} from '@/reviewSynchronization';

const MANUAL_OFFSET_STORE_KEY = 'reviewVideoManualSyncOffsets';
const MAX_MANUAL_OFFSET_SECONDS = 300;

function normalizeManualOffset(value: number): number {
	if (!Number.isFinite(value)) return 0;
	const clamped = Math.max(-MAX_MANUAL_OFFSET_SECONDS, Math.min(value, MAX_MANUAL_OFFSET_SECONDS));
	const rounded = Math.round(clamped * 1000) / 1000;
	return Object.is(rounded, -0) ? 0 : rounded;
}

function parseStoredManualOffsets(value: unknown, edits: Record<string, number>): Record<string, number> {
	const stored = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
	return Object.fromEntries(Object.entries({ ...stored, ...edits })
		.filter(([videoID, offset]) => videoID.length > 0 && Number.isFinite(offset))
		.map(([videoID, offset]) => [videoID, normalizeManualOffset(Number(offset))])
		.filter(([, offset]) => offset !== 0));
}

// This state outlives the Reviews tab. The YouTube adapter owns the checks
// and timers for its own iframe, including any unconfirmed frame.
export function useReviewPlaybackSession(fightStartMs: Readonly<Ref<number>>, fightDurationMs: Readonly<Ref<number>>) {
	const video = shallowRef<YouTubeVideo | null>(null);
	const videoID = computed(() => video.value?.id ?? null);
	const request = shallowRef<ReviewPlaybackRequest | null>(null);
	const playing = ref(false);
	const videoSeconds = ref(0);
	const positionVideoID = ref<string | null>(null);
	const hasPosition = computed(() => !!videoID.value && videoID.value === positionVideoID.value);
	const anchor = shallowRef<ReviewSyncMarkerAnchor | null>(null);
	const manualOffsets = shallowRef<Record<string, number>>({});
	const manualOffsetSeconds = computed(() => manualOffsets.value[videoID.value] ?? 0);
	const loadingOffsets = ref(false);
	let offsetsLoaded = false;

	function saveManualOffsets(): void {
		store.set(MANUAL_OFFSET_STORE_KEY, manualOffsets.value).catch((error: unknown) => {
			log.error('Failed to persist manual review stream offset', error);
		});
	}

	// One read per session, even if Reviews remounts before IPC replies. Until
	// then the map holds only local edits, including resets to zero.
	async function loadManualOffsets(): Promise<void> {
		if (offsetsLoaded || loadingOffsets.value) return;
		loadingOffsets.value = true;
		try {
			const stored = await store.get(MANUAL_OFFSET_STORE_KEY);
			const edits = manualOffsets.value;
			manualOffsets.value = parseStoredManualOffsets(stored, edits);
			offsetsLoaded = true;
			if (Object.keys(edits).length) saveManualOffsets();
		} catch (error) {
			log.error('Failed to load manual review stream offsets', error);
		} finally {
			loadingOffsets.value = false;
		}
	}

	function setManualOffsetSeconds(value: number): number {
		const id = videoID.value;
		if (!id) return 0;
		const offset = normalizeManualOffset(value);
		const updated = { ...manualOffsets.value, [id]: offset };
		if (offsetsLoaded && offset === 0) delete updated[id];
		manualOffsets.value = updated;
		if (offsetsLoaded) saveManualOffsets();
		else void loadManualOffsets();
		return offset;
	}

	function timeInVideo(recording: YouTubeVideo, timestampMs: number): number | undefined {
		const seconds = getReviewVideoTimeForLogTimestamp(
			getActiveReviewSyncAnchor(anchor.value, recording.id), recording.startTime, timestampMs,
			YOUTUBE_DELAY_OFFSET_SECONDS, manualOffsets.value[recording.id] ?? 0,
		);
		return isReviewVideoTimeValid(recording, seconds) ? seconds : undefined;
	}

	function logTimestampForVideoTime(seconds: number): number {
		return getReviewLogTimestampForVideoTime(
			getActiveReviewSyncAnchor(anchor.value, videoID.value), video.value.startTime, seconds,
			YOUTUBE_DELAY_OFFSET_SECONDS, manualOffsetSeconds.value,
		);
	}

	// Only an uncovered moment needs a separate pull time. Otherwise derive
	// the cursor from the requested jump or the session's single video clock.
	const unlinkedFightSeconds = ref<number | null>(null);
	// A link already identifies a frame. Map it before the iframe is ready so
	// a step or a stream switch uses the same combat time as the loaded video.
	const linkedFightSeconds = computed(() => {
		const pending = request.value;
		if (pending?.kind !== 'video-time' || !video.value || !fightDurationMs.value) return null;
		const relativeMs = logTimestampForVideoTime(pending.videoTimeSeconds) - fightStartMs.value;
		return relativeMs >= 0 && relativeMs <= fightDurationMs.value ? relativeMs / 1000 : null;
	});
	const syncUnavailable = computed(() => unlinkedFightSeconds.value != null && linkedFightSeconds.value == null);
	const fightSeconds = computed(() => {
		const duration = fightDurationMs.value / 1000;
		if (!duration) return 0;
		let seconds = unlinkedFightSeconds.value ?? 0;
		if (request.value?.kind === 'fight-time') {
			seconds = request.value.fightTimestampSeconds;
		} else if (linkedFightSeconds.value != null) {
			seconds = linkedFightSeconds.value;
		} else if (!syncUnavailable.value && hasPosition.value) {
			seconds = (logTimestampForVideoTime(videoSeconds.value) - fightStartMs.value) / 1000;
		}
		return Math.max(0, Math.min(duration, seconds));
	});
	const fightCursor = computed(() => fightDurationMs.value ? fightSeconds.value / (fightDurationMs.value / 1000) : 0);

	function navigate(next: ReviewPlaybackRequest | null): void {
		// A second scrub can replace the time before the first load. It still
		// belongs to the incoming pull, even on a shared partial recording.
		const pending = request.value;
		if (next?.kind === 'fight-time' && pending?.kind === 'fight-time'
			&& next.fightID === pending.fightID && pending.changingPull) {
			next.changingPull = true;
		}
		request.value = next;
	}

	function setPosition(seconds: number, play: boolean): void {
		positionVideoID.value = videoID.value;
		videoSeconds.value = seconds;
		playing.value = play;
	}

	function setPlaying(play: boolean): void {
		playing.value = play;
		if (request.value) request.value = { ...request.value, play };
	}

	watch(videoID, id => {
		anchor.value = null;
		if (id) return;
		positionVideoID.value = null;
		videoSeconds.value = 0;
		playing.value = false;
	}, { flush: 'sync' });

	return reactive({
		video, videoID, videoSeconds, hasPosition, playing, fightSeconds, fightCursor, unlinkedFightSeconds,
		syncUnavailable, anchor, manualOffsetSeconds, loadingOffsets, loadManualOffsets, setManualOffsetSeconds,
		timeInVideo, logTimestampForVideoTime,
		request, navigate, setPosition, setPlaying,
	});
}

export type ReviewPlaybackSession = ReturnType<typeof useReviewPlaybackSession>;
