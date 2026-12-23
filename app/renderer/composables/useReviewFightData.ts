import log from 'electron-log/renderer';
import { computed, ref, shallowReactive, shallowRef, watch, type ComputedRef, type Ref } from 'vue';

import { IPC_EVENTS } from '@/events';
import type { FightReplayData } from '@/replay';
import { useIpcOn } from '@/renderer/composables/useIpcOn';
import type { WclFightResult, WclTimelineTrackUpdate } from '@/wclRequests';

type ReviewFightDataOptions = {
	selectedReportCode: Ref<string | null>;
	selectedFight: ComputedRef<fightDetails | null>;
};

type Track<T> = {
	data?: T;
	resultID?: number;
	revision: number;
	encounterID?: number;
	error?: string;
	loading: boolean;
};

// Keep the last visible result during a refresh. Electron alone decides if
// an existing result can satisfy a read, including reads from another window.
export function createFightTrack<T>(channel: string, revision: Ref<number>) {
	const rows = shallowReactive(new Map<string, Track<T>>());

	function get(reportCode: string, fightID: number) {
		return rows.get(`${reportCode}:${fightID}`);
	}

	async function load(reportCode: string, fightID: number, force = false, encounterID?: number) {
		const key = `${reportCode}:${fightID}`;
		const current = rows.get(key);
		const previous = current?.encounterID === encounterID ? current : undefined;
		// Remounting a tab or selecting an already loading comparison row
		// should not clone the same pending response twice in one window.
		if (previous?.loading && previous.revision === revision.value) return;
		const row = shallowReactive<Track<T>>({
			data: previous?.data, resultID: previous?.resultID,
			revision: revision.value, encounterID, loading: true,
		});
		rows.set(key, row);
		let result: WclFightResult<T>;
		try {
			result = await ipc.invoke(channel, {
				reportCode, fightID, encounterID, force, knownResultID: row.resultID,
			});
		} catch (error) {
			result = { success: false, error: error instanceof Error ? error.message : String(error) };
		}
		row.loading = false;
		// A queued row can outlive its connection. Discard late data and errors.
		if (row.revision !== revision.value) return;
		if (result.success === false) {
			row.error = result.error;
			log.error('Failed to load WCL fight data', { channel, reportCode, fightID, error: result.error });
		} else if ('data' in result) {
			row.data = result.data;
			row.resultID = result.resultID;
		}
	}

	return {
		get, load,
		clear: () => rows.clear(),
		values: () => rows.values(),
		remove: (reportCode: string, fightID: number) => rows.delete(`${reportCode}:${fightID}`),
	};
}

