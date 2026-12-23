import { computed, toRef, watch } from 'vue';
import { IPC_EVENTS } from '@/events';
import { createFightTrack } from '@/renderer/composables/useReviewFightData';
import { useReviewsStore } from '@/renderer/store/ReviewsStore';
import { sortBossCastAbilitiesByFirstOccurrence } from '@/renderer/utils/bossCastAggregation';
import { isBossCastDataComplete } from '@/wclRequests';

// Raid follows the active pull. Comparison follows the longest eligible pull.
// A hidden view has no reference pull and releases its local copy.
export function useReviewBossCasts(reference: () => fightDetails | null) {
	const reviews = useReviewsStore();
	const revision = toRef(reviews, 'fightDataRevision');
	const casts = createFightTrack<reviewFightBossCastData>(IPC_EVENTS.WCL_REQUEST_FIGHT_BOSS_CASTS, revision);
	const row = computed(() => casts.get(reviews.selectedReportCode, reference()?.id));
	const data = computed(() => row.value?.data);

	function load(force = false) {
		const fight = reference();
		if (!reviews.selectedReportCode || !fight) return;
		void reviews.ensureBossCastPreferencesLoaded();
		void casts.load(reviews.selectedReportCode, fight.id, force, fight.encounterID);
	}

	watch(
		[() => reviews.selectedReportCode, () => reference()?.id, () => reference()?.encounterID, revision],
		([code, id, encounter], [oldCode, oldID, oldEncounter]) => {
			if (code !== oldCode || id !== oldID || encounter !== oldEncounter) casts.clear();
			load();
		},
		{ immediate: true },
	);

	return {
		bossCastData: data,
		bossCastAbilities: computed(() => data.value
			? sortBossCastAbilitiesByFirstOccurrence(data.value.abilities, data.value.bossCastEvents)
			: []),
		bossCastDetailsIncomplete: computed(() => Boolean(data.value && !isBossCastDataComplete(data.value))),
		isBossCastsLoading: computed(() => row.value?.loading),
		bossCastError: computed(() => row.value?.error),
		retryBossCasts: () => load(true),
	};
}
