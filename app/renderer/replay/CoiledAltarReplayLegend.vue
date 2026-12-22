<script setup lang="ts">
import { computed } from 'vue';
import type { FightReplayData } from '@/replay';
import { coiledAltarMotionParameters } from '@/renderer/replay/coiledAltarMovement';

const props = defineProps<{ replay: FightReplayData }>();
const rules = computed(() => props.replay.overlays.find(overlay => overlay.type === 'coiled-altar-model-rules')?.data);
const parameters = computed(() => coiledAltarMotionParameters(props.replay));
const spiritDescription = computed(() => {
	const era = rules.value?.era === 'after-12.1.5' ? 'After the October tuning'
		: rules.value?.era === 'before-12.1.5' ? 'Before the October tuning' : 'Tuning date unresolved; using the earlier preset';
	const inferredEra = rules.value?.eraEvidence === 'observed-mythic-dreadmarch-target-count' ? ' (inferred from Dreadmarch targets)' : '';
	const p = parameters.value;
	const assumptions = `${p.speedYardsPerSecond} yd/s, ${p.fixationMovementLockMs / 1000} s initial delay, ${p.gazeHalfAngleDegrees}\u00b0 gaze half-angle.`;
	const widening = rules.value?.era === 'after-12.1.5'
		? ' The announced 10-degree widening provisionally adds 5 degrees per side; a 40-degree half-angle is another interpretation. Neither absolute angle is verified.' : '';
	return `Simulated from a WCL spawn anchor and the target's recorded position and facing. Hover a spirit for its anchor's age. ${era}${inferredEra}. ${assumptions} Movement and gaze geometry remain approximate; collisions can be missed.${widening}`;
});
</script>

<template>
	<span class="legend-entry" :title="spiritDescription">
		<svg class="legend-symbol" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1L15 8L8 15L1 8Z" fill="none" stroke="#c4b5fd" stroke-dasharray="3 2" /></svg>
		Inferred spirit
	</span>
	<span class="legend-entry" title="Dashed link: logged fixation and its target.">
		<svg class="legend-symbol" viewBox="0 0 16 16" aria-hidden="true"><path d="M1 8H15" stroke="#c4b5fd" stroke-dasharray="3 2" /></svg>
		Fixation
	</span>
	<span class="legend-entry" title="Green ring: gaze hold inferred from the target's last recorded pose.">
		<svg class="legend-symbol" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="#6ee7b7" stroke-width="2" /></svg>
		Inferred gaze hold
	</span>
	<span class="legend-entry" title="Dashed amber ring: predicted overlap between spirits.">
		<svg class="legend-symbol" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="none" stroke="#fbbf24" stroke-dasharray="3 2" /></svg>
		Predicted overlap
	</span>
	<span class="legend-entry" title="Solid amber/red ring: logged Resonance aura or damage on that player. It does not locate the spirits' meeting point.">
		<svg class="legend-symbol" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6" fill="rgb(239 68 68 / 18%)" stroke="#fb7185" /></svg>
		Logged Resonance
	</span>
</template>
