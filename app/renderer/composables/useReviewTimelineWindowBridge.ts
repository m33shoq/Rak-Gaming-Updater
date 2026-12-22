import log from 'electron-log/renderer';
import { onBeforeUnmount, onMounted, watch } from 'vue';

import { IPC_EVENTS } from '@/events';
import { buildPullNumberByFightID } from '@/reviewFights';
import { useReviewsStore } from '@/renderer/store/ReviewsStore';
import type { ReviewSeekSource } from '@/renderer/reviewPlayback';
import type {
	ReviewPlayerHotkeyInput,
	ReviewTimelineWindowAction,
	ReviewTimelineWindowContext,
} from '@/timelineWindow';

function buildContext(reviewsStore: ReturnType<typeof useReviewsStore>, includeAllCachedPulls = false): ReviewTimelineWindowContext | null {
	const session = reviewsStore.playback;
	const reportCode = reviewsStore.selectedReportCode;
	const fightID = reviewsStore.selectedFightID;
	const reportDetails = reviewsStore.getReportDetails;
	const fight = reviewsStore.getSelectedFight;
	if (!reportCode || !fightID || !reportDetails || !fight) return null;
	const pullNumber = buildPullNumberByFightID(reportDetails.fights).get(fight.id) || fight.id;

	const context: ReviewTimelineWindowContext = {
		reportCode,
		fightID,
		reportDetails,
		dataSnapshot: reviewsStore.createTimelineWindowDataSnapshot(
			reportCode,
			includeAllCachedPulls ? undefined : [fightID],
		),
		phases: reviewsStore.phaseTransitions,
		fightStartTime: reviewsStore.getFightStartTimeOffset,
		fightDuration: reviewsStore.getFightDuration,
		cursorPercent: session.fightCursor,
		playing: session.playing,
		hasRecording: Boolean(session.videoID),
		viewMode: reviewsStore.timelineViewMode,
		title: `${fight.name}, Pull #${pullNumber}`,
	};

	// Pinia wraps nested report data in Vue proxies. Build a plain snapshot before
	// crossing the isolated renderer boundary.
	return JSON.parse(JSON.stringify(context)) as ReviewTimelineWindowContext;
}

// Keep publishing while the user visits another tab. The child has no
// player or recording selection of its own and receives only these updates.
export function useReviewTimelinePublisher(reviewsStore: ReturnType<typeof useReviewsStore>) {
	const session = reviewsStore.playback;

	function sendContext(): void {
		if (!reviewsStore.timelineWindowDetached) return;
		const context = buildContext(reviewsStore);
		if (!context) {
			ipc.send(IPC_EVENTS.TIMELINE_WINDOW_REATTACH, { reason: 'context-unavailable' });
			return;
		}
		ipc.send(IPC_EVENTS.TIMELINE_WINDOW_CONTEXT_SET, context);
	}

	watch(
		[
			() => reviewsStore.selectedReportCode,
			() => reviewsStore.selectedFightID,
			() => reviewsStore.getReportDetails,
			() => reviewsStore.getFightEvents,
			() => reviewsStore.getFightCooldownData,
			() => reviewsStore.getFightBossCastData,
			() => reviewsStore.isFightCooldownsLoading,
			() => reviewsStore.getFightCooldownError,
			() => reviewsStore.phaseTransitions,
			() => Boolean(session.videoID),
			() => reviewsStore.timelineViewMode,
		],
		sendContext,
	);

	watch(() => session.fightCursor, (cursorPercent) => {
		if (reviewsStore.timelineWindowDetached) {
			ipc.send(IPC_EVENTS.TIMELINE_WINDOW_CURSOR_SET, cursorPercent);
		}
	});

	watch(() => session.playing, (playing) => {
		if (reviewsStore.timelineWindowDetached) {
			ipc.send(IPC_EVENTS.TIMELINE_WINDOW_PLAYBACK_SET, playing);
		}
	});

	onMounted(async () => {
		const wasDetached = reviewsStore.timelineWindowDetached;
		try {
			const status = await ipc.invoke(IPC_EVENTS.TIMELINE_WINDOW_STATUS_GET) as { detached: boolean };
			if (reviewsStore.timelineWindowDetached !== wasDetached) return;
			reviewsStore.timelineWindowDetached = status.detached;
			if (status.detached) sendContext();
		} catch (error) {
			log.error('Failed to load detached timeline status', error);
		}
	});
}

