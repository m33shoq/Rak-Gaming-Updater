export type ReviewSeekSource =
	| 'fight-selection'
	| 'report-selection'
	| 'video-selection'
	| 'catalog'
	| 'timeline'
	| 'comparison'
	| 'detached-timeline'
	| 'deep-link'
	| 'hotkey';

const AUTOPLAY_REVIEW_SEEK_SOURCES: ReadonlySet<ReviewSeekSource> = new Set([
	'fight-selection',
	'report-selection',
	'video-selection',
	'deep-link',
]);

// Live recordings have no known end yet. YouTube seeks use seconds, the catalog uses ms.
export function isReviewVideoTimeValid(video: YouTubeVideo, seconds: number): boolean {
	return Number.isFinite(seconds) && seconds >= 0 && (video.duration <= 0 || seconds <= video.duration / 1000);
}

// Round before splitting into minutes and seconds so 59.99 becomes 1:00.0.
export function formatReviewFightTime(seconds: number): string {
	const tenths = Math.round(Math.max(0, seconds) * 10);
	const minutes = Math.floor(tenths / 600);
	return `${minutes}:${((tenths % 600) / 10).toFixed(1).padStart(4, '0')}`;
}

export function hasReviewSeekReachedTarget(
	fromSeconds: number | 'load',
	targetSeconds: number,
	observedSeconds: number,
	playing = false,
): boolean {
	if (observedSeconds === 0 && targetSeconds > 0) return false;
	// At 16 Hz the first playing sample can already be several frames ahead.
	// Keep paused steps precise and never accept an unchanged origin as progress.
	if (playing && observedSeconds !== fromSeconds && observedSeconds >= targetSeconds) {
		return observedSeconds - targetSeconds <= 0.35;
	}
	const tolerance = fromSeconds === 'load'
		? 0.35
		: Math.min(0.35, Math.max(0.012, Math.abs(targetSeconds - fromSeconds) * 0.15));
	return Math.abs(observedSeconds - targetSeconds) <= tolerance;
}

/**
 * Selection and deep-link navigation retain their existing autoplay behavior.
 * Interactive seeks preserve whether playback was running when they were queued.
 */
export function shouldPlayReviewSeek(source: ReviewSeekSource, wasPlaying: boolean): boolean {
	return wasPlaying || AUTOPLAY_REVIEW_SEEK_SOURCES.has(source);
}

// Keep the time in its original coordinate system until the player is ready.
// A log time uses the current sync marker and manual offset at dispatch.
export type ReviewPlaybackRequest = {
	source: ReviewSeekSource;
	play: boolean;
} & (
	| { kind: 'video-time'; videoTimeSeconds: number }
	| { kind: 'report-start'; reportStartMs: number }
	| {
		kind: 'fight-time';
		fightID: number;
		fightTimestampSeconds: number;
		changingPull: boolean;
	}
);
