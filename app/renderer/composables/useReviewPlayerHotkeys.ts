import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';

import { IPC_EVENTS } from '@/events';
import { useIpcOn } from '@/renderer/composables/useIpcOn';
import { isExcludedPlayerHotkeyTarget, isReviewPlayerHotkey } from '@/renderer/reviewPlayerHotkeys';
import type { ReviewPlaybackSession } from '@/renderer/composables/useReviewPlaybackSession';
import type { useReviewYoutubePlayer } from '@/renderer/composables/useReviewYoutubePlayer';
import type { ReviewPlayerHotkeyInput } from '@/timelineWindow';

const DEFAULT_SEEK_SECONDS = 5;
const SHIFT_SEEK_SECONDS = 3;
const ALT_SEEK_SECONDS = 1;
const CTRL_SEEK_SECONDS = 60;
const TEN_SECOND_SEEK_SECONDS = 10;
const FRAME_SEEK_SECONDS = 1 / 30;
const SEEK_DEBOUNCE_MS = 80;
const SEEK_TARGET_EPSILON_SECONDS = 0.001;
const SEEK_INDICATOR_MIN_VISIBLE_MS = 500;
const SEEK_HOLD_INITIAL_INTERVAL_MS = 350;
const SEEK_HOLD_FASTEST_INTERVAL_MS = 60;
const SEEK_HOLD_ACCELERATION_MS = 3500;

type PlayerMouseDownPayload = {
	clickCount: number;
};

type ReviewPlayerHotkeyOptions = {
	session: ReviewPlaybackSession;
	youtube: ReturnType<typeof useReviewYoutubePlayer>;
	revealControls: () => void;
	closeHotkeyGuide: () => boolean;
	requestFullscreenToggle: () => void;
	cancelActiveSeek: () => void;
};

function formatSeekDelta(seconds: number): string {
	const hours = Math.floor(seconds / 3600);
	const minutes = Math.floor((seconds % 3600) / 60);
	const remainingSeconds = Math.floor(seconds % 60);
	if (hours > 0) {
		return `${hours}:${minutes.toString().padStart(2, '0')}:${remainingSeconds.toString().padStart(2, '0')}`;
	}
	return `${minutes}:${remainingSeconds.toString().padStart(2, '0')}`;
}

