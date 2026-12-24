import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

// Exercise Vite's real asset imports, including every level of the tile pyramid.
const root = fileURLToPath(new URL('../app/', import.meta.url));
const vite = await createServer({
	configFile: false,
	root,
	resolve: { alias: { '@': root } },
	server: { middlewareMode: true, hmr: false, ws: false, watch: null },
	optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { resolveReplayMapDefinition, projectReplayMapPosition } =
	await vite.ssrLoadModule('/replayMaps.ts');
const { getReviewEncounterArt } = await vite.ssrLoadModule('/reviewEncounterArt.ts');

test('uses the same official portraits for the Eclipse PTR and Retail encounter IDs', () => {
	for (const id of [3540, 3541, 3542, 3543, 3544, 3545, 3546, 3547, 3549]) {
		assert.ok(getReviewEncounterArt(id).endsWith(`/${id}.webp`));
		assert.equal(getReviewEncounterArt(50000 + id), getReviewEncounterArt(id));
	}
	assert.equal(getReviewEncounterArt(3548), undefined);
});

test('uses the official Worldcore and Gearhold floors, preserving distinct art at the same bounds', () => {
	for (const id of [2698, 2705, 2706, 2707, 2708, 2709, 2710, 2711, 2713]) {
		const map = resolveReplayMapDefinition(id, []);
		assert.equal(map.worldMapID, id === 2698 ? 3086 : 3051);
		assert.deepEqual(map.levels.map(level => level.scale), [1, 2, 4, 8]);
		assert.equal(resolveReplayMapDefinition(map.worldMapID, [id]), map);
		const point = { x: map.bounds.left, y: map.bounds.top, facingDegrees: 90 };
		const projected = projectReplayMapPosition(map, point);
		assert.equal(projected.x, point.x);
		assert.ok(Math.abs(projected.y - map.bounds.bottom) < 1e-6);
		assert.equal(projected.facingDegrees, 270);
	}
	assert.equal(resolveReplayMapDefinition(2711, [2713]).artID, 2232);
	assert.equal(resolveReplayMapDefinition(2713, [2711]).artID, 2249);
});

test('uses fight floors to distinguish an Eclipse UiMap ID from a matching older terrain ID', () => {
	for (const [id, olderFloor] of [[2706, 2346], [2662, 2359], [2716, 2330]]) {
		assert.equal(resolveReplayMapDefinition(id, [olderFloor]).uiMapID, olderFloor);
		assert.equal(resolveReplayMapDefinition(id, [id]).uiMapID, id);
		assert.equal(resolveReplayMapDefinition(id, [id, olderFloor]).uiMapID, id);
		assert.equal(resolveReplayMapDefinition(id, []).uiMapID, id);
	}
});
