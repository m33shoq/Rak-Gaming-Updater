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
	} = useReviewReportData();
	const fightData = useReviewFightData({
		selectedReportCode,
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
		getReportVideoCount,
		openCustomReport,
		openVideoFromDeepLink,
		refreshVideoCatalog,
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
		fightData.fightDataRevision.value++;
		refreshReportDataAfterWclReady();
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
		...fightData,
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
		bossCastVisibilityOverrides,
		bossCastDisplayMode,
		bossCastPreferencesLoaded,
		videoList,

		getReports,
		getReportVideoCount,
		getSelectableReports,
		isReportPinnedForSession,
		setReports,
		pinReportForSession,

		selectVideo,
		refreshVideoCatalog,
		cancelPendingPlayback,
		requestFightSeek,
		requestSelectionPlayback,
		selectReport,
		getSelectedReport,
		getReportDetails,
		setReportDetails,
		getSelectedFight,
		getReportTimeOffset,
		getFightStartTimeOffset,
		getFightStartTime,
		getFightDuration,
		hydrateTimelineWindowContext,
		registerTimelineWindowActionHandler,

		requestReports,
		requestReportData,
		requestReportDataForCode,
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
