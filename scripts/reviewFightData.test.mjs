import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createPinia } from 'pinia';
import { createRenderer, isProxy, nextTick, reactive, ref, ssrContextKey } from 'vue';

const appDir = fileURLToPath(new URL('../app/', import.meta.url));
const vite = await createServer({
	configFile: false,
	root: appDir,
	resolve: { alias: { '@': appDir } },
	ssr: { noExternal: ['electron-log'] },
	plugins: [vue(), {
		name: 'mock-renderer-log',
		enforce: 'pre',
		resolveId(id) { if (id === 'electron-log/renderer') return '\0mock-log'; },
		load(id) { if (id === '\0mock-log') return 'export default { error() {}, warn() {} }'; },
	}],
	server: { middlewareMode: true, hmr: false, ws: false, watch: null },
	optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());

const { IPC_EVENTS: ipcEvents, SOCKET_EVENTS: socketEvents } = await vite.ssrLoadModule('/events.ts');
const { REVIEW_REPLAY_VERSION: version } = await vite.ssrLoadModule('/replay.ts');
const { default: Transport, normalizeWclFightRequest } = await vite.ssrLoadModule('/main/wclRequestTransport.ts');
const { WclFightCache } = await vite.ssrLoadModule('/main/wclFightCache.ts');
const { useReviewsStore } = await vite.ssrLoadModule('/renderer/store/ReviewsStore.ts');
const code = '1234567890ABCDEF';
const report = { code, startTime: 10_000, fights: [
	{ id: 3, encounterID: 42, startTime: 2000, endTime: 3100 },
	{ id: 4, encounterID: 42, startTime: 5000, endTime: 6100 },
] };
const context = { reportCode: code, reportDetails: report, fightID: 3 };
const fight = { reportCode: code, fightID: 3, encounterID: 42, force: false };
const replayData = { version, enrichmentComplete: true, actors: [], casts: [], uiMapIDs: [], overlays: [] };
const bossCastData = { fightID: 3, abilities: [], bossCastEvents: [], interruptsComplete: true, targetDetailsComplete: true };

function setupTransport() {
	const requests = [];
	const socket = new EventEmitter();
	// A roster switch can leave two sets of requests on the wire until
	// the old replies arrive. Each request listens for disconnect.
	socket.setMaxListeners(20);
	socket.connected = true;
	for (const key of Object.keys(socketEvents).filter(name => name.startsWith('WCL_REQUEST_FIGHT_'))) {
		socket.on(socketEvents[key], (payload, reply) => requests.push({ key, payload, reply }));
	}
	const transport = new Transport(socket, () => true, { info() {}, warn() {} });
	return { transport, requests, socket };
}

test('only a literal true forces a validated IPC request', () => {
	const request = { reportCode: code, fightID: 3, encounterID: 42, force: true };
	assert.deepEqual(normalizeWclFightRequest(request, true), request);
	assert.equal(normalizeWclFightRequest({ ...request, knownResultID: 123 }).knownResultID, 123);
	assert.equal(normalizeWclFightRequest({ ...request, knownResultID: '123' }).knownResultID, undefined);
	assert.equal(normalizeWclFightRequest({ ...request, force: 'true' }).force, false);
	assert.equal(normalizeWclFightRequest({ ...request, encounterID: -1 }, true), null);
});

const tracks = [
	['events', (client, force = false) => client.requestFightEvents({ ...fight, force }), { fightEvents: [] }],
	['cooldowns', (client, force = false) => client.requestFightCooldowns({ ...fight, force }), { fightCooldownEvents: [] }],
	['boss casts', (client, force = false) => client.requestFightBossCasts({ ...fight, force }), { bossCastData }],
	['replay', (client, force = false) => client.requestFightReplay({ ...fight, force }), { replayData }],
];
for (const [name, load, response] of tracks) {
	test(`${name} share one request and expire 30 minutes after completion even after a cache hit`, async t => {
		const { transport, requests } = setupTransport();
		let now = 0;
		t.mock.method(Date, 'now', () => now);
		const first = load(transport);
		const second = load(transport);
		assert.equal(requests.length, 1);
		now = 4_000;
		requests[0].reply(response);
		const result = await first;
		assert.equal(result.success, true);
		assert.deepEqual(await second, result);
		now += 1_799_999;
		assert.deepEqual(await load(transport), result);
		assert.equal(requests.length, 1);
		now++;
		const refresh = load(transport);
		assert.equal(requests.length, 2);
		requests[1].reply(response);
		assert.equal((await refresh).success, true);
	});

	test(`${name} discard failed refreshes and do not revive an old result`, async () => {
		const { transport, requests } = setupTransport();
		const first = load(transport);
		requests[0].reply(response);
		await first;
		const refresh = load(transport, true);
		const joining = load(transport);
		assert.equal(requests.length, 2);
		assert.equal(requests[1].payload.force, name === 'replay' ? true : undefined);
		requests[1].reply({ error: 'failed' });
		assert.equal((await refresh).success, false);
		assert.equal((await joining).error, 'failed');
		const retry = load(transport);
		assert.equal(requests.length, 3);
		requests[2].reply(response);
		assert.equal((await retry).success, true);
	});
}

test('only an exact match with the current complete result skips cloning the replay', async () => {
	const { transport, requests } = setupTransport();
	const read = knownResultID => transport.requestFightReplay({ ...fight, knownResultID });
	const initial = read();
	requests[0].reply({ replayData });
	const first = await initial;
	assert.ok(Number.isSafeInteger(first.resultID));
	assert.deepEqual(await read(first.resultID), { success: true, unchanged: true });
	assert.equal((await read()).data, replayData);
	const refresh = transport.requestFightReplay({ ...fight, force: true, knownResultID: first.resultID });
	const joining = read(first.resultID);
	assert.deepEqual(requests[1].payload, { reportCode: code, fightID: 3, force: true });
	requests[1].reply({ replayData: { ...replayData, duration: 2000 } });
	const second = await refresh;
	assert.equal((await joining).data.duration, 2000);
	assert.equal((await read(first.resultID)).data.duration, 2000);
	assert.deepEqual(await read(second.resultID), { success: true, unchanged: true });
	transport.invalidateFightData();
	const reconnect = read(second.resultID);
	requests[2].reply({ replayData });
	const third = await reconnect;
	assert.equal(third.data, replayData);
	assert.notEqual(third.resultID, second.resultID);
	assert.equal((await read(second.resultID)).data, replayData);
	assert.equal(requests.length, 3);
});

test('expired rows from other pulls are released on the next cache fill', async t => {
	let now = 0;
	t.mock.method(Date, 'now', () => now);
	const cache = new WclFightCache();
	const read = key => cache.read(key, {}, async () => ({ success: true, data: key }));
	await read('old');
	now += 100;
	await read('newer');
	await read('old');
	now = 1_800_000;
	await read('new');
	assert.deepEqual([...cache.complete.keys()], ['newer', 'new']);
});

test('incomplete replay after Reload stays visible and the next normal read requests a new result', async () => {
	const { transport, requests } = setupTransport();
	const load = (force = false) => transport.requestFightReplay({ ...fight, force });
	const first = load();
	requests[0].reply({ replayData });
	await first;
	const reload = load(true);
	requests[1].reply({ replayData: { ...replayData, enrichmentComplete: false } });
	assert.equal((await reload).data.enrichmentComplete, false);
	const retry = load();
	assert.equal(requests.length, 3);
	requests[2].reply({ replayData: { ...replayData, duration: 999 } });
	assert.equal((await retry).data.duration, 999);
	assert.equal((await load()).data.duration, 999);
});

test('incomplete interrupts or target details are usable but never cached as complete', async () => {
	const { transport, requests } = setupTransport();
	for (const field of ['targetDetailsComplete', 'interruptsComplete']) {
		const request = transport.requestFightBossCasts(fight);
		requests.at(-1).reply({ bossCastData: { ...bossCastData, [field]: false } });
		assert.equal((await request).data[field], false);
	}
	const complete = transport.requestFightBossCasts(fight);
	assert.equal(requests.length, 3);
	requests.at(-1).reply({ bossCastData });
	assert.deepEqual((await complete).data, bossCastData);
});

test('an incompatible replay is rejected and does not displace another recent replay', async () => {
	const { transport, requests } = setupTransport();
	const load = fightID => transport.requestFightReplay({ ...fight, fightID });
	for (let id = 1; id <= 8; id++) {
		const request = load(id);
		requests.at(-1).reply({ replayData });
		await request;
	}
	const bad = load(9);
	requests.at(-1).reply({ replayData: { ...replayData, version: version - 1 } });
	assert.equal((await bad).success, false);
	await load(1);
	const good = load(9);
	requests.at(-1).reply({ replayData });
	await good;
	await load(1);
	const evicted = load(2);
	assert.equal(requests.length, 11);
	requests.at(-1).reply({ replayData });
	await evicted;
});

test('different reports, pulls and encounter-specific queries stay separate', async () => {
	const { transport, requests } = setupTransport();
	const loads = [
		transport.requestFightEvents({ ...fight, encounterID: undefined }),
		transport.requestFightEvents(fight),
		transport.requestFightEvents({ ...fight, fightID: 4 }),
		transport.requestFightEvents({ ...fight, reportCode: 'FEDCBA0987654321' }),
		transport.requestFightBossCasts({ ...fight, encounterID: undefined }),
		transport.requestFightBossCasts(fight),
	];
	assert.equal(requests.length, loads.length);
	requests.forEach((request, index) => request.reply({ fightEvents: [index], bossCastData: { ...bossCastData, index } }));
	await Promise.all(loads);
	assert.deepEqual((await transport.requestFightEvents(fight)).data, [1]);
	assert.equal((await transport.requestFightBossCasts(fight)).data.index, 5);
});

test('a late result from a previous session cannot publish or release a newer pending request', async () => {
	const { transport, requests } = setupTransport();
	const load = () => transport.requestFightEvents(fight);
	const old = load();
	transport.invalidateFightData();
	const current = load();
	requests[0].reply({ fightEvents: ['old'] });
	assert.equal((await old).success, false);
	const joining = load();
	assert.equal(requests.length, 2);
	requests[1].reply({ fightEvents: ['current'] });
	assert.deepEqual((await current).data, ['current']);
	assert.deepEqual((await joining).data, ['current']);
	assert.deepEqual((await load()).data, ['current']);
});

test('disconnect releases every pending track and late acknowledgements are ignored', async () => {
	const { transport, socket, requests } = setupTransport();
	const all = tracks.map(([, load]) => load(transport));
	socket.connected = false;
	socket.emit(socketEvents.SOCKET_DISCONNECTED);
	for (const result of await Promise.all(all)) assert.equal(result.success, false);
	assert.equal(socket.listenerCount(socketEvents.SOCKET_DISCONNECTED), 0);
	requests.forEach((request, index) => request.reply(tracks[index][2]));
	socket.connected = true;
	const retry = transport.requestFightEvents(fight);
	assert.equal(requests.length, tracks.length + 1);
	requests.at(-1).reply({ fightEvents: [1] });
	assert.deepEqual((await retry).data, [1]);
});

// Use the real Pinia watchers and socket transport. Each renderer receives
// its own clone of the IPC response, just as it does in Electron.
const settle = () => new Promise(resolve => setImmediate(resolve));
function setupWindows(t) {
	const { transport, requests, socket } = setupTransport();
	const messages = new EventEmitter();
	const calls = [];
	const windows = [];
	globalThis.store = { get: async () => ({}), set: async () => {} };
	globalThis.ipc = {
		on(channel, listener) {
			messages.on(channel, listener);
			return () => messages.off(channel, listener);
		},
		off(unsubscribe) { unsubscribe(); },
		async invoke(channel, input) {
			if (channel === ipcEvents.YOUTUBE_VIDEO_INFO_GET) return { byId: {} };
			calls.push({ channel, ...input });
			const notify = track => messages.emit(ipcEvents.WCL_TIMELINE_TRACK_UPDATED, {}, { ...input, track });
			switch (channel) {
				case ipcEvents.WCL_REQUEST_REPORT_DATA:
					return { success: true, data: structuredClone(report) };
				case ipcEvents.WCL_REQUEST_FIGHT_EVENTS:
					return structuredClone(await transport.requestFightEvents(input, () => notify('events')));
				case ipcEvents.WCL_REQUEST_FIGHT_COOLDOWNS:
					return structuredClone(await transport.requestFightCooldowns(input, () => notify('cooldowns')));
				case ipcEvents.WCL_REQUEST_FIGHT_BOSS_CASTS:
					return structuredClone(await transport.requestFightBossCasts(input));
				case ipcEvents.WCL_REQUEST_FIGHT_REPLAY:
					return structuredClone(await transport.requestFightReplay(input));
				default: throw new Error(channel);
			}
		},
	};
	t.after(() => {
		for (const view of windows) view.$dispose();
		socket.emit(socketEvents.SOCKET_DISCONNECTED);
		assert.equal(socket.listenerCount(socketEvents.SOCKET_DISCONNECTED), 0);
		delete globalThis.store;
		delete globalThis.ipc;
	});
	function open(pinia = createPinia()) {
		const view = useReviewsStore(pinia);
		windows.push(view);
		return view;
	}
	function reconnect() {
		transport.invalidateFightData();
		messages.emit(ipcEvents.SOCKET_WCL_READY_CALLBACK);
	}
	return { open, requests, calls, reconnect, transport };
}

test('a detached retry fixes only the failed track in both views without repeating the socket request', async t => {
	const { open, requests, calls } = setupWindows(t);
	const main = open();
	const child = open();
	for (const view of [main, child]) view.hydrateTimelineWindowContext(context);
	await nextTick();
	assert.equal(requests.length, 2);
	assert.equal(main.timelineLoading, true);
	requests[0].reply({ error: 'events failed' });
	requests[1].reply({ fightCooldownEvents: [{ timestamp: 1 }] });
	await settle();
	assert.equal(main.timelineError, 'events failed');
	assert.equal(child.getFightCooldownEvents.length, 1);
	child.retryPull(code, 3, 42);
	assert.equal(requests.length, 3);
	assert.equal(requests[2].key, 'WCL_REQUEST_FIGHT_EVENTS');
	requests[2].reply({ fightEvents: [{ timestamp: 2 }] });
	await settle();
	assert.equal(calls.length, 6);
	assert.equal(requests.length, 3);
	for (const view of [main, child]) {
		assert.equal(view.timelineError, null);
		assert.equal(view.timelineLoading, false);
		assert.equal(view.getFightEvents[0].timestamp, 2);
		assert.equal(isProxy(view.getFightEvents[0]), false);
	}
	assert.notEqual(child.getFightEvents, main.getFightEvents);
});

test('an unavailable cooldown track keeps events and uses the catalog from a successful comparison row', async t => {
	const { open, requests } = setupWindows(t);
	const view = open();
	view.hydrateTimelineWindowContext(context);
	await nextTick();
	const death = { type: 'death', timestamp: 2200 };
	requests[0].reply({ fightEvents: [death] });
	requests[1].reply({ error: 'catalog unavailable' });
	await settle();
	assert.deepEqual(view.getFightEvents, [death]);
	assert.deepEqual(view.getFightCooldownGroups, []);
	const catalog = [{ id: 'deaths', defaultEnabled: true }, { id: 'movement', defaultEnabled: true }];
	const comparison = view.loadPull(code, 4, 42);
	requests[2].reply({ fightEvents: [] });
	requests[3].reply({ cooldownGroups: catalog, fightCooldownEvents: [{ timestamp: 5500 }] });
	await comparison;
	assert.deepEqual(view.getFightCooldownGroups, catalog);
	assert.deepEqual(view.getFightCooldownEvents, []);
	assert.equal(view.timelineError, 'catalog unavailable');
	view.retryPull(code, 3, 42);
	assert.equal(requests.length, 5);
	assert.equal(requests[4].key, 'WCL_REQUEST_FIGHT_COOLDOWNS');
	requests[4].reply({ cooldownGroups: catalog, fightCooldownEvents: [] });
	await settle();
	assert.equal(view.timelineError, null);
	assert.deepEqual(view.getFightEvents, [death]);
});

test('a reconnect reloads the active tracks once, only the main window refreshes report metadata', async t => {
	const { open, requests, calls, reconnect } = setupWindows(t);
	const main = open();
	const child = open();
	await main.openCustomReport(code, 3);
	child.hydrateTimelineWindowContext(context);
	await settle();
	assert.equal(requests.length, 2);
	reconnect();
	await settle();
	assert.equal(calls.filter(call => call.channel === ipcEvents.WCL_REQUEST_REPORT_DATA).length, 2);
	assert.equal(requests.length, 4);
	requests[2].reply({ fightEvents: ['current'] });
	requests[3].reply({ fightCooldownEvents: [] });
	await settle();
	requests[0].reply({ fightEvents: ['stale'] });
	requests[1].reply({ error: 'old session' });
	child.hydrateTimelineWindowContext({ ...structuredClone(context), dataSnapshot: { fightEvents: ['stale'] } });
	await settle();
	assert.equal(calls.length, 10);
	for (const view of [main, child]) {
		assert.deepEqual(view.getFightEvents, ['current']);
		assert.equal(view.timelineError, null);
		assert.equal(view.timelineLoading, false);
	}
});

test('a live report dropping the selected fight makes no request for the removed pull', async t => {
	const { open, requests, calls } = setupWindows(t);
	const view = open();
	await view.openCustomReport(code, 3);
	await settle();
	requests[0].reply({ fightEvents: [] });
	requests[1].reply({ fightCooldownEvents: [] });
	await settle();
	view.setReportDetails({ ...report, fights: report.fights.slice(1) });
	await settle();
	assert.equal(view.selectedFightID, null);
	assert.equal(calls.length, 3);
	assert.equal(requests.length, 2);
});

test('a late response cannot update a different report with the same fight and encounter IDs', async t => {
	const { open, requests, calls } = setupWindows(t);
	const view = open();
	view.hydrateTimelineWindowContext(context);
	await nextTick();
	const other = 'FEDCBA0987654321';
	view.hydrateTimelineWindowContext({ ...context, reportCode: other, reportDetails: { ...report, code: other } });
	await nextTick();
	requests[2].reply({ fightEvents: ['other'] });
	requests[3].reply({ fightCooldownEvents: [] });
	await settle();
	requests[0].reply({ fightEvents: ['old'] });
	requests[1].reply({ error: 'old failure' });
	await settle();
	assert.equal(view.getFightEventsFor(code, 3), undefined);
	assert.equal(view.timelineError, null);
	assert.deepEqual(view.getFightEvents, ['other']);
	assert.equal(calls.length, 4);
});

test('leaving a pull releases its visible rows, returning reads Electron without another socket request', async t => {
	const { open, requests, calls } = setupWindows(t);
	const view = open();
	view.hydrateTimelineWindowContext(context);
	await nextTick();
	requests[0].reply({ fightEvents: [{ timestamp: 2200 }] });
	requests[1].reply({ fightCooldownEvents: [] });
	await settle();
	view.hydrateTimelineWindowContext({ ...context, fightID: 4 });
	await nextTick();
	assert.equal(view.getFightEventsFor(code, 3), undefined);
	assert.equal(view.getFightCooldownsFor(code, 3), undefined);
	view.hydrateTimelineWindowContext(context);
	await settle();
	assert.equal(calls.length, 6);
	assert.equal(requests.length, 4);
	assert.deepEqual(view.getFightEvents, [{ timestamp: 2200 }]);
	requests[2].reply({ fightEvents: [] });
	requests[3].reply({ fightCooldownEvents: [] });
	await settle();
	assert.equal(view.getFightEventsFor(code, 4), undefined);
});

// Run the actual setup, watchers and component lifecycles without a DOM.
async function mountReviewComponent(name, pinia, props = {}) {
	const { default: component } = await vite.ssrLoadModule(`/renderer/components/${name}.vue`);
	const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} });
	let controls;
	const app = renderer.createApp({
		setup() {
			controls = component.setup(props, { expose() {}, emit() {} });
			return () => null;
		},
	});
	app.use(pinia);
	app.provide(ssrContextKey, {});
	if (name === 'ReviewReplay') {
		const { reviewTimelinePlaybackKey } = await vite.ssrLoadModule('/renderer/composables/useReviewTimelinePlayback.ts');
		app.provide(reviewTimelinePlaybackKey, { cursorPercent: ref(0), playing: ref(false), hasRecording: ref(false) });
	}
	app.mount({});
	await settle();
	return { controls, app };
}

