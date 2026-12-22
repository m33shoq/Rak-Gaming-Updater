import log from 'electron-log/renderer';
import { computed, ref, shallowRef } from 'vue';

import { IPC_EVENTS } from '@/events';
import { useIpcOn } from '@/renderer/composables/useIpcOn';
import {
	shouldExpandTimelineAfterReattach,
	type ReviewTimelineReattachedPayload,
	type ReviewTimelineViewMode,
	type ReviewTimelineWindowAction,
} from '@/timelineWindow';

type TimelineWindowActionHandler = (action: ReviewTimelineWindowAction) => void;

type ReviewTimelineWindowStateOptions = {
	onReattached: () => void;
};

export function useReviewTimelineWindowState(options: ReviewTimelineWindowStateOptions) {
	const detached = ref(false);
	const expanded = ref(false);
	const viewMode = ref<ReviewTimelineViewMode>('fight');
	const returnToReviewsRevision = ref(0);
	const pendingActions = shallowRef<ReviewTimelineWindowAction[]>([]);
	let actionHandler: TimelineWindowActionHandler | null = null;

	const hasPendingActions = computed(() => pendingActions.value.length > 0);

	function isSeekAction(action: ReviewTimelineWindowAction): boolean {
		return action.type === 'seek' || action.type === 'seek-pull';
	}

	function registerActionHandler(handler: TimelineWindowActionHandler): () => void {
		actionHandler = handler;
		const queued = pendingActions.value;
		pendingActions.value = [];
		queued.forEach(receiveAction);
		return () => {
			if (actionHandler === handler) actionHandler = null;
		};
	}

	function receiveAction(action: ReviewTimelineWindowAction): void {
		if (!action?.type) return;
		if (actionHandler) {
			try {
				actionHandler(action);
			} catch (error) {
				log.error('Failed to handle detached timeline action', { action, error });
			}
			return;
		}
		// Queue only until Reviews mounts. The playback coordinator owns iframe
		// readiness in both windows. Never replay a key press later.
		if (action.type === 'player-hotkey') return;
		const pending = isSeekAction(action)
			? pendingActions.value.filter(item => !isSeekAction(item) && item.type !== 'step')
			: pendingActions.value;
		pendingActions.value = [...pending, action].slice(-50);
	}

	useIpcOn(IPC_EVENTS.TIMELINE_WINDOW_ACTION, (_event, action: ReviewTimelineWindowAction) => {
		receiveAction(action);
	});

	useIpcOn(
		IPC_EVENTS.TIMELINE_WINDOW_REATTACHED,
		(_event, input?: ReviewTimelineReattachedPayload) => {
			detached.value = false;
			// The native close button puts both representations away. "Return to
			// Reviews" deliberately reattaches the expanded view, while automatic
			// reattachment caused by the main window being hidden/minimized keeps
			// the full timeline open as before.
			expanded.value = shouldExpandTimelineAfterReattach(input);
			options.onReattached();
			if (input?.returnToReviews) returnToReviewsRevision.value++;
		},
	);

	return {
		detached,
		expanded,
		hasPendingActions,
		registerActionHandler,
		returnToReviewsRevision,
		viewMode,
	};
}
