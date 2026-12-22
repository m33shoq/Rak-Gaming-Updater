import { defineStore } from 'pinia';
import { computed } from 'vue';
import { buildReviewPhaseMarkers } from '@/reviewPhaseTransitions';
import { IPC_EVENTS } from '@/events';

import { useIpcOn } from '@/renderer/composables/useIpcOn';
import { useReviewBossCastPreferences } from '@/renderer/composables/useReviewBossCastPreferences';
import { useReviewFightData } from '@/renderer/composables/useReviewFightData';
import { useReviewPlaybackSession } from '@/renderer/composables/useReviewPlaybackSession';
import { useReviewReportData } from '@/renderer/composables/useReviewReportData';
import { useReviewTimelineWindowState } from '@/renderer/composables/useReviewTimelineWindowState';
import { useReviewVideoSelection } from '@/renderer/composables/useReviewVideoSelection';

export const useReviewsStore = defineStore('Reviews', () => {
	const {
		displayMode: bossCastDisplayMode,
		ensurePreferencesLoaded: ensureBossCastPreferencesLoaded,
		isAbilityEnabled: isBossCastAbilityEnabled,
		preferencesLoaded: bossCastPreferencesLoaded,
		reloadPreferences: reloadBossCastPreferences,
		resetAbilityPreferences: resetBossCastAbilityPreferences,
		setAbilityEnabled: setBossCastAbilityEnabled,
		setDisplayMode: setBossCastDisplayMode,
		visibilityOverrides: bossCastVisibilityOverrides,
	} = useReviewBossCastPreferences();
	const {
		detached: timelineWindowDetached,
		expanded: timelineExpanded,
		hasPendingActions: hasPendingTimelineWindowActions,
		registerActionHandler: registerTimelineWindowActionHandler,
		returnToReviewsRevision: timelineWindowReturnToReviewsRevision,
		viewMode: timelineViewMode,
	} = useReviewTimelineWindowState({
		onReattached: () => {
			void reloadBossCastPreferences();
		},
	});
	const {
		getReportDetails,
		getReports,
		getSelectableReports,
		getSelectedFight,
		getSelectedReport,
		hasOlderReports,
		hydrateTimelineWindowContext,
		isReportListLoading,
		isReportPinnedForSession,
		isSelectedReportDetailsLoading,
		olderReportsError,
		olderReportsLoading,
		pinReportForSession,
		refreshAfterWclReady: refreshReportDataAfterWclReady,
		reportDetails,
		reportListError,
		reportListStatus,
		reports,
		requestReportData,
		requestReportDataForCode,
		requestReports,
		selectedFightID,
		selectedReportCode,
		selectedReportDetailsError,
		selectedReportDetailsStatus,
		setReportDetails,
		setReports,
		setSelectedReport,
		setSelectedFight,
	} = useReviewReportData({
		mergeTimelineData: snapshot => mergeTimelineWindowDataSnapshot(snapshot),
		onFightChanged: () => {
			void requestFightEvents();
			void requestFightCooldowns();
		},
	});
	const {
		createTimelineWindowDataSnapshot,
		ensureFightBossCasts,
		ensureFightCooldowns,
		ensureFightEvents,
		ensureFightReplay,
		fightBossCastCacheEpoch,
		fightCooldownCacheEpoch,
		getFightBossCastData,
		getFightBossCastDataFor,
		getFightBossCastError,
		getFightBossCastErrorFor,
		getFightCooldownData,
		getFightCooldownDataFor,
		getFightCooldownError,
		getFightCooldownErrorFor,
		getFightCooldownEvents,
		getFightCooldownGroups,
		getFightEvents,
		getFightEventsError,
		getFightEventsErrorFor,
		getFightEventsFor,
		getFightReplayData,
		getFightReplayDataFor,
		getFightReplayError,
		getFightReplayErrorFor,
		invalidate: invalidateFightData,
		isFightBossCastsLoading,
		isFightBossCastsLoadingFor,
		isFightCooldownsLoading,
		isFightCooldownsLoadingFor,
		isFightEventsLoading,
		isFightEventsLoadingFor,
		isFightReplayLoading,
		isFightReplayLoadingFor,
		mergeTimelineWindowDataSnapshot,
		requestFightBossCasts,
		requestFightCooldowns,
		requestFightEvents,
		savedFightBossCasts,
		savedFightCooldowns,
		savedFightEvents,
		savedFightReplays,
		timelineWindowDataRevision,
		timelineWindowUpdatedFight,
	} = useReviewFightData({
		selectedReportCode,
		selectedFightID,
		selectedFight: getSelectedFight,
	});
	// Custom URL reports are the only reports pinned for the current session.
	// Keep this origin distinct from whether the report also appears in the fetched list.
	const selectedReportIsCustom = computed(() => {
		const reportCode = selectedReportCode.value;
		return Boolean(reportCode && isReportPinnedForSession(reportCode));
	});
	const getReportTimeOffset = computed(() => {
		return getSelectedReport.value?.startTime ?? getReportDetails.value?.startTime ?? 0;
	});

	const getFightStartTimeOffset = computed(() => {
		const selected = getSelectedFight.value;
		if (!selected) return 0;
		return selected.startTime;
	});

	const getFightStartTime = computed(() => {
		const offset = getReportTimeOffset.value;
		const fightOffset = getFightStartTimeOffset.value;
		return offset + fightOffset;
	});

	const getFightDuration = computed(() => {
		const selected = getSelectedFight.value;
		if (!selected) return 0;
		return selected.endTime - selected.startTime;
	});

	const phaseTransitions = computed(() => buildReviewPhaseMarkers(
		getReportDetails.value?.phases, getSelectedFight.value, getFightDuration.value,
	));
	const playback = useReviewPlaybackSession(getFightStartTime, getFightDuration);
	const {
		cancelPendingPlayback,
		openCustomReport,
		openVideoFromDeepLink,
		requestFightSeek,
		requestSelectionPlayback,
		selectFight,
		selectReport,
		selectVideo,
		youtubeVideoInfo,
		videoCatalogStatus,
		videoList,
	} = useReviewVideoSelection({
		playback,
		requestReportDataForCode,
		pinReportForSession,
		setSelectedReport,
		setSelectedFight,
		selectedReportCode,
		selectedReportIsCustom,
		selectedReport: getSelectedReport,
		fightStartMs: getFightStartTime,
		reportDetails,
		selectedFightID,
		selectedFight: getSelectedFight,
	});
	useIpcOn(IPC_EVENTS.SOCKET_WCL_READY_CALLBACK, () => {
		// A reconnect can mean the server was deployed with a new cooldown catalog,
		// encounter-alert registry, or boss-cast enrichment. Wait until this socket's
		// WCL credentials are restored before invalidating and refreshing; otherwise
		// the first request can fail and leave the old visible fallback in place.
		invalidateFightData();
		refreshReportDataAfterWclReady();

		const reportCode = selectedReportCode.value;
		const fightID = selectedFightID.value;
		if (!reportCode || !fightID) return;

		void ensureFightEvents(reportCode, fightID, true, getSelectedFight.value?.encounterID);
		void ensureFightCooldowns(reportCode, fightID, true);
		void ensureFightBossCasts(reportCode, fightID, true, getSelectedFight.value?.encounterID);
		if (timelineViewMode.value === 'replay' || getFightReplayDataFor(reportCode, fightID)) {
			void ensureFightReplay(reportCode, fightID, true);
		}
	});

	return {
		youtubeVideoInfo,
		videoCatalogStatus,
		playback,
		phaseTransitions,
		timelineWindowDetached,
		timelineExpanded,
		timelineViewMode,
		timelineWindowReturnToReviewsRevision,
		timelineWindowDataRevision,
		timelineWindowUpdatedFight,
		hasPendingTimelineWindowActions,
		reports,
		reportListStatus,
		reportListError,
		isReportListLoading,
		olderReportsLoading,
		olderReportsError,
		hasOlderReports,
		selectedReportCode: computed({ get: () => selectedReportCode.value, set: selectReport }),
		selectedReportIsCustom,
		reportDetails,
		selectedReportDetailsStatus,
		selectedReportDetailsError,
		isSelectedReportDetailsLoading,
		selectedFightID: computed({ get: () => selectedFightID.value, set: selectFight }),
		savedFightEvents,
		savedFightCooldowns,
		savedFightBossCasts,
		savedFightReplays,
		fightCooldownCacheEpoch,
		fightBossCastCacheEpoch,
		bossCastVisibilityOverrides,
		bossCastDisplayMode,
		bossCastPreferencesLoaded,
		videoList,

		getReports,
		getSelectableReports,
		isReportPinnedForSession,
		setReports,
		pinReportForSession,

		selectVideo,
		cancelPendingPlayback,
		requestFightSeek,
		requestSelectionPlayback,
		selectReport,
		getSelectedReport,
		getReportDetails,
		setReportDetails,
		getSelectedFight,
		getFightEvents,
		getFightEventsFor,
		isFightEventsLoading,
		isFightEventsLoadingFor,
		getFightEventsError,
		getFightEventsErrorFor,
		getFightCooldownData,
		getFightCooldownDataFor,
		getFightCooldownEvents,
		getFightCooldownGroups,
		isFightCooldownsLoading,
		isFightCooldownsLoadingFor,
		getFightCooldownError,
		getFightCooldownErrorFor,
		getFightBossCastData,
		getFightBossCastDataFor,
		isFightBossCastsLoading,
		isFightBossCastsLoadingFor,
		getFightBossCastError,
		getFightBossCastErrorFor,
		getFightReplayData,
		getFightReplayDataFor,
		isFightReplayLoading,
		isFightReplayLoadingFor,
		getFightReplayError,
		getFightReplayErrorFor,
		getReportTimeOffset,
		getFightStartTimeOffset,
		getFightStartTime,
		getFightDuration,
		hydrateTimelineWindowContext,
		createTimelineWindowDataSnapshot,
		registerTimelineWindowActionHandler,

		requestReports,
		requestReportData,
		requestReportDataForCode,
		requestFightEvents,
		requestFightCooldowns,
		requestFightBossCasts,
		ensureFightEvents,
		ensureFightCooldowns,
		ensureFightBossCasts,
		ensureFightReplay,
		ensureBossCastPreferencesLoaded,
		reloadBossCastPreferences,
		setBossCastDisplayMode,
		isBossCastAbilityEnabled,
		setBossCastAbilityEnabled,
		resetBossCastAbilityPreferences,
		openCustomReport,
		openVideoFromDeepLink,
	};
});