async function mountTimeline(t, props, preferences = {}, sync = new EventEmitter()) {
	const { open } = setupWindows(t);
	globalThis.store = {
		get: async key => preferences[key],
		set: async (key, value) => { preferences[key] = value; },
		onSync(key, callback) {
			sync.on(key, callback);
			return () => sync.off(key, callback);
		},
	};
	const pinia = createPinia();
	open(pinia);
	globalThis.window = {
		innerHeight: 900, addEventListener() {}, removeEventListener() {}, requestAnimationFrame() {}, cancelAnimationFrame() {},
	};
	const { app, controls } = await mountReviewComponent('ReviewCooldownTimeline', pinia, props);
	t.after(() => { app.unmount(); delete globalThis.window; });
	return controls;
}

const groups = [{ id: 'movement', defaultEnabled: true }, { id: 'raid_cd', defaultEnabled: true }];
function cast(spellID, group, actor, defaultEnabled = true) {
	return {
		timestamp: 2500, source: { id: actor, name: 'Player ' + actor },
		cooldown: { spellID, groups: [group], primaryGroup: group, defaultEnabled },
	};
}

test('the compact cast count follows the current raid even while comparing one player or closing comparison', async t => {
	const events = [cast(1, 'movement', 21), cast(2, 'raid_cd', 22), cast(3, 'raid_cd', 22, false)];
	const timeline = await mountTimeline(t, {
		groups, events, fightEvents: [], phases: [], fightStartTime: 2000, fightDuration: 1100, viewMode: 'fight',
	});
	assert.equal(timeline.visibleCooldownCount.value, 2);
	timeline.toggleSpell(2);
	assert.equal(timeline.visibleCooldownCount.value, 1);
	timeline.timelineViewMode.value = 'comparison';
	timeline.comparisonSpellEvents.value = [events[0], cast(4, 'movement', 21)];
	assert.deepEqual(timeline.spellOptions.value.map(o => o.spellID), [1, 4]);
	assert.equal(timeline.visibleCooldownCount.value, 1);
	timeline.comparisonSpellEvents.value = [];
	assert.equal(timeline.visibleCooldownCount.value, 1);
	timeline.showAllSpells();
	assert.equal(timeline.visibleCooldownCount.value, 3);
});

