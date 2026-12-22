import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createPinia } from 'pinia';
import { createRenderer, createSSRApp, nextTick, ref } from 'vue';
import { renderToString } from 'vue/server-renderer';

// Run the real Vue watchers and SFCs without booting Electron or contacting WCL.
const appDir = fileURLToPath(new URL('../app/', import.meta.url));
const vite = await createServer({
	configFile: false,
	root: appDir,
	resolve: { alias: { '@': appDir } },
	ssr: { noExternal: ['electron-log'] },
	plugins: [vue(), {
		name: 'test-log',
		enforce: 'pre',
		resolveId(id) {
			if (id === 'electron-log/renderer') return '\0test-log';
		},
		load(id) {
			if (id === '\0test-log') return 'export default { info() {}, debug() {}, warn() {}, error() {} }';
		},
	}],
	server: { middlewareMode: true, hmr: false, ws: false, watch: null },
	optimizeDeps: { noDiscovery: true },
});
after(() => vite.close());
const { useReviewsStore } = await vite.ssrLoadModule('/renderer/store/ReviewsStore.ts');
const { useReviewPlaybackCoordinator } = await vite.ssrLoadModule('/renderer/composables/useReviewPlaybackCoordinator.ts');
const { useReviewPlayerHotkeys } = await vite.ssrLoadModule('/renderer/composables/useReviewPlayerHotkeys.ts');
const { IPC_EVENTS } = await vite.ssrLoadModule('/events.ts');

const report = {
	code: 'CUSTOM', startTime: 1_000_000, endTime: 3_000_000,
	fights: [
		{ id: 3, startTime: 600_000, endTime: 850_000 },
		{ id: 4, startTime: 1_200_000, endTime: 1_540_000 },
		{ id: 5, startTime: 1_800_000, endTime: 1_810_000 },
		{ id: 6, startTime: 300_000, endTime: 500_000 },
	],
};
const first = { id: 'first', startTime: 1_000_000, duration: 900_000 };
const late = { id: 'late', startTime: 1_700_000, duration: 2_000_000 };
const older = { id: 'older', startTime: 1, duration: 300_000 };
const videos = { byId: { first, late, older } };

async function settle() {
	await nextTick();
	await nextTick();
	await nextTick();
}

async function setup(t, videoInfo = videos) {
	const calls = [];
	const timers = new Map();
	let nextID = 0;
	globalThis.store = { get: async () => ({}), set: async () => {} };
	globalThis.document = { addEventListener() {}, removeEventListener() {}, visibilityState: 'visible' };
	globalThis.window = {
		addEventListener() {}, removeEventListener() {}, setInterval() { return 1; }, clearInterval() {},
		setTimeout(fn, delay) {
			timers.set(++nextID, { fn, delay });
			return nextID;
		},
		clearTimeout(id) { timers.delete(id); },
	};
	globalThis.ipc = {
		on() {}, off() {},
		async invoke(channel) {
			if (channel === IPC_EVENTS.YOUTUBE_VIDEO_INFO_GET) return videoInfo;
			if (channel === IPC_EVENTS.WCL_REQUEST_REPORT_DATA) return { success: true, data: report };
			return { success: true, data: [] };
		},
	};

	const store = useReviewsStore(createPinia());
	store.youtubeVideoInfo = videoInfo;
	store.setSelectedVideoInfo(videoInfo.byId.first);
	const currentVideoTime = ref(40);
	const player = ref({
		id: first.id, getVideoId() { return this.id; },
		play() { calls.push('play'); }, stop() { calls.push('stop'); }, getState: () => 'paused',
		getDuration: () => 2000, getPlaybackRate: () => 1,
		getCurrentTime: () => currentVideoTime.value,
	});
	const playerPlaying = ref(false);
	const noop = () => {};
	let playback, hotkeys;
	const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} });
	const app = renderer.createApp({
		setup() {
			playback = useReviewPlaybackCoordinator({
				videoContainer: ref({ getBoundingClientRect: () => ({}) }),
				playerStateRevision: ref(0), playerSeekRevision: ref(0),
				reviewsStore: store, player, playerLoaded: ref(true), playerPlaying, currentVideoTime,
				dispatchYoutubePlayerSeek(time) { calls.push(['seek', time]); currentVideoTime.value = time; },
				dispatchYoutubePlayerLoad(id, play, time) {
					calls.push(['load', id, play, time]);
					player.value.id = id;
					currentVideoTime.value = time;
				},
				clearQueuedSeek: () => hotkeys.clearQueuedSeek(), resetPlayerOverlay: noop,
				keepControlsVisible: noop, revealControls: noop,
			});
			hotkeys = useReviewPlayerHotkeys({
				player, isPlaying: playerPlaying, hasSelectedVideo: () => true, revealControls: noop,
				dispatchFrameSeek: playback.dispatchPlayerSeek,
				cancelActiveSeek: playback.cancelActiveSeek,
				cancelSynchronizedSeek: playback.cancelPendingSynchronizedSeek,
				requestQueuedSeek: time => playback.requestVideoTimeSeek(time, 'hotkey', false),
			});
			return () => null;
		},
	});
	t.after(() => {
		app.unmount();
		delete globalThis.store;
		delete globalThis.window;
		delete globalThis.document;
		delete globalThis.ipc;
	});
	app.mount({});
	await store.requestReportDataForCode(report.code);
	return { store, playback, hotkeys, calls, timers, player };
}

