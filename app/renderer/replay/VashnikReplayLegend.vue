<script setup lang="ts">
import { computed } from 'vue';
import type { FightReplayData } from '@/replay';
import { vashnikReferencePoints } from '@/renderer/replay/vashnikReplay';

const props = defineProps<{ replay: FightReplayData }>();
const entries = computed(() => [
	{ key: 'line', label: 'Reference line', description: 'Experimental reference line: five trial positions, 10 yd apart, for comparing player alignment.' },
	{ key: 'froth', label: 'Plague Froth', description: 'The ring and timer show time remaining. Yellow marks the final 2 seconds.' },
	{ key: 'arrows', label: 'Wave directions', description: 'Four arrows preview waves traveling along the map axes.' },
	{ key: 'wave', label: 'Waves', description: 'Green bars show modeled waves after Froth releases, including releases when a carrier dies early.' },
	{ key: 'fire', label: 'Fire totem', description: 'Orange: totem from the fire fountain.' },
	{ key: 'shadow', label: 'Shadow totem', description: 'Purple: totem from the shadow fountain.' },
	{ key: 'observed', label: 'Logged totem', description: 'A solid diamond marks a coordinate recorded for that totem in WCL. Totems disappear at their logged death time; without it they remain through their known lifetime.' },
	{ key: 'inferred', label: 'Inferred totem', description: 'Timing or survival narrows the possibilities. A dashed diamond shows one sampled location, not an observed position.' },
	{ key: 'prior', label: 'Spawn estimate', description: 'A faded diamond with ? is sampled from the spawn distribution without matching wave timing. This is an approximate location.' },
].filter(entry => entry.key !== 'line' || vashnikReferencePoints(props.replay).length === 5));
</script>

<template>
	<span v-for="entry in entries" :key="entry.key" class="legend-entry" :title="entry.description">
		<svg class="legend-symbol" viewBox="0 0 16 16" aria-hidden="true">
			<g v-if="entry.key === 'line'" stroke="#7dd3fc" fill="#143544">
				<path d="M1 12L15 4" stroke-dasharray="2 2" /><circle cx="4" cy="10" r="3" /><circle cx="12" cy="6" r="3" />
			</g>
			<g v-else-if="entry.key === 'froth'" fill="none" stroke-width="2">
				<circle cx="8" cy="8" r="6" stroke="#6ee7b7" stroke-opacity="0.4" /><path d="M8 2A6 6 0 0 1 14 8" stroke="#fde68a" />
			</g>
			<path v-else-if="entry.key === 'arrows'" d="M8 1V15M1 8H15M5 4L8 1L11 4M5 12L8 15L11 12M4 5L1 8L4 11M12 5L15 8L12 11" fill="none" stroke="#6ee7b7" />
			<g v-else-if="entry.key === 'wave'" fill="rgb(110 231 183 / 24%)" stroke="#6ee7b7"><rect x="3" y="2" width="3" height="12" /><rect x="10" y="2" width="3" height="12" /></g>
			<path v-else-if="entry.key === 'fire' || entry.key === 'shadow'" d="M8 1L15 8L8 15L1 8Z" fill="#10151d" :stroke="entry.key === 'fire' ? '#fb923c' : '#c4a1ff'" />
			<g v-else :opacity="entry.key === 'prior' ? 0.5 : 1">
				<path d="M8 1L15 8L8 15L1 8Z" fill="#10151d" stroke="#cbd5e1" :stroke-dasharray="entry.key === 'observed' ? undefined : '2 2'" />
				<text v-if="entry.key === 'prior'" x="8" y="11" fill="#cbd5e1" font-size="10" text-anchor="middle">?</text>
			</g>
		</svg>
		{{ entry.label }}
	</span>
</template>