test('after Show all, hiding a spell keeps other players and later pulls visible', async t => {
	const events = [cast(1, 'movement', 21), cast(2, 'raid_cd', 22), cast(3, 'raid_cd', 21, false)];
	const preferences = {};
	const timeline = await mountTimeline(t, {
		groups, events, fightEvents: [], phases: [], fightStartTime: 2000, fightDuration: 1100, viewMode: 'comparison',
	}, preferences);
	timeline.comparisonSpellEvents.value = [events[0]];
	timeline.showAllSpells();
	timeline.toggleSpell(1);
	assert.deepEqual(preferences.reviewCooldownTimelineSpellFilters.disabledSpellIDs, [1]);
	assert.equal(timeline.visibleCooldownCount.value, 2);
	timeline.comparisonSpellEvents.value = [events[0], events[2]];
	assert.equal(timeline.visibleSpellCount.value, 1);
	timeline.toggleSpell(1);
	assert.equal(timeline.visibleCooldownCount.value, 3);
	timeline.toggleSpell(3);
	assert.equal(timeline.visibleCooldownCount.value, 2);
	timeline.showAllSpells();
	assert.equal(timeline.visibleCooldownCount.value, 3);
});

test('existing explicit spell lists stay opt-in until the user restores defaults or shows all', async t => {
	const events = [cast(1, 'movement', 21), cast(2, 'raid_cd', 22), cast(3, 'movement', 21, false)];
	const timeline = await mountTimeline(t, {
		groups, events, fightEvents: [], phases: [], fightStartTime: 2000, fightDuration: 1100, viewMode: 'fight',
	}, { reviewCooldownTimelineSpellFilters: { mode: 'custom', enabledSpellIDs: [3] } });
	assert.deepEqual(timeline.visibleCooldownEvents.value, [events[2]]);
	timeline.toggleSpell(2);
	assert.deepEqual(timeline.visibleCooldownEvents.value, events.slice(1));
	timeline.restoreDefaultSpells();
	assert.deepEqual(timeline.visibleCooldownEvents.value, events.slice(0, 2));
});