test('opening a custom report with a fight dispatches only the pull seek', async t => {
	const { store, calls } = await setup(t);
	store.pinReportForSession(report.code);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	assert.deepEqual(calls, [['seek', 605], 'play']);
});

test('opening another stream preserves combat time across manual offset changes', async t => {
	const { store, playback } = await setup(t);
	store.pinReportForSession(report.code);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	playback.seekToFightTimestamp(150);
	await settle();
	assert.equal(playback.getStreamTimestamp(first), 755);
	assert.equal(playback.getStreamTimestamp(late), 55);
	playback.setManualSyncOffset(2);
	await settle();
	assert.equal(playback.getStreamTimestamp(first), 757);
	assert.equal(playback.getStreamTimestamp(late), 55);
	assert.equal(playback.getStreamTimestamp(older), undefined);
});

test('an unrelated video plays from zero and returning to the pull restores sync', async t => {
	const { store, playback, calls } = await setup(t);
	store.pinReportForSession(report.code);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	playback.seekToFightTimestamp(20);
	await settle();
	calls.length = 0;
	store.setSelectedVideoInfo(older);
	await settle();
	assert.equal(store.selectedFightID, 3);
	assert.equal(playback.syncUnavailable.value, true);
	assert.equal(playback.currentFightCursor.value, 20 / 250);
	assert.equal(playback.getStreamTimestamp(first), undefined);
	assert.equal(playback.getStreamTimestamp(older), 0);
	assert.deepEqual(calls, [['load', 'older', true, 0]]);
	store.setSelectedVideoInfo(first);
	await settle();
	assert.equal(playback.syncUnavailable.value, false);
	assert.deepEqual(calls.at(-1), ['load', 'first', true, 625]);
});

test('a comparison seek across streams retains the requested timestamp and pause state', async t => {
	const { store, calls, playback } = await setup(t);
	store.setReports([{ ...report, endTime: 1_500_000 }]);
	store.selectedReportCode = report.code;
	await settle();
	assert.ok(store.videoList.some(video => video.id === late.id));
	store.selectedFightID = 3;
	await settle();
	calls.length = 0;
	playback.seekToPullTimestamp(4, 30);
	await settle();
	assert.deepEqual(calls, [['load', 'late', false, 535]]);
	assert.equal(store.selectedFightID, 4);
	assert.equal(store.getSelectedVideoId, late.id);
});

test('an unrecorded comparison pull keeps its own clamped combat time', async t => {
	const { store, playback } = await setup(t, { byId: { first, older } });
	store.pinReportForSession(report.code);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	playback.seekToFightTimestamp(231);
	await settle();
	playback.seekToPullTimestamp(5, 8);
	await settle();
	assert.equal(store.selectedFightID, 5);
	assert.equal(playback.syncUnavailable.value, true);
	assert.equal(playback.currentFightCursor.value, 0.8);
	playback.seekToFightTimestamp(99);
	await settle();
	assert.equal(playback.currentFightCursor.value, 1);
	playback.seekToPullTimestamp(3, 15);
	await settle();
	assert.equal(playback.syncUnavailable.value, false);
	assert.equal(playback.currentFightCursor.value, 15 / 250);
});

