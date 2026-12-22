<script setup lang="ts">
import { computed } from 'vue';

import { useReviewTimelinePlayback } from '@/renderer/composables/useReviewTimelinePlayback';
import { formatReviewFightTime } from '@/renderer/reviewPlayback';

const props = defineProps<{
	maxSeconds: number;
}>();

const { cursorPercent } = useReviewTimelinePlayback();
// The cursor already ticks at 16 Hz. Advancing a separate timer would run
// through buffering and drift at non-default playback speeds.
const label = computed(() => formatReviewFightTime(cursorPercent.value * props.maxSeconds));
</script>

<template>
	<span>{{ label }}</span>
</template>