test('the Spells category survives an empty loading catalog and falls back when unavailable', async t => {
	const props = reactive({
		groups, events: [cast(1, 'movement', 21)], fightEvents: [], phases: [],
		fightStartTime: 2000, fightDuration: 1100, viewMode: 'fight',
	});
	const timeline = await mountTimeline(t, props);
	timeline.selectedSpellFilterGroupID.value = 'movement';
	props.groups = [];
	props.events = [];
	await nextTick();
	props.groups = groups;
	props.events = [cast(2, 'raid_cd', 21), cast(3, 'movement', 21)];
	await nextTick();
	assert.deepEqual(timeline.filteredSpellOptions.value.map(o => o.spellID), [3]);
	props.groups = [groups[1]];
	await nextTick();
	assert.equal(timeline.activeSpellFilterGroupID.value, 'all');
	props.groups = groups;
	props.events = [cast(2, 'raid_cd', 21)];
	await nextTick();
	assert.equal(timeline.activeSpellFilterGroupID.value, 'all');
	props.events = [cast(3, 'movement', 21)];
	assert.equal(timeline.activeSpellFilterGroupID.value, 'movement');
	timeline.selectedSpellFilterGroupID.value = 'all';
	props.events = [cast(4, 'movement', 21)];
	assert.equal(timeline.activeSpellFilterGroupID.value, 'all');
});