export function useReviewPlayerHotkeys(options: ReviewPlayerHotkeyOptions) {
	const { session, youtube } = options;
	const queuedSeekDeltaSeconds = ref<number | null>(null);
	let seekDispatchTimeout: number | null = null;
	let queuedDelta = 0;
	let seekIndicatorHideTimeout: number | null = null;
	let seekIndicatorUpdatedAt = 0;
	let seekHoldState: {
		signature: string;
		startedAt: number;
		lastAcceptedAt: number;
	} | null = null;

	const queuedSeekDeltaLabel = computed(() => {
		const delta = queuedSeekDeltaSeconds.value;
		if (delta === null) return '';
		const absoluteDelta = Math.abs(delta);
		const precision = absoluteDelta > 0 && absoluteDelta < 0.1
			? 2
			: Number.isInteger(absoluteDelta) ? 0 : 1;
		const sign = delta > SEEK_TARGET_EPSILON_SECONDS
			? '+'
			: delta < -SEEK_TARGET_EPSILON_SECONDS ? '-' : '';
		if (absoluteDelta >= 60) return `${sign}${formatSeekDelta(Math.round(absoluteDelta))}`;
		return `${sign}${absoluteDelta.toFixed(precision)}s`;
	});

	const queuedSeekDirectionClass = computed(() => {
		const delta = queuedSeekDeltaSeconds.value;
		if (delta !== null && delta < -SEEK_TARGET_EPSILON_SECONDS) {
			return 'youtube-player-seek-queue--backward';
		}
		if (delta !== null && delta > SEEK_TARGET_EPSILON_SECONDS) {
			return 'youtube-player-seek-queue--forward';
		}
		return 'youtube-player-seek-queue--neutral';
	});

	function hideQueuedSeekIndicator(): void {
		if (seekIndicatorHideTimeout !== null) window.clearTimeout(seekIndicatorHideTimeout);
		seekIndicatorHideTimeout = null;
		queuedSeekDeltaSeconds.value = null;
	}

	function clearQueuedSeek(): void {
		if (seekDispatchTimeout !== null) window.clearTimeout(seekDispatchTimeout);
		seekDispatchTimeout = null;
		queuedDelta = 0;
		seekHoldState = null;
		hideQueuedSeekIndicator();
	}

	// Keep accumulating the label while a skip is in flight, then leave it
	// visible for at least half a second from the last press.
	function scheduleIndicatorHide(): void {
		if (queuedSeekDeltaSeconds.value === null || seekDispatchTimeout !== null) return;
		if (youtube.skipPending.value) return;
		if (seekIndicatorHideTimeout !== null) return;
		const remaining = SEEK_INDICATOR_MIN_VISIBLE_MS - (performance.now() - seekIndicatorUpdatedAt);
		if (remaining <= 0) hideQueuedSeekIndicator();
		else seekIndicatorHideTimeout = window.setTimeout(hideQueuedSeekIndicator, remaining);
	}
	watch(youtube.skipPending, scheduleIndicatorHide);

	function canControlPlayer(): boolean {
		return youtube.isLoaded.value && !!session.videoID;
	}

	function toggleMute(): void {
		const activePlayer = youtube.player.value;
		if (!activePlayer) return;

		if (activePlayer.isMuted()) {
			activePlayer.unMute();
			return;
		}

		activePlayer.mute();
	}

	function getArrowSeekDelta(
		input: Pick<ReviewPlayerHotkeyInput, 'ctrlKey' | 'metaKey' | 'shiftKey' | 'altKey'>,
	): number {
		if (input.ctrlKey || input.metaKey) return CTRL_SEEK_SECONDS;
		if (input.shiftKey) return SHIFT_SEEK_SECONDS;
		if (input.altKey) return ALT_SEEK_SECONDS;
		return DEFAULT_SEEK_SECONDS;
	}

	// Batch only key input. The YouTube adapter confirms or retries a skip.
	function seekByDelta(delta: number): boolean {
		const before = session.videoSeconds + queuedDelta;
		const applied = youtube.clampSeconds(before + delta) - before;
		if (Math.abs(applied) < SEEK_TARGET_EPSILON_SECONDS) return true;
		options.cancelActiveSeek();
		queuedDelta += applied;
		if (seekIndicatorHideTimeout !== null) window.clearTimeout(seekIndicatorHideTimeout);
		seekIndicatorHideTimeout = null;
		seekIndicatorUpdatedAt = performance.now();
		const total = (queuedSeekDeltaSeconds.value ?? 0) + applied;
		queuedSeekDeltaSeconds.value = Math.abs(total) < SEEK_TARGET_EPSILON_SECONDS ? null : total;
		if (seekDispatchTimeout === null) {
			youtube.postponeSkipRetry();
			seekDispatchTimeout = window.setTimeout(() => {
				seekDispatchTimeout = null;
				if (!youtube.isSelectedVideoLoaded()) return clearQueuedSeek();
				const seconds = youtube.clampSeconds(session.videoSeconds + queuedDelta);
				queuedDelta = 0;
				if (Math.abs(seconds - session.videoSeconds) >= SEEK_TARGET_EPSILON_SECONDS) {
					youtube.dispatchSeek(seconds, { skipStartedAt: performance.now() });
				}
				scheduleIndicatorHide();
			}, SEEK_DEBOUNCE_MS);
		}
		return true;
	}

	function stepFrame(delta: number): boolean {
		clearQueuedSeek();
		options.cancelActiveSeek();
		youtube.stepFrame(delta);
		return true;
	}

	function getQueuedSeekHotkeySignature(input: ReviewPlayerHotkeyInput | KeyboardEvent): string {
		return [
			input.code,
			input.altKey ? 'alt' : '',
			input.ctrlKey ? 'ctrl' : '',
			input.metaKey ? 'meta' : '',
			input.shiftKey ? 'shift' : '',
		].join(':');
	}

	function shouldApplyQueuedSeekHotkey(input: ReviewPlayerHotkeyInput | KeyboardEvent): boolean {
		const now = performance.now();
		const signature = getQueuedSeekHotkeySignature(input);
		if (!input.repeat || seekHoldState?.signature !== signature) {
			seekHoldState = {
				signature,
				startedAt: now,
				lastAcceptedAt: now,
			};
			return true;
		}

		const heldForMs = now - seekHoldState.startedAt;
		const accelerationProgress = Math.min(1, heldForMs / SEEK_HOLD_ACCELERATION_MS);
		const repeatIntervalMs = SEEK_HOLD_INITIAL_INTERVAL_MS
			- (SEEK_HOLD_INITIAL_INTERVAL_MS - SEEK_HOLD_FASTEST_INTERVAL_MS)
			* accelerationProgress;
		if (now - seekHoldState.lastAcceptedAt < repeatIntervalMs) return false;
		seekHoldState.lastAcceptedAt = now;
		return true;
	}

	function getPlayerIframeElement(): HTMLIFrameElement | null {
		const iframe = youtube.player.value?._player?.getIframe?.();
		return iframe instanceof HTMLIFrameElement ? iframe : null;
	}

	function isPlayerHotkeyContext(): boolean {
		return document.activeElement === getPlayerIframeElement();
	}

	function onPlayerDoubleClick(): void {
		options.requestFullscreenToggle();
	}

	function onPlayerMouseDown(input: PlayerMouseDownPayload): void {
		if (!isPlayerHotkeyContext()) return;
		if (input.clickCount === 2) {
			// YouTube handles the first click as play/pause before the app recognizes the
			// double-click. Reverse that action so fullscreen does not change playback.
			if (canControlPlayer()) youtube.toggleVisiblePlayer();
			onPlayerDoubleClick();
		}
	}

	function handlePlayerHotkey(input: ReviewPlayerHotkeyInput | KeyboardEvent): boolean {
		if (!canControlPlayer() || !isReviewPlayerHotkey(input)) return false;
		options.revealControls();
		if ('preventDefault' in input) {
			input.preventDefault();
			input.stopPropagation();
		}

		// These controls address the player, even while its recording changes.
		switch (input.code) {
			case 'Space':
			case 'KeyK':
				if (!input.repeat) youtube.toggleVisiblePlayer();
				return true;
			case 'KeyM':
				if (!input.repeat) toggleMute();
				return true;
			case 'KeyF':
				if (!input.repeat) options.requestFullscreenToggle();
				return true;
		}

		if (!youtube.isSelectedVideoLoaded()) return false;
		if (input.code === 'Comma' || input.code === 'Period') {
			return stepFrame(input.code === 'Period' ? FRAME_SEEK_SECONDS : -FRAME_SEEK_SECONDS);
		}
		if (!shouldApplyQueuedSeekHotkey(input)) return true;
		const delta = input.code === 'KeyJ' || input.code === 'KeyL' ? TEN_SECOND_SEEK_SECONDS : getArrowSeekDelta(input);
		return seekByDelta(input.code === 'KeyL' || input.code === 'ArrowRight' ? delta : -delta);
	}

	function onPlayerKeyDown(event: KeyboardEvent): void {
		if (event.defaultPrevented) return;
		if (event.code === 'Escape' && options.closeHotkeyGuide()) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		if (isExcludedPlayerHotkeyTarget(event.target)) return;
		handlePlayerHotkey(event);
	}

	useIpcOn(IPC_EVENTS.YOUTUBE_PLAYER_HOTKEY_CALLBACK, (_event, input: ReviewPlayerHotkeyInput) => {
		if (!isPlayerHotkeyContext()) return;
		handlePlayerHotkey(input);
	});

	useIpcOn(
		IPC_EVENTS.YOUTUBE_PLAYER_DOUBLE_CLICK_CALLBACK,
		(_event, input: PlayerMouseDownPayload) => onPlayerMouseDown(input),
	);

	onMounted(() => window.addEventListener('keydown', onPlayerKeyDown));
	onBeforeUnmount(() => {
		window.removeEventListener('keydown', onPlayerKeyDown);
		clearQueuedSeek();
	});

	return {
		clearQueuedSeek,
		handlePlayerHotkey,
		onPlayerDoubleClick,
		queuedSeekDeltaLabel,
		queuedSeekDeltaSeconds,
		queuedSeekDirectionClass,
	};
}