test('a partially recorded pull loads the selected stream and recovers on a covered seek', async t => {
	const partial = { ...first, startTime: report.startTime + 400_000, duration: 500_000 };
	const { store, calls, player, playback } = await setup(t, { byId: { first: partial, late } });
	store.setReports([report]);
	store.selectedReportCode = report.code;
	store.selectedFightID = 4;
	await settle();
	assert.equal(player.value.getVideoId(), late.id);
	store.selectedFightID = 6;
	await settle();
	assert.equal(store.getSelectedVideoId, first.id);
	assert.equal(player.value.getVideoId(), first.id);
	assert.deepEqual(calls.at(-1), ['load', first.id, true, 0]);
	assert.equal(playback.syncUnavailable.value, true);
	assert.equal(playback.currentFightCursor.value, 0);
	playback.seekToFightTimestamp(150);
	await settle();
	assert.equal(playback.syncUnavailable.value, false);
	assert.equal(playback.currentFightCursor.value, 0.75);
	playback.seekToFightTimestamp(10);
	await settle();
	assert.equal(playback.syncUnavailable.value, false);
	assert.equal(playback.currentFightCursor.value, 0.75);
});

test('a shared partial recording returns to its start when switching to the earlier pull', async t => {
	const partial = { ...first, startTime: report.startTime + 400_000 };
	const { store, calls, playback, player } = await setup(t, { byId: { first: partial } });
	store.setReports([report]);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	assert.equal(player.value.getCurrentTime(), 205);
	calls.length = 0;
	playback.seekToPullTimestamp(6, 15);
	await settle();
	assert.deepEqual(calls, [['seek', 0]]);
	assert.equal(playback.syncUnavailable.value, true);
	assert.equal(playback.currentFightCursor.value, 15 / 200);
});

test('a direct link checks the linked time against the pull, including the manual offset', async t => {
	const { store, playback, player } = await setup(t);
	store.pinReportForSession(report.code);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	await store.openVideoFromDeepLink(late.id, 25);
	await settle();
	assert.equal(player.value.getCurrentTime(), 25);
	assert.equal(playback.syncUnavailable.value, false);
	assert.equal(playback.currentFightCursor.value, 120 / 250);
	playback.setManualSyncOffset(2);
	await store.openVideoFromDeepLink(late.id, 156);
	await settle();
	assert.equal(playback.syncUnavailable.value, false);
	assert.equal(playback.currentFightCursor.value, 249 / 250);
	await store.openVideoFromDeepLink(late.id, 160);
	await settle();
	assert.equal(player.value.getCurrentTime(), 160);
	assert.equal(playback.syncUnavailable.value, true);
	assert.equal(playback.currentFightCursor.value, 249 / 250);
});

test('a link past the recording end preserves the current fight and player', async t => {
	const { store, calls, player, playback } = await setup(t);
	store.setReports([report]);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	const cursor = playback.currentFightCursor.value;
	calls.length = 0;
	const result = await store.openVideoFromDeepLink(older.id, older.duration / 1000 + 1);
	await settle();
	assert.equal(result.success, false);
	assert.equal(store.selectedReportCode, report.code);
	assert.equal(store.selectedFightID, 3);
	assert.equal(store.getSelectedVideoId, first.id);
	assert.equal(player.value.getVideoId(), first.id);
	assert.equal(store.pendingDirectVideoSeekSeconds, null);
	assert.equal(playback.currentFightCursor.value, cursor);
	assert.deepEqual(calls, []);
});

test('an explicit video link keeps its timestamp when opened over a custom pull', async t => {
	const { store, playback, calls } = await setup(t);
	store.pinReportForSession(report.code);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	calls.length = 0;
	await store.openVideoFromDeepLink('older', 42);
	await settle();
	assert.equal(playback.syncUnavailable.value, true);
	assert.deepEqual(calls, [['load', 'older', true, 42]]);
});

test('the shipped OBS overlay and the updater agree for a full 16-bit timestamp cycle', async () => {
	const marker = await vite.ssrLoadModule('/reviewSyncMarker.ts');
	const html = readFileSync(new URL('../app/obs/rg-sync-overlay.html', import.meta.url), 'utf8');
	const overlay = {
		document: { getElementById: () => ({ getContext: () => ({ fillRect() {} }) }) },
		setTimeout() {},
	};
	runInNewContext(html.split('<script>')[1].split('</script>')[0], overlay);
	const cycleStart = 6553600 * 270000;
	for (let i = -32768; i < 32768; i++) {
		const timestamp = cycleStart + 100 * i;
		const symbols = overlay.encode(timestamp + 99);
		assert.equal(marker.decodeReviewSyncMarkerPayload(symbols, timestamp + 15000).timestampMs, timestamp);
	}
});