test('the compact count respects the pull boundaries, opt-ins and external cooldowns on two lanes', async t => {
	const external = { ...cast(1, 'externals', 21), target: { id: 22, name: 'Player 22' } };
	const events = [external, cast(2, 'movement', 22, false), { ...external, timestamp: 1999 }, { ...external, timestamp: 3101 }];
	const timeline = await mountTimeline(t, {
		groups: [...groups, { id: 'externals', defaultEnabled: true }], events,
		fightEvents: [], phases: [], fightStartTime: 2000, fightDuration: 1100, viewMode: 'fight',
	});
	assert.equal(timeline.lanes.value.length, 2);
	assert.equal(timeline.visibleCooldownCount.value, 1);
	timeline.toggleSpell(2);
	assert.equal(timeline.visibleCooldownCount.value, 2);
	timeline.toggleGroup('movement');
	assert.equal(timeline.visibleCooldownCount.value, 1);
	timeline.toggleGroup('externals');
	assert.equal(timeline.visibleCooldownCount.value, 0);
});

test('opening comparison without saved filters uses catalog defaults without writing settings', async t => {
	const settings = {};
	const events = [cast(1, 'movement', 21), cast(2, 'raid_cd', 22), cast(3, 'raid_cd', 22, false)];
	const timeline = await mountTimeline(t, {
		groups, events, fightEvents: [], phases: [], fightStartTime: 2000, fightDuration: 1100, viewMode: 'comparison',
	}, settings);
	assert.equal(timeline.visibleCooldownCount.value, 2);
	timeline.comparisonSpellEvents.value = events;
	assert.equal(timeline.visibleSpellCount.value, 2);
	assert.equal(settings.reviewCooldownTimelineSpellFilters, undefined);
	timeline.toggleSpell(2);
	assert.deepEqual(settings.reviewCooldownTimelineSpellFilters.disabledSpellIDs, [2]);
});

test('the shipped unversioned all setting follows catalog defaults until an explicit Show all', async t => {
	const settings = { reviewCooldownTimelineSpellFilters: { mode: 'all', enabledSpellIDs: [] } };
	const events = [cast(1, 'movement', 21), cast(2, 'raid_cd', 22, false)];
	const timeline = await mountTimeline(t, {
		groups, events, fightEvents: [], phases: [], fightStartTime: 2000, fightDuration: 1100, viewMode: 'fight',
	}, settings);
	assert.equal(timeline.visibleCooldownCount.value, 1);
	timeline.showAllSpells();
	assert.equal(timeline.visibleCooldownCount.value, 2);
	assert.equal(settings.reviewCooldownTimelineSpellFilters.policyVersion, 1);
});

test('the main timeline keeps group and spell changes made while detached without writing them back', async t => {
	const sync = new EventEmitter();
	const props = reactive({
		groups, events: [cast(1, 'movement', 21), cast(2, 'raid_cd', 22)], fightEvents: [], phases: [],
		fightStartTime: 2000, fightDuration: 1100, viewMode: 'fight', compactOnly: false,
	});
	const timeline = await mountTimeline(t, props, {}, sync);
	const update = t.mock.method(globalThis.store, 'set');
	assert.equal(timeline.visibleCooldownCount.value, 2);
	props.compactOnly = true;
	await nextTick();
	sync.emit('reviewCooldownTimelineGroupFilters', { knownGroupIDs: ['movement', 'raid_cd'], enabledGroupIDs: ['movement'] });
	assert.equal(timeline.visibleCooldownCount.value, 1);
	sync.emit('reviewCooldownTimelineSpellFilters', { mode: 'default-custom', disabledSpellIDs: [1], enabledSpellIDs: [] });
	props.compactOnly = false;
	await settle();
	assert.equal(timeline.visibleCooldownCount.value, 0);
	assert.equal(update.mock.callCount(), 0);
	assert.deepEqual(sync.eventNames(), []);
});

async function setupReplay(t) {
	const { open, requests, calls, reconnect, transport } = setupWindows(t);
	const pinia = createPinia();
	const view = open(pinia);
	view.hydrateTimelineWindowContext(context);
	await nextTick();
	requests[0].reply({ fightEvents: [] });
	requests[1].reply({ fightCooldownEvents: [] });
	await settle();
	return {
		view, reconnect, transport,
		mount: () => mountReviewComponent('ReviewReplay', pinia),
		reads: () => calls.filter(call => call.channel === ipcEvents.WCL_REQUEST_FIGHT_REPLAY),
		replays: () => requests.filter(request => request.key === 'WCL_REQUEST_FIGHT_REPLAY'),
	};
}

test('Replay keeps partial data through a failed refresh and drops late data when switching pulls', async t => {
	const { mount, view, replays, reconnect } = await setupReplay(t);
	const { controls, app } = await mount();
	replays()[0].reply({ replayData: { ...replayData, enrichmentComplete: false } });
	await settle();
	const refresh = controls.loadReplay(true);
	assert.equal(controls.replay.value.enrichmentComplete, false);
	assert.equal(controls.loading.value, true);
	replays()[1].reply({ error: 'refresh failed' });
	await refresh;
	assert.equal(controls.error.value, 'refresh failed');
	assert.equal(controls.replay.value.enrichmentComplete, false);
	assert.equal(controls.loading.value, false);
	const retry = controls.loadReplay();
	view.hydrateTimelineWindowContext({ ...context, fightID: 4 });
	await nextTick();
	replays()[2].reply({ replayData });
	await retry;
	assert.equal(controls.replay.value, undefined);
	replays()[3].reply({ replayData: { ...replayData, duration: 4000 } });
	await settle();
	assert.equal(controls.replay.value.duration, 4000);
	app.unmount();
	reconnect();
	await settle();
	assert.equal(replays().length, 4);
});