export function useReviewFightData(options: ReviewFightDataOptions) {
	const { selectedReportCode, selectedFight } = options;
	const fightDataRevision = ref(0);
	const events = createFightTrack<fightEvent[]>(IPC_EVENTS.WCL_REQUEST_FIGHT_EVENTS, fightDataRevision);
	const cooldowns = createFightTrack<reviewFightCooldownData>(IPC_EVENTS.WCL_REQUEST_FIGHT_COOLDOWNS, fightDataRevision);
	const replay = createFightTrack<FightReplayData>(IPC_EVENTS.WCL_REQUEST_FIGHT_REPLAY, fightDataRevision);
	const comparison = shallowRef(new Map<number, fightDetails>());

	const selectedEvents = computed(() => events.get(selectedReportCode.value, selectedFight.value?.id));
	const selectedCooldowns = computed(() => cooldowns.get(selectedReportCode.value, selectedFight.value?.id));
	const getFightCooldownGroups = computed(() => {
		if (selectedCooldowns.value?.data) return selectedCooldowns.value.data.cooldownGroups;
		// The catalog is shared across pulls. A failed pull must not hide
		// cooldowns in successful comparison rows.
		for (const row of cooldowns.values()) {
			if (row.data) return row.data.cooldownGroups;
		}
		return [];
	});

	function loadPull(reportCode: string, fightID: number, encounterID?: number) {
		return Promise.all([
			events.load(reportCode, fightID, false, encounterID),
			cooldowns.load(reportCode, fightID),
		]);
	}

	function retryPull(reportCode: string, fightID: number, encounterID?: number) {
		if (events.get(reportCode, fightID)?.error) void events.load(reportCode, fightID, true, encounterID);
		if (cooldowns.get(reportCode, fightID)?.error) void cooldowns.load(reportCode, fightID, true);
	}

	function loadReplay(force = false) {
		if (!selectedReportCode.value || !selectedFight.value) return;
		return replay.load(selectedReportCode.value, selectedFight.value.id, force);
	}

	// A row can be shown both in the compact timeline and in comparison.
	// Once neither uses it, leave reuse to Electron.
	function releasePull(fightID: number) {
		events.remove(selectedReportCode.value, fightID);
		cooldowns.remove(selectedReportCode.value, fightID);
	}

	function setComparisonPulls(pulls: fightDetails[]) {
		const next = new Map(pulls.map(fight => [fight.id, fight]));
		for (const id of comparison.value.keys()) {
			if (!next.has(id) && id !== selectedFight.value?.id) releasePull(id);
		}
		comparison.value = next;
	}

	watch(
		[selectedReportCode, () => selectedFight.value?.id, () => selectedFight.value?.encounterID, fightDataRevision],
		([reportCode, fightID, encounterID], [previousCode, previousID]) => {
			// Reopening Replay can reuse the selected pull, including its movement
			// predictions. Changing the pull releases that copy even when hidden.
			if (reportCode !== previousCode || fightID !== previousID) replay.clear();
			// Late replies update only the row that started them.
			if (reportCode !== previousCode) {
				comparison.value = new Map();
				events.clear();
				cooldowns.clear();
			} else if (previousID && previousID !== fightID && !comparison.value.has(previousID)) {
				releasePull(previousID);
			}
			if (reportCode && fightID) void loadPull(reportCode, fightID, encounterID);
		},
	);

	// Only work for the visible roster counts toward the three additional
	// pulls. A failed row has already been attempted this session and waits
	// for Retry. Dropping a row releases its slot even before its reply.
	const nextComparisonPulls = computed(() => {
		let available = 3;
		const waiting: fightDetails[] = [];
		for (const fight of comparison.value.values()) {
			if (fight.id === selectedFight.value?.id) continue;
			const eventRow = events.get(selectedReportCode.value, fight.id);
			const cooldownRow = cooldowns.get(selectedReportCode.value, fight.id);
			if (eventRow?.revision !== fightDataRevision.value || cooldownRow?.revision !== fightDataRevision.value) {
				waiting.push(fight);
			} else if (eventRow.loading || cooldownRow.loading) {
				available--;
			}
		}
		return waiting.slice(0, Math.max(0, available));
	});
	// Wait for the component to update its player and visible range when
	// the selected pull changes before filling any newly available slot.
	watch(nextComparisonPulls, pulls => {
		for (const fight of pulls) void loadPull(selectedReportCode.value, fight.id, fight.encounterID);
	}, { flush: 'post' });

	// Both windows can show the selected pull. A cache hit or a pending
	// request never sends a second notification.
	useIpcOn(IPC_EVENTS.WCL_TIMELINE_TRACK_UPDATED, (_event, update: WclTimelineTrackUpdate) => {
		const { reportCode, fightID, track, encounterID } = update;
		if (reportCode !== selectedReportCode.value || fightID !== selectedFight.value?.id) return;
		if (track === 'events' && encounterID !== selectedFight.value?.encounterID) return;
		const source = track === 'events' ? events : cooldowns;
		void source.load(reportCode, fightID, false, encounterID);
	});

	return {
		fightDataRevision,
		getFightEvents: computed(() => selectedEvents.value?.data || []),
		getFightCooldownEvents: computed(() => selectedCooldowns.value?.data?.fightCooldownEvents || []),
		getFightCooldownGroups,
		timelineLoading: computed(() => Boolean(selectedEvents.value?.loading || selectedCooldowns.value?.loading)),
		timelineError: computed(() => selectedEvents.value?.error || selectedCooldowns.value?.error || null),
		getFightEventsFor: events.get,
		getFightCooldownsFor: cooldowns.get,
		selectedReplay: computed(() => replay.get(selectedReportCode.value, selectedFight.value?.id)),
		loadReplay,
		setComparisonPulls,
		loadPull,
		retryPull,
	};
}
