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
const { getReviewEncounterArt } = await vite.ssrLoadModule('/reviewEncounterArt.ts');

test('uses the same official portraits for the Eclipse PTR and Retail encounter IDs', () => {
	for (const id of [3540, 3541, 3542, 3543, 3544, 3545, 3546, 3547, 3549]) {
		assert.ok(getReviewEncounterArt(id).endsWith(`/${id}.webp`));
		assert.equal(getReviewEncounterArt(50000 + id), getReviewEncounterArt(id));
	}
	assert.equal(getReviewEncounterArt(3548), undefined);
});
