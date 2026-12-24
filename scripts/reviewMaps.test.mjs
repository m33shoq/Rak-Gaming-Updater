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
const { resolveReplayActorFloors, resolveReplayMapDefinition, projectReplayMapPosition } =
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

test('repairs impossible entrance labels in Vixilath and Gemellus samples without changing cached data', () => {
	for (const [room, x, y] of [[2707, -796.25, -5993.58], [2709, -891.71, -5652.92]]) {
		const point = { x, y, timestamp: 1000, mapID: 2705 };
		const valid = { ...point, timestamp: 2000, mapID: room };
		const actors = [{ positions: [point, valid] }];
		const [actor] = resolveReplayActorFloors(actors, [room, 2705, room]);
		assert.deepEqual(actor.positions[0], { ...point, mapID: room });
		assert.equal(actor.positions[1], valid);
		assert.equal(actors[0].positions[0].mapID, 2705);
	}
});

test('preserves real Eccutus transitions and never guesses a floor from ambiguous or unrelated art', () => {
	const actor = { positions: [
		{ mapID: 2708, x: -771.84, y: -6185.63 },
		{ mapID: 2707, x: -768.51, y: -6162.49 },
	] };
	assert.equal(resolveReplayActorFloors([actor], [2708, 2707])[0], actor);
	const misplaced = { positions: [{ mapID: 2705, x: -380, y: -5750 }] };
	for (const floors of [[2705], [2705, 2711, 2713], [2705, 99999], [2711, 2698]]) {
		assert.equal(resolveReplayActorFloors([misplaced], floors)[0], misplaced);
	}
	const otherTerrain = { positions: [{ mapID: 2698, x: -380, y: -5750 }] };
	assert.equal(resolveReplayActorFloors([otherTerrain], [2698, 2711])[0], otherTerrain);
});