test('360p sync strip survives half-pixel vertical placement without accepting a blank frame', async t => {
	const marker = await vite.ssrLoadModule('/reviewSyncMarker.ts');
	const { decodeReviewSyncMarkerImage } = await vite.ssrLoadModule('/renderer/reviewSyncMarkerDecoder.ts');
	const data = new Uint8ClampedArray(4 * 48 * 4);
	globalThis.Image = class {
		naturalWidth = 4;
		naturalHeight = 48;
		set src(value) { this.onload(); }
	};
	globalThis.document = {
		createElement: () => ({ getContext: () => ({
			drawImage() {},
			getImageData: () => ({ width: 4, height: 48, data }),
		}) }),
	};
	t.after(() => { delete globalThis.Image; delete globalThis.document; });
	const timestamp = 1788957897700;
	const symbols = marker.encodeReviewSyncMarkerPayload(timestamp);
	const luminance = [23, 95, 166, 246];
	const bounds = y => marker.getDisplayedReviewSyncMarkerBounds({ x: 0, y, width: 640, height: 360 });
	await assert.rejects(decodeReviewSyncMarkerImage('blank', bounds(0), timestamp), /not detected/);
	// Each output row averages three rows of the 1080p overlay. Only the first
	// two columns of this crop contain the strip at 360p.
	for (let y = 0; y < 48; y++) {
		let total = 0;
		for (let row = 3 * y; row < 3 * y + 3; row++) {
			total += luminance[symbols[Math.floor((row - 4) / 8)]] ?? 30;
		}
		data.fill(Math.round(total / 3), 16 * y, 16 * y + 8);
	}
	for (const shift of [-0.5, 0, 0.5]) {
		const result = await decodeReviewSyncMarkerImage('strip', bounds(shift), timestamp);
		assert.equal(result.timestampMs, timestamp);
	}
});

test('a delayed sync failure from the previous video stays off the new video', async t => {
	const { store, playback } = await setup(t);
	let rejectCapture;
	const pending = new Promise((resolve, reject) => { rejectCapture = reject; });
	t.mock.method(ipc, 'invoke', () => pending);
	const capture = playback.captureReviewSyncMarker('manual');
	assert.equal(playback.isSyncPrototypeCapturing.value, true);
	store.setSelectedVideoInfo(late);
	await settle();
	rejectCapture(new Error('Frame unavailable'));
	await capture;
	assert.equal(playback.isSyncPrototypeCapturing.value, false);
	assert.equal(playback.syncPrototypeStatus.value, '');
});

test('a cued thumbnail is never read as a sync marker', async t => {
	const { player, playback } = await setup(t);
	player.value.getState = () => 'cued';
	const capture = t.mock.method(ipc, 'invoke');
	await playback.captureReviewSyncMarker('manual');
	assert.equal(capture.mock.callCount(), 0);
	assert.match(playback.syncPrototypeStatus.value, /frame/);
});

test('frame step cancels an older arrow seek before it dispatches', async t => {
	const { hotkeys, timers, calls } = await setup(t);
	hotkeys.handlePlayerHotkey({ key: 'ArrowRight', code: 'ArrowRight' });
	hotkeys.handlePlayerHotkey({ key: '.', code: 'Period' });
	for (const timer of [...timers.values()]) if (timer.delay < 100) timer.fn();
	assert.deepEqual(calls, [['seek', 40 + 1 / 30]]);
});