test('reopening Replay during a read joins it locally and a reconnect replaces the pending read', async t => {
	const { mount, reads, replays, reconnect } = await setupReplay(t);
	const first = await mount();
	first.app.unmount();
	const { controls, app } = await mount();
	assert.equal(reads().length, 1);
	assert.equal(controls.loading.value, true);
	reconnect();
	await settle();
	assert.equal(replays().length, 2);
	replays()[1].reply({ replayData: { ...replayData, duration: 5000 } });
	await settle();
	replays()[0].reply({ error: 'old connection' });
	await settle();
	assert.equal(controls.replay.value.duration, 5000);
	assert.equal(controls.error.value, undefined);
	app.unmount();
});

test('reopening Replay reuses the selected map but picks up a reload in the other window', async t => {
	const { mount, reads, replays, transport } = await setupReplay(t);
	const first = await mount();
	replays()[0].reply({ replayData });
	await settle();
	const data = first.controls.replay.value;
	assert.equal(isProxy(data), false);
	first.app.unmount();
	const warm = await mount();
	await settle();
	assert.ok(reads()[1].knownResultID);
	assert.equal(warm.controls.replay.value, data);
	assert.equal(replays().length, 1);
	warm.app.unmount();
	const other = transport.requestFightReplay({ ...fight, force: true });
	replays()[1].reply({ replayData: { ...replayData, duration: 8000 } });
	await other;
	const reopened = await mount();
	await settle();
	assert.equal(reopened.controls.replay.value.duration, 8000);
	assert.equal(replays().length, 2);
	reopened.app.unmount();
});

async function mountComparison(t, {
	roster = () => [21], initialEvents = { fightEvents: [] }, preferences = {}, beforeMount, props = {},
} = {}) {
	const { open, requests, calls, reconnect } = setupWindows(t);
	const pinia = createPinia();
	const view = open(pinia);
	const details = {
		...report, phases: [], masterData: { actors: [{ id: 21, name: 'A' }, { id: 22, name: 'B' }] },
		fights: Array.from({ length: 20 }, (_, i) => ({
			id: 20 - i, encounterID: 42, difficulty: 16, friendlyPlayers: roster(20 - i),
			startTime: (20 - i) * 2000, endTime: (20 - i) * 2000 + 1000,
		})),
	};
	view.hydrateTimelineWindowContext({ ...context, reportDetails: details, fightID: 20 });
	await nextTick();
	requests[0].reply(initialEvents);
	requests[1].reply({ fightCooldownEvents: [] });
	await settle();
	globalThis.store.get = async name => preferences[name];
	globalThis.store.set = async (name, value) => { preferences[name] = structuredClone(value); };
	beforeMount?.();

	globalThis.window = { addEventListener() {}, removeEventListener() {} };
	t.after(() => { delete globalThis.window; });
	const mount = () => mountReviewComponent('ReviewCooldownComparison', pinia, {
		enabledGroupIds: [], isSpellEnabled: () => true, ...props,
	});
	const eventIDs = () => requests.filter(r => r.key === 'WCL_REQUEST_FIGHT_EVENTS').map(r => r.payload.fightID);
	let answered = 2;
	async function answerBatch() {
		while (answered < requests.length) requests[answered++].reply({ fightEvents: [], fightCooldownEvents: [], bossCastData });
		await settle();
	}
	return { ...await mount(), mount, details, view, calls, eventIDs, answerBatch, reconnect, requests };
}

test('entering comparison retries a failed active pull without re-fetching its healthy track', async t => {
	const { requests, view, eventIDs, answerBatch, app } = await mountComparison(t, {
		initialEvents: { error: 'unavailable' },
	});
	assert.deepEqual(eventIDs(), [20, 20, 19, 18, 17]);
	assert.equal(requests.filter(r => r.key === 'WCL_REQUEST_FIGHT_COOLDOWNS' && r.payload.fightID === 20).length, 1);
	await answerBatch();
	assert.equal(view.timelineError, null);
	assert.deepEqual(view.getFightEvents, []);
	app.unmount();
});

test('comparison updates the affected row and keeps filtered spells available in the picker', async t => {
	const enabled = ref(true);
	const { controls, requests, app } = await mountComparison(t, {
		props: { enabledGroupIds: ['movement'], isSpellEnabled: () => enabled.value },
	});
	const row = id => controls.rows.value.find(row => row.fight.id === id);
	const received = row(20);
	assert.equal(row(19).loading, true);
	const cooldown = { ...cast(1, 'movement', 21), timestamp: 38_100 };
	const nextPull = requests.filter(r => r.payload.fightID === 19);
	for (const request of nextPull) request.reply({ fightEvents: [], fightCooldownEvents: [cooldown] });
	await settle();
	assert.equal(row(20), received);
	assert.equal(row(19).loading, false);
	assert.equal(row(19).cooldowns.length, 1);
	enabled.value = false;
	assert.equal(row(19).cooldowns.length, 0);
	assert.deepEqual(controls.comparisonSpellEvents.value, [cooldown]);
	enabled.value = true;
	assert.equal(row(19).cooldowns.length, 1);
	app.unmount();
});

test('entering comparison revalidates the current pull after expiry and preserves its data while loading', async t => {
	let now = 0;
	t.mock.method(Date, 'now', () => now);
	const { view, eventIDs, answerBatch, app } = await mountComparison(t, {
		initialEvents: { fightEvents: [{ type: 'death', timestamp: 40_400 }] },
		beforeMount: () => { now += 1_800_000; },
	});
	assert.deepEqual(eventIDs(), [20, 20, 19, 18, 17]);
	assert.equal(view.getFightEvents.length, 1);
	await answerBatch();
	assert.equal(view.getFightEvents.length, 0);
	app.unmount();
});

test('switching to a different roster starts its pulls before the previous player replies', async t => {
	const { controls, view, eventIDs, answerBatch, app } = await mountComparison(t, {
		roster: id => id > 10 ? [21] : [22],
	});
	controls.selectPlayer(22);
	await nextTick();
	assert.deepEqual(eventIDs(), [20, 19, 18, 17, 10, 9, 8]);
	await answerBatch();
	assert.deepEqual(eventIDs().slice(7), [7, 6, 5]);
	assert.equal(view.getFightEventsFor(code, 19), undefined);
	assert.deepEqual(view.getFightEventsFor(code, 10).data, []);
	app.unmount();
});

test('only pending pulls still relevant to the next player count towards the three workers', async t => {
	const { controls, eventIDs, answerBatch, app } = await mountComparison(t, {
		roster: id => id === 18 ? [21, 22] : id > 10 ? [21] : [22],
	});
	controls.selectPlayer(22);
	await nextTick();
	assert.deepEqual(eventIDs(), [20, 19, 18, 17, 10, 9]);
	await answerBatch();
	assert.deepEqual(eventIDs().slice(6), [8, 7, 6]);
	app.unmount();
});

