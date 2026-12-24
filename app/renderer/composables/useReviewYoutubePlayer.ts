import log from 'electron-log/renderer';
import { onBeforeUnmount, ref, shallowRef, watch, type Ref } from 'vue';

import type { ReviewPlaybackSession } from '@/renderer/composables/useReviewPlaybackSession';
import { hasReviewSeekReachedTarget } from '@/renderer/reviewPlayback';
import YTPlayer from '@/renderer/yt-player';

export type ReviewYoutubePlayerState = 'unstarted' | 'cued' | 'playing' | 'paused' | 'buffering' | 'ended';

type ReviewYoutubePlayerOptions = {
	iframe: Readonly<Ref<HTMLIFrameElement | null>>;
	session: ReviewPlaybackSession;
	onBeforePlayerChange: () => void;
	onPlaybackError: (message: string) => void;
	onReady: () => void;
	onStateChange: (state: ReviewYoutubePlayerState) => void;
	onPosition: (seconds: number) => void;
	onSeekTimeout: () => void;
	revealControls: () => void;
	keepControlsVisible: () => void;
};

type PlayerSeek = {
	fromSeconds: number | 'load';
	switchingVideo?: boolean;
	frame?: boolean;
	skip?: { startedAt: number; playedAtStart: number };
};

const VIDEO_TIME_UPDATE_HZ = 16;
const SEEK_TIMEOUT_MS = 10_000;
const SKIP_RETRY_MS = 1200;
const SKIP_TIMEOUT_MS = 30_000;