type ReviewTimelineWindowBridgeOptions = {
	seekFight: (timestampSeconds: number, source: ReviewSeekSource) => void;
	seekPull: (fightID: number, timestampSeconds: number, source: ReviewSeekSource) => void;
	setPlaying: (playing: boolean) => void;
	stepFight: (seconds: number) => void;
	handlePlayerHotkey: (input: ReviewPlayerHotkeyInput) => boolean;
};

export function useReviewTimelineWindowBridge(options: ReviewTimelineWindowBridgeOptions) {
	const reviewsStore = useReviewsStore();
	let unregisterActionHandler: (() => void) | null = null;

	function openWCLDeath(deathID: number): void {
		if (!reviewsStore.selectedReportCode || !reviewsStore.selectedFightID) return;
		openWCLPullDeath(reviewsStore.selectedFightID, deathID);
	}

	function openWCLFight(fightID?: number): void {
		const targetFightID = fightID || reviewsStore.selectedFightID;
		if (!reviewsStore.selectedReportCode || !targetFightID) return;
		ipc.send(IPC_EVENTS.WCL_OPEN_FIGHT, {
			reportCode: reviewsStore.selectedReportCode,
			fightID: targetFightID,
		});
	}

	function openWCLPullDeath(fightID: number, deathID: number): void {
		if (!reviewsStore.selectedReportCode) return;
		ipc.send(IPC_EVENTS.WCL_OPEN_DEATH, {
			reportCode: reviewsStore.selectedReportCode,
			fightID,
			deathID,
		});
	}

	async function detachTimeline(): Promise<void> {
		const context = buildContext(reviewsStore, true);
		if (!context) return;
		// OPEN and updates share the same IPC sender. Start forwarding now so
		// a seek or pause during window creation follows the initial snapshot.
		const wasDetached = reviewsStore.timelineWindowDetached;
		reviewsStore.timelineWindowDetached = true;
		try {
			const response = await ipc.invoke(
				IPC_EVENTS.TIMELINE_WINDOW_OPEN,
				context,
			) as { success?: boolean; error?: string };
			if (!response?.success) {
				throw new Error(response?.error || 'Timeline window could not be opened.');
			}
		} catch (error) {
			if (!wasDetached) reviewsStore.timelineWindowDetached = false;
			log.error('Failed to detach review timeline', error);
		}
	}

	function handleAction(action: ReviewTimelineWindowAction): void {
		switch (action.type) {
			case 'seek':
				return options.seekFight(action.timestampSeconds, 'detached-timeline');
			case 'seek-pull':
				return options.seekPull(action.fightID, action.timestampSeconds, 'detached-timeline');
			case 'open-fight':
				return openWCLFight(action.fightID);
			case 'open-death':
				return openWCLDeath(action.deathID);
			case 'open-pull-death':
				return openWCLPullDeath(action.fightID, action.deathID);
			case 'set-playing':
				return options.setPlaying(action.playing);
			case 'step':
				return options.stepFight(action.seconds);
			case 'player-hotkey':
				options.handlePlayerHotkey(action.input);
				return;
			case 'view-mode':
				reviewsStore.timelineViewMode = action.viewMode;
		}
	}

	onMounted(() => {
		unregisterActionHandler = reviewsStore.registerTimelineWindowActionHandler(handleAction);
	});
	onBeforeUnmount(() => unregisterActionHandler?.());

	return {
		detachTimeline,
		openWCLDeath,
		openWCLFight,
		openWCLPullDeath,
	};
}