test('YouTube readiness, timers and retries are scoped to the selected video', async t => {
	const { useReviewYoutubePlayer } = await vite.ssrLoadModule('/renderer/composables/useReviewYoutubePlayer.ts');
	const loads = [];
	const timers = new Map();
	const intervals = new Set();
	let events;
	let id = 0;
	t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
		timers.set(++id, { fn, ms });
		return id;
	});
	t.mock.method(globalThis, 'clearTimeout', handle => timers.delete(handle));
	t.mock.method(globalThis, 'setInterval', () => { intervals.add(++id); return id; });
	t.mock.method(globalThis, 'clearInterval', handle => intervals.delete(handle));
	const advance = ms => {
		for (const [handle, timer] of [...timers]) {
			if (timer.ms === ms && timers.delete(handle)) timer.fn();
		}
	};
	globalThis.window = {
		setTimeout, clearTimeout,
		YT: { Player: class {
			constructor(_, options) { events = options.events; }
			getIframe() { return { setAttribute() {}, removeAttribute() {} }; }
			mute() {}
			getCurrentTime() { return 0; }
			loadVideoById(...args) { loads.push(args); }
			destroy() {}
		} },
	};
	const iframe = ref(null);
	const selected = ref('first');
	const noop = () => {};
	let youtube;
	const app = createRenderer({ createComment: () => ({}), insert() {}, remove() {} }).createApp({
		setup() {
			youtube = useReviewYoutubePlayer({
				iframe, selectedVideoID: () => selected.value,
				onBeforePlayerChange: noop, onPlaybackError: noop, onPlaybackUnavailable: noop,
				onTimeUpdate: noop, onStateChange: noop, onPlaybackRateChange: noop,
				revealControls: noop, keepControlsVisible: noop,
				onReady: () => youtube.dispatchLoad(selected.value, true, 42),
			});
			return () => null;
		},
	});
	t.after(() => {
		app.unmount();
		delete globalThis.window;
	});
	app.mount({});
	async function recreate() {
		iframe.value = { id: 'youtube' };
		await nextTick();
		events.onReady();
	}
	await recreate();
	youtube.player.value.load('superseded', true, 1);
	advance(2000);
	assert.deepEqual(loads, [['first', 42]]);
	events.onStateChange({ data: 1 });
	events.onStateChange({ data: 1 });
	assert.equal(intervals.size, 1);
	events.onStateChange({ data: 5 });
	assert.equal(intervals.size, 0);

	events.onError({ data: 150 });
	advance(1500);
	assert.equal(youtube.reloadRevision.value, 1);
	await recreate();
	advance(2000);
	events.onError({ data: 150 });
	advance(1500);
	assert.equal(youtube.reloadRevision.value, 1);

	selected.value = 'second';
	await nextTick();
	youtube.dispatchLoad('second', true, 12);
	events.onStateChange({ data: 1 });
	events.onError({ data: 153 });
	assert.equal(youtube.isPlaying.value, false);
	assert.equal(intervals.size, 0);
	assert.equal(youtube.player.value.destroyed, false);
	advance(1500);
	assert.equal(youtube.reloadRevision.value, 2);
	await recreate();
	advance(2000);
	events.onError({ data: 153 });
	advance(1500);
	assert.equal(youtube.reloadRevision.value, 2);

	selected.value = 'third';
	await nextTick();
	youtube.dispatchLoad('third', true, 27);
	assert.deepEqual(loads.at(-1), ['third', 27]);
	events.onError({ data: 153 });
	selected.value = 'fourth';
	await nextTick();
	advance(1500);
	assert.equal(youtube.reloadRevision.value, 2);
	await recreate();
	iframe.value = null;
	await nextTick();
	assert.equal([...timers.values()].some(timer => timer.ms === 2000), false);
	advance(2000);
	assert.equal(youtube.isLoaded.value, false);
});

test('gaze hold uses the same coordinate space for the observer and spirit on a flipped floor', async () => {
	const { default: overlay } = await vite.ssrLoadModule('/renderer/replay/CoiledAltarReplayOverlay.vue');
	const { resolveReplayMapDefinition, projectReplayMapPosition } = await vite.ssrLoadModule('/replayMaps.ts');
	const mapDefinition = resolveReplayMapDefinition(3004, [2610]);
	const position = { timestamp: 3000, x: 5, y: 1390, mapID: 3004 };
	const spirit = { ...position, y: 1405 };
	const player = { key: 'player', positions: [position], facings: [{ timestamp: 3000, facingDegrees: 90 }] };
	const replay = {
		duration: 10_000,
		actors: [player, { key: 'ghost', positions: [spirit] }],
		overlays: [{ id: 'fixate', start: 0, end: 10_000, type: 'coiled-altar-spirit-fixation', actorKeys: ['ghost', 'player'] }],
	};
	const render = () => renderToString(createSSRApp(overlay, {
		replay, unit: 1, mapDefinition, timestamp: 3000,
		actorPositions: new Map([['player', projectReplayMapPosition(mapDefinition, position)],
			['ghost', projectReplayMapPosition(mapDefinition, spirit)]]),
	}));
	assert.match(await render(), /GAZE HOLD/);
	player.facings[0].facingDegrees = 270;
	assert.doesNotMatch(await render(), /GAZE HOLD/);
});