export function useReviewYoutubePlayer(options: ReviewYoutubePlayerOptions) {
	const { session } = options;
	const player = shallowRef<YTPlayer | null>(null);
	const isLoaded = ref(false);
	const loadFailed = ref(false);
	const isPlaying = ref(false);
	const reloadRevision = ref(0);
	const stateRevision = ref(0);
	const seekRevision = ref(0);
	const skipPending = ref(false);
	let seek: PlayerSeek | null = null;
	let waitForPlayState = false;
	let confirmationTimeout: number | null = null;
	let reloadTimeout: number | null = null;
	let retried = false;
	let unplayable = false;
	let pendingError: { code: number; seconds?: number; timer?: number } | null = null;

	// Monotonic time spent playing, in media milliseconds. Both short skips
	// and marker verification need the same accounting for speed and stalls.
	let played = 0;
	let rate = 0;
	let rateChangedAt = 0;

	function playedMs(): number {
		return played + (performance.now() - rateChangedAt) * rate;
	}

	function setPlaybackRate(next: number): void {
		played = playedMs();
		rateChangedAt = performance.now();
		rate = next;
		isPlaying.value = next > 0;
	}

	function reload(): void {
		loadFailed.value = false;
		reloadRevision.value++;
		log.info('Reloading YouTube player, reload count:', reloadRevision.value);
	}

	function cancelReload(): void {
		if (reloadTimeout === null) return;
		window.clearTimeout(reloadTimeout);
		reloadTimeout = null;
		// The iframe API can still load a different recording.
		isLoaded.value = true;
	}

	watch(() => session.videoID, id => {
		cancelReload();
		// Resolving a pending pull may pick a different recording. Keep any
		// explicit Play or Pause made before the player was ready.
		clearSeek();
		setPlaybackRate(0);
		if (!id) waitForPlayState = false;
		retried = false;
	}, { flush: 'sync' });

	function scheduleReload(videoID: string): void {
		if (retried || reloadTimeout !== null || !videoID || videoID !== session.videoID) return;
		// Keep new destinations in the session until the replacement is ready.
		isLoaded.value = false;
		reloadTimeout = window.setTimeout(() => {
			reloadTimeout = null;
			if (session.videoID !== videoID) return;
			retried = true;
			reload();
		}, 1500);
	}

	// The last command and the visible iframe must both refer to the
	// selected recording. YouTube can report the outgoing video for a while.
	function isSelectedVideoLoaded(): boolean {
		const id = session.videoID;
		return Boolean(!unplayable && id && isLoaded.value && player.value?.videoId === id && player.value.getVideoId() === id);
	}

	function clampSeconds(seconds: number): number {
		const duration = isSelectedVideoLoaded() ? player.value.getDuration() : (session.video?.duration ?? 0) / 1000;
		return Math.max(0, Math.min(seconds, duration > 0 ? duration : Infinity));
	}

	function clearPendingError(): void {
		if (pendingError?.timer !== undefined) window.clearTimeout(pendingError.timer);
		pendingError = null;
	}

	function clearSeek(): void {
		clearPendingError();
		if (confirmationTimeout !== null) window.clearTimeout(confirmationTimeout);
		confirmationTimeout = null;
		seek = null;
		skipPending.value = false;
	}

	// Give a new key batch time to land. If its deltas cancel, the previous
	// skip still needs verification and keeps its original overall deadline.
	function postponeSkipRetry(): void {
		if (seek?.skip) scheduleConfirmation();
	}

	function scheduleConfirmation(): void {
		if (confirmationTimeout !== null) window.clearTimeout(confirmationTimeout);
		confirmationTimeout = window.setTimeout(() => {
			confirmationTimeout = null;
			const skip = seek?.skip;
			const selected = isSelectedVideoLoaded();
			const canSample = selected && !player.value.isCued();
			if (canSample && observe(player.value.getCurrentTime())) return;
			if (pendingError && (!selected || !['cued', 'ended'].includes(player.value.getState()))) {
				// A frozen playing state is not a confirmed frame. A late start can still recover.
				return failVideo(session.videoID, pendingError.code);
			}
			if (canSample && skip && performance.now() - skip.startedAt < SKIP_TIMEOUT_MS) {
				dispatchSeek(session.videoSeconds, { skipStartedAt: skip.startedAt });
				return;
			}
			// If the player is showing a different frame, hand control back to
			// YouTube. A late marker must not restart the abandoned jump.
			if (canSample && seek) options.onSeekTimeout();
			clearSeek();
			waitForPlayState = false;
			if (canSample) observe(player.value.getCurrentTime());
		}, seek?.skip ? SKIP_RETRY_MS : SEEK_TIMEOUT_MS);
	}

	function issue(seconds: number, play: boolean, command: PlayerSeek): void {
		clearPendingError();
		seekRevision.value++;
		if (play !== session.playing) waitForPlayState = false;
		// A second seek or cue can supersede the jump before the first frame.
		command.switchingVideo ||= seek?.switchingVideo;
		seek = command;
		skipPending.value = !!command.skip;
		session.setPosition(seconds, play);
		scheduleConfirmation();
	}

	function dispatchSeek(seconds: number, { frameOrigin, skipStartedAt, play }: {
		frameOrigin?: number;
		skipStartedAt?: number;
		play?: boolean;
	} = {}): void {
		const active = player.value;
		// seekTo starts a thumbnail. While it loads, every control must move
		// the cue instead. A paused navigation can also replace a playing video.
		if (!isSelectedVideoLoaded() || active.isCued() || (play === false && active.getState() !== 'paused')) {
			return dispatchLoad(play ?? session.playing, seconds);
		}
		// Measure from this iframe. A retry already has its destination in the session.
		issue(seconds, play ?? session.playing, {
			fromSeconds: frameOrigin ?? active.getCurrentTime(),
			frame: frameOrigin != null,
			skip: skipStartedAt != null ? {
				startedAt: skipStartedAt,
				playedAtStart: playedMs(),
			} : undefined,
		});
		active.seek(seconds);
		if (play) active.play();
	}

	function dispatchLoad(autoplay: boolean, seconds: number): void {
		unplayable = false;
		setPlaybackRate(0);
		const previous = player.value.getVideoId() ?? player.value.videoId;
		const switchingVideo = !!previous && previous !== session.videoID;
		issue(seconds, autoplay, { fromSeconds: 'load', switchingVideo });
		player.value.load(session.videoID, autoplay, seconds);
	}

	function stepFrame(delta: number): void {
		// While waiting for a larger jump or looking at a thumbnail, step
		// from its destination. Held steps wait for the actual frame.
		let origin = session.videoSeconds;
		if (seek?.frame && typeof seek.fromSeconds === 'number') {
			const observed = player.value.getCurrentTime();
			origin = hasReviewSeekReachedTarget(seek.fromSeconds, origin, observed, isPlaying.value)
				? observed : seek.fromSeconds;
		}
		const target = clampSeconds(origin + delta);
		if (target !== origin) dispatchSeek(target, { frameOrigin: origin });
	}

	function setPlaying(play: boolean): void {
		if (!session.videoID) return;
		session.setPlaying(play);
		waitForPlayState = true;
		if (session.request || !isLoaded.value) return;
		if (!isSelectedVideoLoaded()) return dispatchLoad(play, session.videoSeconds);
		scheduleConfirmation();
		if (play) player.value.play();
		else player.value.pause();
	}

	function toggleVisiblePlayer(): void {
		if (isSelectedVideoLoaded()) return setPlaying(!session.playing);
		// Space and K address the visible, outgoing video during a switch.
		const active = player.value;
		const state = active.getState();
		if (state === 'playing' || state === 'buffering') active.pause();
		else active.play();
	}

	function emitPlayingState(): void {
		stateRevision.value++;
		setPlaybackRate(player.value.getPlaybackRate());
		options.onStateChange('playing');
		options.revealControls();
	}

	// Confirm time and state together. A delayed pause is just as stale as the
	// frame it accompanies. After landing, native controls drive the session.
	function observe(seconds: number): boolean {
		if (!isSelectedVideoLoaded() || session.request || !session.hasPosition || !Number.isFinite(seconds)) return false;
		const state = player.value.getState();
		if (state !== 'playing' && state !== 'paused' && state !== 'ended') return false;
		const playing = state === 'playing';
		// The Play callback can precede the iframe's video ID change.
		if (playing && !isPlaying.value) emitPlayingState();
		if (pendingError) {
			// The right recording can play even if YouTube missed the seek.
			// A switch can also move the clock backwards.
			if (playing) pendingError.seconds ??= seconds;
			if (seconds === 0 && session.videoSeconds > 0) return false;
			if (pendingError.seconds !== undefined && seconds !== pendingError.seconds) clearPendingError();
			else if (pendingError.timer !== undefined) return false;
		}
		if (waitForPlayState && state !== 'ended' && session.playing !== playing) return false;
		if (seek) {
			const { fromSeconds: from, skip } = seek;
			const target = session.videoSeconds;
			if (!hasReviewSeekReachedTarget(from, target, seconds, playing)) return false;
			// Natural playback can cross a short forward skip before the player
			// acts on it. Reaching the end of the video is already definitive.
			if (playing && skip && typeof from === 'number' && target > from + 0.2) {
				const progress = (playedMs() - skip.playedAtStart) / 1000;
				if (seconds <= from + progress + 0.2) return false;
			}
		}
		// A landing can confirm the jump even if the next tick is far past it.
		// Keep the error deadline until the playing clock actually moves.
		if (pendingError && playing) {
			seek = null;
			skipPending.value = false;
			return false;
		}
		if (seek || waitForPlayState || confirmationTimeout !== null) clearSeek();
		waitForPlayState = false;
		session.setPosition(seconds, playing);
		options.onPosition(seconds);
		return true;
	}

	function emitStoppedState(state: Exclude<ReviewYoutubePlayerState, 'playing'>): void {
		if (!isSelectedVideoLoaded()) return;
		// Only a requested Pause can be acknowledged by a thumbnail.
		if (state === 'cued' && !session.playing) waitForPlayState = false;
		stateRevision.value++;
		options.onStateChange(state);
		setPlaybackRate(0);
		options.keepControlsVisible();
	}

	function failVideo(videoId: string, errorCode: number): void {
		unplayable = true;
		player.value.stopTimeUpdates();
		setPlaybackRate(0);
		stateRevision.value++;
		options.keepControlsVisible();
		log.info('YouTube video unplayable:', videoId, errorCode);
		clearSeek();
		if (errorCode === 150 || errorCode === 153) scheduleReload(videoId);
		if (reloadTimeout !== null) {
			options.onBeforePlayerChange();
			return;
		}
		waitForPlayState = false;
		session.setPlaying(false);
		options.onPlaybackError('YouTube could not play the selected video');
	}

	watch(options.iframe, (element) => {
		cancelReload();
		options.onBeforePlayerChange();
		stateRevision.value++;
		setPlaybackRate(0);
		options.keepControlsVisible();

		if (player.value) {
			clearSeek();
			log.info('Destroying existing YouTube player instance');
			player.value.destroy();
			player.value = null;
			isLoaded.value = false;
		}
		if (!element) return;

		log.info('Creating new YouTube player instance');
		const nextPlayer = new YTPlayer(element, {
			autoplay: true,
			// Keep YouTube's quality, captions, and settings controls available.
			controls: true,
			// Fullscreen is app-owned so YouTube cannot create a competing state.
			fullscreen: false,
			height: '100%',
			host: 'https://www.youtube-nocookie.com',
			keyboard: false,
			timeupdateFrequency: 1000 / VIDEO_TIME_UPDATE_HZ,
			width: '100%',
		});
		player.value = nextPlayer;

		nextPlayer.on('unplayable', ({ videoId, errorCode }) => {
			if (!videoId || videoId !== session.videoID || unplayable) return;
			if (pendingError) {
				pendingError.code = errorCode;
				return;
			}
			const playing = isSelectedVideoLoaded() && nextPlayer.getState() === 'playing';
			if (!seek?.switchingVideo && !playing) return failVideo(videoId, errorCode);

			// A switch already has a deadline. During playback give the 16 Hz
			// clock a few ticks to distinguish a late error from a freeze.
			pendingError = { code: errorCode, seconds: playing ? nextPlayer.getCurrentTime() : undefined };
			if (seek?.switchingVideo) return;
			pendingError.timer = window.setTimeout(() => {
				observe(nextPlayer.getCurrentTime());
				if (pendingError) failVideo(videoId, pendingError.code);
			}, 250);
		});

		nextPlayer.on('error', (error) => {
			clearSeek();
			waitForPlayState = false;
			session.setPlaying(false);
			setPlaybackRate(0);
			isLoaded.value = false;
			loadFailed.value = true;
			stateRevision.value++;
			options.onPlaybackError('YouTube player error');
			log.warn('YouTube embed error', error);
		});

		nextPlayer.on('timeupdate', observe);
		nextPlayer.on('unstarted', () => emitStoppedState('unstarted'));
		nextPlayer.on('cued', () => emitStoppedState('cued'));

		nextPlayer.on('ready', () => {
			stateRevision.value++;
			log.info('YouTube player ready');
			isLoaded.value = true;
			nextPlayer.mute();
			options.onReady();
		});

		nextPlayer.on('playing', () => {
			// Ignore late pauses and placeholder frames after failure. Resume only
			// on actual playback of the requested ID, outside a pending retry.
			if (unplayable && isLoaded.value && nextPlayer.getState() === 'playing'
				&& nextPlayer.getVideoId() === session.videoID) unplayable = false;
			if (isSelectedVideoLoaded()) emitPlayingState();
		});

		nextPlayer.on('paused', () => emitStoppedState('paused'));
		nextPlayer.on('buffering', () => emitStoppedState('buffering'));
		nextPlayer.on('ended', () => emitStoppedState('ended'));
		nextPlayer.on('playbackRateChange', rate => {
			if (isPlaying.value && isSelectedVideoLoaded()) setPlaybackRate(rate);
		});
	});

	onBeforeUnmount(() => {
		cancelReload();
		clearSeek();
		player.value?.destroy();
		session.setPlaying(false);
		player.value = null;
		isLoaded.value = false;
		setPlaybackRate(0);
	});

	return {
		clampSeconds,
		postponeSkipRetry,
		skipPending,
		stepFrame,
		isSelectedVideoLoaded,
		observe,
		setPlaying,
		toggleVisiblePlayer,
		dispatchSeek,
		isLoaded,
		loadFailed,
		reload,
		isPlaying,
		playedMs,
		player,
		reloadRevision,
		seekRevision,
		stateRevision,
	};
}