test('comparison adds only new rows while scrolling and drops queued work on unmount', async t => {
	const { controls, details, view, calls, eventIDs, answerBatch, app } = await mountComparison(t);
	assert.deepEqual(eventIDs(), [20, 19, 18, 17]);
	controls.visiblePullLimit.value = 16;
	await nextTick();
	assert.deepEqual(eventIDs(), [20, 19, 18, 17]);
	for (let i = 0; i < 5; i++) await answerBatch();
	assert.deepEqual(eventIDs(), details.fights.slice(0, 16).map(fight => fight.id));
	const reads = calls.filter(call => call.channel === ipcEvents.WCL_REQUEST_FIGHT_EVENTS);
	assert.deepEqual(reads.map(read => read.fightID), [20, ...eventIDs()]);
	assert.ok(reads[1].knownResultID);
	assert.equal(calls.filter(call => call.channel === ipcEvents.WCL_REQUEST_FIGHT_BOSS_CASTS).length, 1);
	controls.visiblePullLimit.value = 20;
	await nextTick();
	app.unmount();
	await answerBatch();
	assert.equal(eventIDs().length, 19);
	assert.deepEqual(view.getFightEventsFor(code, 20).data, []);
	for (const id of eventIDs().slice(1)) {
		assert.equal(view.getFightEventsFor(code, id), undefined);
		assert.equal(view.getFightCooldownsFor(code, id), undefined);
	}
});

test('selecting a loading comparison row shares its request and releases the rows outside the new range', async t => {
	const { details, view, app, requests, calls, answerBatch } = await mountComparison(t);
	view.hydrateTimelineWindowContext({ ...context, reportDetails: details, fightID: 18 });
	await settle();
	assert.equal(view.timelineLoading, true);
	assert.equal(calls.filter(call => call.channel === ipcEvents.WCL_REQUEST_FIGHT_EVENTS && call.fightID === 18).length, 1);
	assert.equal(view.getFightEventsFor(code, 20), undefined);
	assert.equal(view.getFightEventsFor(code, 19), undefined);
	await answerBatch();
	assert.equal(view.timelineLoading, false);
	assert.deepEqual(view.getFightEvents, []);
	for (let i = 0; i < 3; i++) await answerBatch();
	const fights = requests.filter(r => r.key === 'WCL_REQUEST_FIGHT_EVENTS').map(r => r.payload.fightID);
	assert.deepEqual(fights, [20, 19, 18, 17, 16, 15, 14, 13, 12, 11]);
	app.unmount();
	assert.deepEqual(view.getFightEventsFor(code, 18).data, []);
	assert.equal(view.getFightEventsFor(code, 17), undefined);
});

test('jumping to a pending row after Load all does not start another row outside the new range', async t => {
	const { details, controls, view, eventIDs, app, requests } = await mountComparison(t);
	controls.visiblePullLimit.value = 20;
	await nextTick();
	let answered = 2;
	for (let batch = 0; batch < 4; batch++) {
		while (answered < requests.length) {
			const request = requests[answered++];
			if (request.payload.fightID !== 19) request.reply({ fightEvents: [], fightCooldownEvents: [], bossCastData });
		}
		await settle();
	}
	const before = eventIDs();
	assert.equal(before.at(-1), 9);
	view.hydrateTimelineWindowContext({ ...context, reportDetails: details, fightID: 19 });
	await settle();
	assert.equal(controls.selectedPulls.value.length, 8);
	assert.deepEqual(eventIDs(), before);
	app.unmount();
});

test('switching encounters releases the comparison roster before scheduling more pulls', async t => {
	const { details, view, app, eventIDs, answerBatch } = await mountComparison(t);
	view.hydrateTimelineWindowContext({
		...context,
		reportDetails: { ...details, fights: details.fights.map(fight => fight.id <= 8 ? { ...fight, encounterID: 90 } : fight) },
		fightID: 8,
	});
	await settle();
	assert.deepEqual(eventIDs(), [20, 19, 18, 17, 8, 7, 6, 5]);
	await answerBatch();
	assert.deepEqual(eventIDs().slice(8), [4, 3, 2]);
	app.unmount();
});

test('a pull change resolves the player before loading rows for an absent player', async t => {
	const { controls, details, view, eventIDs, app } = await mountComparison(t, {
		roster: id => id >= 17 ? [21, 22] : id % 2 ? [21] : [22],
	});
	assert.equal(controls.selectedPlayerID.value, 21);
	view.hydrateTimelineWindowContext({ ...context, reportDetails: details, fightID: 14 });
	await settle();
	assert.equal(controls.selectedPlayerID.value, 22);
	assert.deepEqual(eventIDs(), [20, 19, 18, 17, 14, 12, 10, 8]);
	view.hydrateTimelineWindowContext({ ...context, reportDetails: details, fightID: 18 });
	await settle();
	assert.equal(controls.selectedPlayerID.value, 22);
	app.unmount();
});

test('a deliberate player choice outside the active roster survives a report details refresh', async t => {
	const { controls, details, view, eventIDs, app } = await mountComparison(t, {
		roster: id => id > 10 ? [21] : [22],
	});
	controls.selectPlayer(22);
	await settle();
	const before = eventIDs();
	view.hydrateTimelineWindowContext({ ...context, reportDetails: structuredClone(details), fightID: 20 });
	await settle();
	assert.equal(controls.selectedPlayerID.value, 22);
	assert.deepEqual(eventIDs(), before);
	app.unmount();
});

test('reopening comparison restores a deliberate choice from an earlier pull until the active pull changes', async t => {
	const { mount, view, details, eventIDs, controls, app } = await mountComparison(t, {
		roster: id => id > 10 ? [21] : [22],
	});
	controls.selectPlayer(22);
	await settle();
	app.unmount();

	const reopened = await mount();
	assert.equal(reopened.controls.selectedPlayerID.value, 22);
	assert.deepEqual(eventIDs(), [20, 19, 18, 17, 10, 9, 8]);
	view.hydrateTimelineWindowContext({ ...context, reportDetails: details, fightID: 19 });
	await settle();
	assert.equal(reopened.controls.selectedPlayerID.value, 21);
	reopened.app.unmount();
});

test('older saved player IDs are honored only in their report and on a matching roster', async t => {
	const { controls, details, view, app, eventIDs, mount, answerBatch } = await mountComparison(t, {
		roster: id => id === 20 || id === 10 ? [21, 22] : id % 2 ? [21] : [22],
		preferences: { reviewCooldownComparisonPlayerSelections: { [`${code}:42:16`]: 22 } },
	});
	assert.equal(controls.selectedPlayerID.value, 22);
	assert.deepEqual(eventIDs(), [20, 18, 16, 14]);
	await answerBatch();
	await answerBatch();
	const anotherBoss = { ...details, fights: details.fights.map(fight => ({ ...fight, encounterID: 77 })) };
	view.hydrateTimelineWindowContext({ ...context, reportDetails: anotherBoss, fightID: 10 });
	await nextTick();
	await answerBatch();
	assert.equal(controls.selectedPlayerID.value, 22);
	app.unmount();
	const reopened = await mount();
	assert.equal(reopened.controls.selectedPlayerID.value, 22);
	const other = 'FEDCBA0987654321';
	view.hydrateTimelineWindowContext({ reportCode: other, reportDetails: { ...details, code: other }, fightID: 20 });
	await settle();
	assert.equal(reopened.controls.selectedPlayerID.value, 21);
	reopened.app.unmount();
});

test('a raid name opens only that player even when the saved player is absent', async t => {
	const preferences = { reviewCooldownComparisonPlayerSelections: { [`${code}:42:16`]: 23 } };
	let writes;
	const { controls, eventIDs, app } = await mountComparison(t, {
		roster: id => id === 20 ? [21, 22] : id % 2 ? [21] : [22],
		props: { initialPlayer: { actorID: 22, name: 'B' } },
		preferences,
		beforeMount() { writes = t.mock.method(globalThis.store, 'set'); },
	});
	assert.equal(controls.selectedPlayerID.value, 22);
	assert.deepEqual(eventIDs(), [20, 18, 16, 14]);
	assert.equal(writes.mock.callCount(), 1);
	assert.deepEqual(preferences.reviewCooldownComparisonPlayerSelections[`${code}:42:16`], { playerID: 22, fightID: 20 });
	app.unmount();
});

test('a slow preference read cannot carry a raid click into another report with the same actor ID', async t => {
	let resolveSelection;
	const { controls, details, view, app } = await mountComparison(t, {
		roster: () => [21, 22],
		props: { initialPlayer: { actorID: 22, name: 'B' } },
		beforeMount() {
			globalThis.store.get = async name => name === 'reviewCooldownComparisonPlayerSelections'
				? new Promise(resolve => { resolveSelection = resolve; })
				: undefined;
		},
	});
	assert.equal(controls.selectedPlayerID.value, 22);
	const other = 'FEDCBA0987654321';
	view.hydrateTimelineWindowContext({
		reportCode: other, reportDetails: { ...details, code: other }, fightID: 19,
	});
	await nextTick();
	resolveSelection({});
	await settle();
	assert.equal(controls.selectedPlayerID.value, 21);
	app.unmount();
});

test('when selecting a different report, old comparison rows stay out of the new report', async t => {
	const { details, view, app, requests, answerBatch } = await mountComparison(t);
	const other = 'FEDCBA0987654321';
	view.hydrateTimelineWindowContext({
		...context, reportCode: other, reportDetails: { ...details, code: other }, fightID: 8,
	});
	await settle();
	const ids = () => requests
		.filter(request => request.key === 'WCL_REQUEST_FIGHT_EVENTS' && request.payload.reportCode === other)
		.map(request => request.payload.fightID);
	assert.deepEqual(ids(), [8, 7, 6, 5]);
	await answerBatch();
	assert.deepEqual(ids(), [8, 7, 6, 5, 4, 3, 2]);
	assert.equal(view.getFightEventsFor(code, 19), undefined);
	app.unmount();
});

test('neither a delayed reply nor a rejected IPC from the old session can fail a queued row', async t => {
	let rejectCooldowns;
	const { view, app, requests, answerBatch, reconnect } = await mountComparison(t, {
		beforeMount() {
			const invoke = globalThis.ipc.invoke;
			globalThis.ipc.invoke = (channel, input) => {
				if (channel === ipcEvents.WCL_REQUEST_FIGHT_COOLDOWNS && input.fightID === 16 && !rejectCooldowns) {
					return new Promise((_, reject) => { rejectCooldowns = reject; });
				}
				return invoke(channel, input);
			};
		},
	});
	await answerBatch();
	const delayed = requests.find(r => r.key === 'WCL_REQUEST_FIGHT_EVENTS' && r.payload.fightID === 16);
	reconnect();
	await nextTick();
	delayed.reply({ fightEvents: ['old'] });
	rejectCooldowns(new Error('IPC failure from the previous connection'));
	await settle();
	const queued = view.getFightEventsFor(code, 16);
	assert.equal(queued.error, undefined);
	assert.equal(queued.data, undefined);
	assert.equal(view.getFightCooldownsFor(code, 16).error, undefined);
	await answerBatch();
	await answerBatch();
	assert.deepEqual(view.getFightEventsFor(code, 16).data, []);
	assert.deepEqual(view.getFightCooldownsFor(code, 16).data.fightCooldownEvents, []);
	app.unmount();
});

test('comparison refreshes visible pulls immediately when WCL becomes ready before old replies arrive', async t => {
	const { controls, view, app, reconnect, requests, eventIDs, answerBatch } = await mountComparison(t);
	controls.visiblePullLimit.value = 12;
	await nextTick();
	// One old event request stays on the wire while the new session loads.
	const delayed = requests.find(r => r.key === 'WCL_REQUEST_FIGHT_EVENTS' && r.payload.fightID === 19);
	for (const request of requests.slice(2)) {
		if (request !== delayed) request.reply({ fightEvents: [], fightCooldownEvents: [], bossCastData });
	}
	reconnect();
	await settle();
	assert.deepEqual(eventIDs(), [20, 19, 18, 17, 20, 19, 18, 17]);
	for (let i = 0; i < 5; i++) await answerBatch();
	assert.deepEqual(eventIDs().slice(4), Array.from({ length: 12 }, (_, i) => 20 - i));
	assert.equal(requests.filter(r => r.key === 'WCL_REQUEST_FIGHT_BOSS_CASTS').length, 2);
	for (const id of eventIDs()) {
		assert.deepEqual(view.getFightEventsFor(code, id).data, []);
		assert.equal(view.getFightCooldownsFor(code, id).error, undefined);
	}
	app.unmount();
});
