import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import vue from '@vitejs/plugin-vue';
import { createPinia } from 'pinia';
import { computed, createRenderer, createSSRApp, nextTick, ref, ssrContextKey } from 'vue';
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
const { useReviewTimelinePublisher, useReviewTimelineWindowBridge } = await vite.ssrLoadModule('/renderer/composables/useReviewTimelineWindowBridge.ts');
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

// Only the iframe is fake. In delayed mode the visible recording, time and
// state stay unchanged until the test explicitly delivers a YouTube event.
async function setup(t, videoInfo = videos, { delayed = false, detached = false, preferences } = {}) {
	const calls = [];
	const sent = [];
	const listeners = new Map();
	const timers = new Map();
	const intervals = new Map();
	let nextID = 0;
	let events;
	let videoId = null;
	let time = 0;
	let state = -1;
	const noop = () => {};
	const schedule = table => (fn, delay) => {
		table.set(++nextID, { fn, delay });
		return nextID;
	};
	t.mock.method(globalThis, 'setTimeout', schedule(timers));
	t.mock.method(globalThis, 'clearTimeout', handle => timers.delete(handle));
	t.mock.method(globalThis, 'setInterval', schedule(intervals));
	t.mock.method(globalThis, 'clearInterval', handle => intervals.delete(handle));
	function advance(ms) {
		for (const [handle, timer] of [...timers]) {
			if (timer.delay === ms && timers.delete(handle)) timer.fn();
		}
	}
	class Player {
		constructor(_, options) { events = options.events; }
		getIframe() { return { setAttribute: noop, removeAttribute: noop }; }
		getVideoData() { return { video_id: videoId }; }
		getPlayerState() { return state; }
		getDuration() { return 2000; }
		getPlaybackRate() { return playbackRate; }
		getCurrentTime() { return time; }
		isMuted() { return false; }
		mute() { calls.push('mute'); }
		playVideo() { calls.push('play'); }
		pauseVideo() { calls.push('pause'); }
		stopVideo() { calls.push('stop'); }
		loadVideoById(id, seconds) { this.load(id, true, seconds); }
		cueVideoById(id, seconds) { this.load(id, false, seconds); }
		load(id, play, seconds) {
			calls.push(['load', id, play, seconds]);
			if (delayed) return;
			videoId = id;
			time = seconds;
		}
		seekTo(seconds) {
			calls.push(['seek', seconds]);
			if (!delayed) time = seconds;
		}
		destroy() {}
	}
	globalThis.store = preferences ?? { get: async () => ({}), set: async () => {} };
	globalThis.document = { addEventListener: noop, removeEventListener: noop, visibilityState: 'visible' };
	globalThis.window = {
		addEventListener: noop, removeEventListener: noop, YT: { Player },
		setTimeout, clearTimeout, setInterval, clearInterval,
	};
	globalThis.ipc = {
		on(channel, listener) { listeners.set(channel, listener); return channel; },
		off(channel) { listeners.delete(channel); },
		send(...args) { sent.push(args); },
		async invoke(channel) {
			if (channel === IPC_EVENTS.YOUTUBE_VIDEO_INFO_GET) return videoInfo;
			if (channel === IPC_EVENTS.WCL_REQUEST_REPORT_DATA) return { success: true, data: report };
			if (channel === IPC_EVENTS.TIMELINE_WINDOW_STATUS_GET) return { detached };
			return { success: true, data: [] };
		},
	};

	const pinia = createPinia();
	const store = useReviewsStore(pinia);
	if (videoInfo) store.youtubeVideoInfo = videoInfo;
	const session = store.playback;
	const hasRecording = computed(() => Boolean(session.videoID));
	const iframe = ref(null);
	const renderer = createRenderer({ createComment: () => ({}), insert: noop, remove: noop });
	const mainWindow = renderer.createApp({
		setup() {
			useReviewTimelinePublisher(store);
			return () => null;
		},
	});
	mainWindow.mount({});
	let app, playback, hotkeys, timeline;
	function mount() {
		app = renderer.createApp({
			setup() {
				playback = useReviewPlaybackCoordinator({
					reviewsStore: store, iframe, videoContainer: ref({ getBoundingClientRect: () => ({}) }),
					clearQueuedSeek: () => hotkeys.clearQueuedSeek(), resetPlayerOverlay: noop,
					keepControlsVisible: noop, revealControls: noop,
				});
				hotkeys = useReviewPlayerHotkeys({
					session, youtube: playback.youtube, revealControls: noop,
					requestFullscreenToggle: () => calls.push('fullscreen'),
					cancelActiveSeek: playback.cancelActiveSeek,
				});
				timeline = useReviewTimelineWindowBridge({
					seekFight: playback.seekToFightTimestamp, seekPull: playback.seekToPullTimestamp,
					setPlaying: playback.youtube.setPlaying, stepFight: playback.stepFight,
					handlePlayerHotkey: hotkeys.handlePlayerHotkey,
				});
				return () => null;
			},
		});
		app.use(pinia);
		app.mount({});
	}
	function leave() {
		app.unmount();
		iframe.value = null;
		videoId = null;
		state = -1;
		time = 0;
	}
	t.after(() => {
		if (iframe.value) leave();
		mainWindow.unmount();
		store.$dispose();
		delete globalThis.store;
		delete globalThis.window;
		delete globalThis.document;
		delete globalThis.ipc;
	});

	async function ready() {
		iframe.value = { id: 'youtube' };
		await settle();
		await playerReady();
	}
	async function playerReady() {
		events.onReady();
		advance(2000);
		await settle();
	}
	function changeState(name, seconds = time, id = videoId) {
		state = { playing: 1, paused: 2, ended: 0, buffering: 3, unstarted: -1, cued: 5 }[name];
		videoId = id;
		time = seconds;
		events.onStateChange({ data: state });
	}
	let playbackRate = 1;
	function changeRate(rate) {
		playbackRate = rate;
		events.onPlaybackRateChange({ data: rate });
	}
	function setTime(seconds) {
		time = seconds;
	}
	function tick(seconds) {
		setTime(seconds);
		// Exercise the wrapper's real 16 Hz clock without another state transition.
		[...intervals.values()].find(timer => timer.delay === 1000 / 16).fn();
	}
	mount();
	await store.requestReportDataForCode(report.code);
	if (!delayed) {
		session.video = videoInfo.byId.first;
		session.setPosition(40, false);
		await ready();
		changeState('paused', 40, first.id);
		calls.length = 0;
	}
	const detachedAction = action => listeners.get(IPC_EVENTS.TIMELINE_WINDOW_ACTION)({}, action);
	const refreshCatalog = () => listeners.get(IPC_EVENTS.YOUTUBE_VIDEO_INFO_UPDATED)({});
	const reconnect = () => listeners.get(IPC_EVENTS.SOCKET_CONNECTED_CALLBACK)({});
	return {
		reconnect,
		store, pinia, session, calls, timers, intervals, advance, setTime, tick, changeRate, hasRecording, changeState, detachedAction, refreshCatalog,
		get playback() { return playback; }, get hotkeys() { return hotkeys; }, get timeline() { return timeline; },
		player: playback.youtube.player, playerLoaded: playback.youtube.isLoaded, playerPlaying: playback.youtube.isPlaying,
		iframe, leave, mount, ready, playerReady, sent, error: code => events.onError({ data: code }),
	};
}

test('report video counts use the whole report even when a pull or a custom URL changes the picker', async t => {
	const { store } = await setup(t);
	// The cached fight data covers a later stream than the report summary.
	store.setReports([{ ...report, endTime: 1_500_000 }]);
	store.selectReport(report.code, 4);
	await settle();
	const count = () => store.getReportVideoCount(store.getSelectableReports[0]);
	assert.deepEqual(store.videoList.map(video => video.id), [late.id]);
	assert.equal(count(), 2);
	store.selectedFightID = null;
	assert.equal(count(), store.videoList.length);

	store.pinReportForSession(report.code);
	assert.equal(store.videoList.length, 3);
	assert.equal(count(), 2);
	store.youtubeVideoInfo = { byId: { older } };
	assert.equal(count(), 0);
	store.youtubeVideoInfo = { byId: { ...videos.byId, live: { id: 'live', startTime: 2_500_000, duration: 0 } } };
	assert.equal(count(), 3);
});

test('an unavailable recording catalog does not imply a report has zero videos', async t => {
	const { store } = await setup(t, { byId: {} });
	for (const status of ['loading', 'error']) {
		store.videoCatalogStatus = status;
		assert.equal(store.getReportVideoCount(report), undefined);
	}
	store.videoCatalogStatus = 'ready';
	assert.equal(store.getReportVideoCount(report), 0);
});

test('opening a custom report with a fight dispatches only the pull seek', async t => {
	const { store, calls } = await setup(t);
	assert.equal(await store.openCustomReport(report.code, 3), 'selected');
	await settle();
	assert.equal(store.selectedReportIsCustom, true);
	assert.deepEqual(calls, [['seek', 605], 'play']);
});

test('an automatic report selection prefers a stream covering its opening, a manual selection stays put', async t => {
	const view = await setup(t, videos, { delayed: true });
	view.store.setReports([report]);
	view.store.selectReport(report.code);
	await settle();
	assert.equal(view.session.videoID, first.id);
	assert.equal(view.playback.getStreamTimestamp(first), 5);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', first.id, true, 5]);
	view.store.selectVideo(late);
	await settle();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 0]);
});

test('a startup link points to the recording that will play the pull', async t => {
	const view = await setup(t, videos, { delayed: true });
	view.store.setReports([report]);
	view.store.selectReport(report.code, 3);
	await settle();
	assert.equal(view.session.videoID, first.id);
	assert.equal(view.playback.getStreamTimestamp(view.session.video), 605);
	assert.deepEqual(view.calls, []);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', first.id, true, 605]);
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
	store.selectVideo(older);
	await settle();
	assert.equal(store.selectedFightID, 3);
	assert.equal(playback.syncUnavailable.value, true);
	assert.equal(playback.currentFightCursor.value, 20 / 250);
	assert.equal(playback.getStreamTimestamp(first), undefined);
	assert.equal(playback.getStreamTimestamp(older), 0);
	assert.deepEqual(calls, [['load', 'older', true, 0]]);
	store.selectVideo(first);
	await settle();
	assert.equal(playback.syncUnavailable.value, false);
	assert.deepEqual(calls.at(-1), ['load', 'first', true, 625]);
});

test('a comparison seek across streams retains the requested timestamp and pause state', async t => {
	const { store, calls, playback, changeState } = await setup(t);
	store.setReports([{ ...report, endTime: 1_500_000 }]);
	store.selectedReportCode = report.code;
	await settle();
	assert.ok(store.videoList.some(video => video.id === late.id));
	store.selectedFightID = 3;
	await settle();
	changeState('paused');
	calls.length = 0;
	playback.seekToPullTimestamp(4, 30);
	await settle();
	assert.deepEqual(calls, [['load', 'late', false, 535]]);
	assert.equal(store.selectedFightID, 4);
	assert.equal(store.playback.videoID, late.id);
});

test('switching recordings before readiness keeps the pending pull time, including zero', async t => {
	const { store, playback, calls, playerLoaded, detachedAction } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 6);
	await settle();
	playback.seekToFightTimestamp(7);
	await settle();
	playerLoaded.value = false;
	calls.length = 0;
	detachedAction({ type: 'seek-pull', fightID: 3, timestampSeconds: 154 });
	await settle();
	assert.equal(playback.currentFightCursor.value, 154 / 250);
	store.selectVideo(late);
	await settle();
	assert.equal(playback.currentFightCursor.value, 154 / 250);
	assert.deepEqual(calls, []);
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	await settle();
	assert.deepEqual(calls, [['load', late.id, true, 59]]);
	assert.equal(playback.syncUnavailable.value, false);
	playerLoaded.value = false;
	playback.seekToFightTimestamp(0);
	store.selectVideo(first);
	await settle();
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	assert.deepEqual(calls.at(-1), ['load', first.id, true, 605]);
});

test('a replay step while loading starts from the requested time in the other window', async t => {
	const { store, playback, playerLoaded, calls, detachedAction } = await setup(t);
	playerLoaded.value = false;
	store.selectReport(report.code, 6);
	detachedAction({ type: 'seek-pull', fightID: 3, timestampSeconds: 155 });
	await settle();
	playback.stepFight(5);
	await settle();
	assert.equal(playback.currentFightCursor.value, 160 / 250);
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	assert.deepEqual(calls, [['seek', 765]]);
});

test('changing recordings keeps a paused hotkey jump even without a YouTube time update', async t => {
	const { store, playback, hotkeys, calls, timers } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	playback.seekToFightTimestamp(150);
	await settle();
	calls.length = 0;
	hotkeys.handlePlayerHotkey({ key: 'ArrowRight', code: 'ArrowRight' });
	for (const timer of [...timers.values()]) if (timer.delay === 80) timer.fn();
	assert.equal(playback.currentFightCursor.value, 155 / 250);
	store.selectVideo(late);
	await settle();
	assert.deepEqual(calls, [['seek', 760], ['load', late.id, true, 60]]);
});

for (const playing of [true, false]) {
	test(`a second jump while buffering stays ${playing ? 'playing' : 'paused'} in either window`, async t => {
		const { store, playback, changeState, calls, detachedAction } = await setup(t);
		store.setReports([report]);
		store.selectReport(report.code, 3);
		await settle();
		changeState(playing ? 'playing' : 'paused');
		playback.seekToFightTimestamp(30);
		await settle();
		calls.length = 0;
		changeState('buffering');
		detachedAction({ type: 'seek', timestampSeconds: 35 });
		await settle();
		playback.seekToPullTimestamp(4, 40);
		await settle();
		assert.deepEqual(calls, [
			...(playing ? [['seek', 640], 'play'] : [['load', first.id, false, 640]]),
			['load', late.id, playing, 545],
		]);
	});
}

test('a second paused jump changes the cue without starting the new recording', async t => {
	const { store, playback, calls, changeState, detachedAction } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	changeState('paused');
	calls.length = 0;
	playback.seekToPullTimestamp(4, 30);
	await settle();
	changeState('unstarted');
	playback.seekToFightTimestamp(33);
	await settle();
	changeState('cued');
	detachedAction({ type: 'seek', timestampSeconds: 35 });
	await settle();
	assert.deepEqual(calls, [
		['load', late.id, false, 535],
		['load', late.id, false, 538],
		['load', late.id, false, 540],
	]);
	changeState('paused');
	playback.seekToFightTimestamp(40);
	await settle();
	assert.deepEqual(calls.at(-1), ['seek', 545]);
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
	assert.equal(store.playback.videoID, first.id);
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
	const { store, calls, playback, player, changeState } = await setup(t, { byId: { first: partial } });
	store.setReports([report]);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	await settle();
	assert.equal(player.value.getCurrentTime(), 205);
	changeState('paused');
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

for (const action of ['step', 'switch recording']) {
	test(`a pending link supplies combat time for the next ${action}`, async t => {
		const view = await setup(t, videos, { delayed: true, detached: true });
		view.store.setReports([report]);
		view.store.selectReport(report.code, 3);
		await view.store.openVideoFromDeepLink(first.id, 725);
		await settle();
		assert.equal(view.session.fightSeconds, 120);
		assert.equal(view.session.syncUnavailable, false);
		if (action === 'step') view.detachedAction({ type: 'step', seconds: 5 });
		else view.store.selectVideo(late);
		await view.ready();
		assert.deepEqual(view.calls.at(-1), action === 'step'
			? ['load', first.id, false, 730]
			: ['load', late.id, true, 25]);
	});
}

test('when a live recording ends before a link loads, cue the video and explain the missed time', async t => {
	const view = await setup(t, { byId: { first: { ...first, duration: 0 } } }, { delayed: true });
	await view.store.openVideoFromDeepLink(first.id, 725);
	view.store.youtubeVideoInfo = { byId: { first: { ...first, duration: 690_000 } } };
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', first.id, false, 0]);
	assert.match(view.playback.syncPrototypeStatus.value, /outside/);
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
	assert.equal(store.playback.videoID, first.id);
	assert.equal(player.value.getVideoId(), first.id);
	assert.equal(store.playback.request, null);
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

test('choosing another video before YouTube is ready drops the entire link', async t => {
	const { store, playerLoaded, playback, calls } = await setup(t);
	playerLoaded.value = false;
	await store.openVideoFromDeepLink(older.id, 42);
	await settle();
	store.selectVideo(late);
	await settle();
	assert.deepEqual(calls, []);
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	await settle();
	assert.deepEqual(calls, [['load', late.id, true, 0]]);
});

test('a newer pull selection replaces a pending link even on the same recording', async t => {
	const { store, playerLoaded, playback, calls } = await setup(t);
	store.setReports([report]);
	playerLoaded.value = false;
	store.selectedReportCode = report.code;
	await store.openVideoFromDeepLink(first.id, 42);
	store.selectedFightID = 3;
	await settle();
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	await settle();
	assert.deepEqual(calls, [['seek', 605], 'play']);
});

test('a newer video choice wins while a deep link is refreshing the catalog', async t => {
	const { store, calls } = await setup(t);
	const lookup = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', () => lookup.promise);
	const link = store.openVideoFromDeepLink(older.id, 42);
	store.selectVideo(late);
	await settle();
	lookup.resolve(videos);
	await link;
	await settle();
	assert.equal(store.playback.videoID, late.id);
	assert.deepEqual(calls, [['load', late.id, true, 0]]);
});

test('leaving Reviews cancels a slow link without changing the selection or catalog', async t => {
	const { store, calls } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	calls.length = 0;
	const lookup = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', () => lookup.promise);
	const navigation = new AbortController();
	const link = store.openVideoFromDeepLink(older.id, 42, navigation.signal);
	navigation.abort();
	lookup.resolve({ byId: { older } });
	assert.equal(await link, undefined);
	await settle();
	assert.equal(store.selectedFightID, 3);
	assert.equal(store.playback.videoID, first.id);
	assert.deepEqual(store.youtubeVideoInfo, videos);
	assert.deepEqual(calls, []);
});

test('two links completing out of order only play the latest timestamp', async t => {
	const { store, calls } = await setup(t);
	const lookup = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', async () => videos).mock.mockImplementationOnce(() => lookup.promise);
	const firstLink = store.openVideoFromDeepLink(older.id, 42);
	await store.openVideoFromDeepLink(late.id, 12);
	lookup.resolve(videos);
	await firstLink;
	await settle();
	assert.deepEqual(calls, [['load', late.id, true, 12]]);
});

test('a paused comparison jump supersedes a pending link during player startup', async t => {
	const { store, playback, playerLoaded, playerPlaying, calls, detachedAction } = await setup(t);
	store.pinReportForSession(report.code);
	store.selectedReportCode = report.code;
	store.selectedFightID = 3;
	playerLoaded.value = false;
	await store.openVideoFromDeepLink(first.id, 625);
	detachedAction({ type: 'seek-pull', fightID: 4, timestampSeconds: 30 });
	await settle();
	assert.deepEqual(calls, []);
	playerPlaying.value = true;
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	await settle();
	assert.equal(store.selectedFightID, 4);
	assert.deepEqual(calls, [['load', late.id, false, 535]]);
});

test('a slow custom report cannot undo a newer choice or pin itself', async t => {
	const { store, calls } = await setup(t);
	const lookup = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', () => lookup.promise);
	const navigation = store.openCustomReport('SLOW', 3);
	store.selectVideo(late);
	await settle();
	lookup.resolve({ success: true, data: { ...report, code: 'SLOW' } });
	assert.equal(await navigation, 'superseded');
	await settle();
	assert.equal(store.isReportPinnedForSession('SLOW'), false);
	assert.equal(store.selectedReportCode, null);
	assert.deepEqual(calls, [['load', late.id, true, 0]]);
});

test('a link outside the selected report clears its filters with a single load', async t => {
	const { store, calls } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	calls.length = 0;
	await store.openVideoFromDeepLink(older.id, 32);
	await settle();
	assert.equal(store.selectedReportCode, null);
	assert.equal(store.selectedFightID, null);
	assert.deepEqual(calls, [['load', older.id, true, 32]]);
});

test('a failed catalog lookup leaves the pending link and catalog intact', async t => {
	const { store, calls, playerLoaded, playback } = await setup(t);
	playerLoaded.value = false;
	await store.openVideoFromDeepLink(late.id, 35);
	t.mock.method(ipc, 'invoke', async () => null);
	const result = await store.openVideoFromDeepLink(older.id, 29);
	assert.equal(result.success, false);
	assert.equal(store.playback.videoID, late.id);
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	await settle();
	assert.deepEqual(calls, [['load', late.id, true, 35]]);
});

test('a failed initial recording list can be retried without selecting a pull', async t => {
	const { store, calls } = await setup(t, null, { delayed: true });
	assert.equal(store.videoCatalogStatus, 'error');
	const retry = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', () => retry.promise);
	const refresh = store.refreshVideoCatalog();
	assert.equal(store.videoCatalogStatus, 'loading');
	retry.resolve(videos);
	await refresh;
	assert.equal(store.videoCatalogStatus, 'ready');
	assert.deepEqual(store.youtubeVideoInfo, videos);
	assert.deepEqual(calls, []);
});

test('reconnecting recovers a missed list even if the disconnected request finishes last', async t => {
	const { store, reconnect, calls } = await setup(t, null, { delayed: true });
	const lost = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', async () => videos).mock.mockImplementationOnce(() => lost.promise);
	const original = store.refreshVideoCatalog();
	await reconnect();
	lost.resolve(null);
	await original;
	assert.equal(store.videoCatalogStatus, 'ready');
	assert.deepEqual(store.youtubeVideoInfo, videos);
	assert.deepEqual(calls, []);
});

test('an interrupted review link fails visibly and a reconnect never starts the failed link', async t => {
	const { store, reconnect, calls } = await setup(t);
	const invoke = t.mock.method(ipc, 'invoke', async () => null);
	const result = await store.openVideoFromDeepLink(late.id, 30);
	assert.equal(result.success, false);
	assert.match(result.error, /video list/);
	await reconnect();
	assert.equal(store.videoCatalogStatus, 'ready');
	assert.deepEqual(store.youtubeVideoInfo, videos);
	invoke.mock.restore();
	await reconnect();
	await settle();
	assert.equal(store.playback.videoID, first.id);
	assert.deepEqual(calls, []);
});

test('overlapping catalog updates apply only the newest reply without starting playback', async t => {
	const { store, calls, refreshCatalog } = await setup(t);
	const earlier = Promise.withResolvers();
	const latest = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', () => latest.promise).mock.mockImplementationOnce(() => earlier.promise);
	const initialRefresh = refreshCatalog();
	const nextRefresh = refreshCatalog();
	earlier.resolve({ byId: { late } });
	await initialRefresh;
	latest.resolve({ byId: { first, older } });
	await nextRefresh;
	await settle();
	assert.deepEqual(store.videoList.map(video => video.id), [first.id, older.id]);
	assert.deepEqual(calls, []);
});

test('a newer catalog notification wins even when the link finishes first', async t => {
	const { store, refreshCatalog, calls } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	const lookup = Promise.withResolvers();
	const update = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', () => update.promise).mock.mockImplementationOnce(() => lookup.promise);
	const link = store.openVideoFromDeepLink(late.id, 50);
	const refresh = refreshCatalog();
	lookup.resolve(structuredClone(videos));
	await link;
	await settle();
	assert.equal(store.playback.videoID, late.id);
	const added = { ...first, id: 'added', startTime: first.startTime + 1000 };
	update.resolve({ byId: { first, added } });
	await refresh;
	await settle();
	assert.deepEqual(store.videoList.map(v => v.id), [added.id, first.id]);
	assert.equal(store.playback.videoID, added.id);
	assert.deepEqual(calls.at(-1), ['load', added.id, true, 749]);
});

test('a late link validates against the newer catalog and cannot resurrect a removed recording', async t => {
	const { store, calls, refreshCatalog } = await setup(t);
	const lookup = Promise.withResolvers();
	const latest = { byId: { first, older } };
	t.mock.method(ipc, 'invoke', async () => latest).mock.mockImplementationOnce(() => lookup.promise);
	const link = store.openVideoFromDeepLink(late.id, 50);
	await refreshCatalog();
	lookup.resolve(videos);
	assert.equal((await link).success, false);
	await settle();
	assert.deepEqual(store.youtubeVideoInfo, latest);
	assert.deepEqual(calls, []);
});

test('a custom report retains an unrelated choice only while it is in the catalog', async t => {
	const { store, calls, refreshCatalog } = await setup(t);
	await store.openCustomReport(report.code, 3);
	store.selectVideo(older);
	await settle();
	calls.length = 0;
	await refreshCatalog();
	await settle();
	assert.equal(store.playback.videoID, older.id);
	assert.deepEqual(calls, []);
	t.mock.method(ipc, 'invoke', async () => ({ byId: {} }));
	await refreshCatalog();
	await settle();
	assert.equal(store.selectedFightID, 3);
	assert.equal(store.playback.videoID, null);
	assert.deepEqual(calls, ['stop']);
});

test('only a successful refresh can remove a missing pull, keeping the current video and frame', async t => {
	const view = await delayedPlayer(t, 'paused');
	const { store, session, calls } = view;
	const updated = { ...report, fights: report.fights.filter(fight => fight.id !== 3) };
	t.mock.method(ipc, 'invoke', async () => ({ success: true, data: updated }))
		.mock.mockImplementationOnce(async () => ({ success: false, error: 'Offline' }));
	assert.equal(await store.requestReportData(true), false);
	assert.equal(store.selectedFightID, 3);
	assert.equal(session.fightSeconds, 150);
	assert.equal(await store.requestReportData(true), true);
	await settle();
	assert.equal(store.selectedFightID, null);
	assert.equal(store.selectedReportCode, report.code);
	assert.equal(session.videoID, first.id);
	assert.equal(session.videoSeconds, 755);
	assert.deepEqual(calls, []);
	store.selectVideo(late);
	await settle();
	assert.deepEqual(calls, [['load', late.id, true, 0]]);
});

test('a report refresh can drop the pull without losing a pending video link', async t => {
	const view = await setup(t, videos, { delayed: true });
	view.store.selectReport(report.code, 3);
	await view.store.openVideoFromDeepLink(late.id, 30);
	view.store.setReportDetails({ ...report, fights: [] });
	await view.ready();
	assert.equal(view.store.selectedFightID, null);
	assert.equal(view.session.syncUnavailable, false);
	assert.deepEqual(view.calls, ['mute', ['load', late.id, true, 30]]);
});

for (const field of ['selectedReportCode', 'selectedFightID']) {
	test(`clearing ${field} during a switch loads the new recording`, async t => {
		const view = await delayedPlayer(t);
		view.store.selectVideo(late);
		view.store[field] = null;
		await settle();
		assert.equal(view.session.videoID, late.id);
		assert.deepEqual(view.calls, [['load', late.id, true, 0]]);
	});

	test(`clearing ${field} preserves a paused video link during startup`, async t => {
		const view = await setup(t, videos, { delayed: true });
		view.store.selectReport(report.code, 3);
		await view.store.openVideoFromDeepLink(first.id, 711);
		view.playback.youtube.setPlaying(false);
		view.store[field] = null;
		await view.ready();
		assert.equal(view.store.selectedFightID, null);
		assert.deepEqual(view.calls, ['mute', ['load', first.id, false, 711]]);
	});

	test(`clearing ${field} before any recording arrives still loads the catalog on Pause`, async t => {
		const view = await setup(t, videos, { delayed: true });
		view.store.setReports([report]);
		view.store.selectReport(report.code, 3);
		await settle();
		view.playback.youtube.setPlaying(false);
		view.store.youtubeVideoInfo = { byId: {} };
		await view.ready();
		view.store[field] = null;
		await settle();
		view.store.youtubeVideoInfo = videos;
		await settle();
		const expected = field === 'selectedFightID' ? [first.id, false, 5] : [late.id, false, 0];
		assert.deepEqual(view.calls.at(-1), ['load', ...expected]);
	});
}

test('when recordings arrive after pull selection, use the one covering combat zero', async t => {
	const { store, calls, playback } = await setup(t);
	store.youtubeVideoInfo = { byId: { older } };
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	assert.equal(store.playback.videoID, null);
	assert.equal(playback.syncUnavailable.value, true);
	assert.equal(playback.syncPrototypeStatus.value, '');
	calls.length = 0;
	store.youtubeVideoInfo = videos;
	await settle();
	assert.equal(store.playback.videoID, first.id);
	assert.equal(playback.syncUnavailable.value, false);
	assert.deepEqual(calls, [['seek', 605], 'play']);
});

test('a playing comparison jump remembers Play while waiting for its recording', async t => {
	const view = await delayedPlayer(t);
	view.store.youtubeVideoInfo = { byId: { first } };
	await settle();
	view.playback.seekToPullTimestamp(4, 30);
	await settle();
	assert.equal(view.hasRecording.value, false);
	assert.equal(view.session.playing, false);
	assert.deepEqual(view.calls, ['stop']);
	view.store.youtubeVideoInfo = videos;
	await settle();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 535]);
});

test('a paused jump waits for the first recording without losing its time or resuming', async t => {
	const { store, playback, calls } = await setup(t);
	store.youtubeVideoInfo = { byId: {} };
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	playback.seekToPullTimestamp(4, 30);
	await settle();
	calls.length = 0;
	store.youtubeVideoInfo = videos;
	await settle();
	assert.deepEqual(calls, [['load', late.id, false, 535]]);
	assert.equal(store.playback.request, null);
});

test('unrecorded pulls can be scrubbed but cannot play the hidden video from either window', async t => {
	const { store, playback, detachedAction, calls, hasRecording } = await setup(t, { byId: { first } });
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	calls.length = 0;
	playback.seekToPullTimestamp(4, 11);
	await settle();
	assert.equal(store.videoCatalogStatus, 'ready');
	assert.equal(hasRecording.value, false);
	assert.equal(playback.currentFightCursor.value, 11 / 340);
	playback.youtube.setPlaying(true);
	detachedAction({ type: 'set-playing', playing: true });
	detachedAction({ type: 'player-hotkey', input: { code: 'Space' } });
	playback.seekToFightTimestamp(16);
	await settle();
	assert.equal(playback.currentFightCursor.value, 16 / 340);
	assert.deepEqual(calls, ['stop']);
	store.youtubeVideoInfo = videos;
	await settle();
	assert.equal(store.hasPendingTimelineWindowActions, false);
	assert.equal(hasRecording.value, true);
	assert.deepEqual(calls, ['stop', ['load', late.id, false, 521]]);
});

test('removing a paused recording cues a covering one and waits if none cover the moment', async t => {
	const alternate = { ...first, id: 'alternate', startTime: first.startTime - 10_000 };
	const { store, calls, playback, changeState } = await setup(t);
	await store.openCustomReport(report.code, 3);
	changeState('paused');
	playback.seekToFightTimestamp(48);
	await settle();
	calls.length = 0;
	store.youtubeVideoInfo = { byId: { alternate, late, older } };
	await settle();
	assert.deepEqual(calls, [['load', alternate.id, false, 663]]);
	store.youtubeVideoInfo = { byId: { late, older } };
	await settle();
	assert.equal(store.playback.videoID, null);
	assert.equal(playback.currentFightCursor.value, 48 / 250);
	assert.equal(playback.syncUnavailable.value, true);
	assert.equal(calls.at(-1), 'stop');
	store.youtubeVideoInfo = videos;
	await settle();
	assert.deepEqual(calls.at(-1), ['load', first.id, false, 653]);
	assert.equal(playback.syncUnavailable.value, false);
});

test('a new jump can reach a partial recording after the current video disappears', async t => {
	const { store, calls, playback } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	calls.length = 0;
	store.youtubeVideoInfo = { byId: { late } };
	await settle();
	store.youtubeVideoInfo = { byId: { late: { ...late, duration: late.duration + 5000 } } };
	await settle();
	assert.equal(store.playback.videoID, null);
	playback.seekToFightTimestamp(50);
	await settle();
	store.youtubeVideoInfo = { byId: { late, older } };
	await settle();
	assert.deepEqual(calls, ['stop']);
	assert.equal(playback.currentFightCursor.value, 50 / 250);
	playback.seekToFightTimestamp(150);
	await settle();
	assert.deepEqual(calls.at(-1), ['load', late.id, false, 55]);
});

test('a replacement resumes the visible combat time even if the saved time is older', async t => {
	const { store, playback, calls, changeState } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	changeState('playing');
	changeState('playing', 645);
	assert.equal(playback.currentFightCursor.value, 40 / 250);
	calls.length = 0;
	store.youtubeVideoInfo = { byId: { late } };
	await settle();
	assert.equal(playback.currentFightCursor.value, 40 / 250);
	const replacement = { ...first, id: 'replacement', startTime: first.startTime - 10_000 };
	store.youtubeVideoInfo = { byId: { replacement, late } };
	await settle();
	assert.deepEqual(calls, ['stop', ['load', replacement.id, true, 655]]);
});

test('without a pull a replacement stays paused even if the catalog was briefly empty', async t => {
	const { store, calls } = await setup(t);
	store.youtubeVideoInfo = { byId: {} };
	await settle();
	store.youtubeVideoInfo = { byId: { late } };
	await settle();
	assert.deepEqual(calls, ['stop', ['load', late.id, false, 0]]);
});

test('replacement during buffering keeps playback and checks the offset of each recording', async t => {
	const alternate = { ...first, id: 'alternate', startTime: first.startTime - 10_000 };
	const { store, calls, playback, changeState } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	playback.seekToFightTimestamp(100);
	await settle();
	store.selectVideo(late);
	await settle();
	playback.setManualSyncOffset(-20);
	store.selectVideo(first);
	await settle();
	playback.seekToFightTimestamp(100);
	await settle();
	changeState('playing');
	changeState('buffering');
	calls.length = 0;
	store.youtubeVideoInfo = { byId: { late, alternate } };
	await settle();
	assert.deepEqual(calls, [['load', alternate.id, true, 715]]);
	assert.equal(playback.currentFightCursor.value, 100 / 250);
});

test('a removed startup choice does not transfer its preference to the newest video', async t => {
	const removed = { ...first, id: 'removed' };
	const unrelated = { ...older, id: 'unrelated', startTime: report.endTime + 1 };
	const { store, calls, playback, playerLoaded } = await setup(t, { byId: { first, late, removed, unrelated } });
	playerLoaded.value = false;
	await store.openCustomReport(report.code, 3);
	playback.seekToFightTimestamp(48);
	store.selectVideo(removed);
	await settle();
	store.youtubeVideoInfo = { byId: {} };
	await settle();
	store.youtubeVideoInfo = { byId: { first, late, unrelated } };
	await settle();
	assert.equal(store.playback.videoID, first.id);
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	await settle();
	assert.deepEqual(calls, [['seek', 653], 'play']);
	assert.equal(store.playback.videoID, first.id);
	assert.equal(playback.syncUnavailable.value, false);
});

test('removing a startup choice picks a covering video before the player is ready', async t => {
	const removed = { ...first, id: 'removed' };
	const { store, calls, playback, playerLoaded } = await setup(t, { byId: { first, late, removed } });
	playerLoaded.value = false;
	store.setReports([report]);
	store.selectReport(report.code, 3);
	playback.seekToFightTimestamp(30);
	store.selectVideo(removed);
	await settle();
	store.youtubeVideoInfo = videos;
	await settle();
	assert.equal(store.playback.videoID, first.id);
	assert.equal(playback.currentFightCursor.value, 30 / 250);
	assert.deepEqual(calls, []);
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	assert.deepEqual(calls, [['seek', 635], 'play']);
});

test('a metadata refresh preserves a link and does not restart the active recording', async t => {
	const { store, calls, playerLoaded, playback } = await setup(t);
	playerLoaded.value = false;
	await store.openVideoFromDeepLink(first.id, 15);
	const refresh = duration => ({ byId: { ...videos.byId, first: { ...first, duration } } });
	store.youtubeVideoInfo = refresh(910_000);
	await settle();
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	store.youtubeVideoInfo = refresh(920_000);
	await settle();
	assert.equal(store.playback.video.duration, 920_000);
	assert.deepEqual(calls, [['seek', 15], 'play']);
});

test('a catalog change during startup keeps the requested combat time and pause state', async t => {
	const { store, playerLoaded, playback, calls } = await setup(t);
	store.setReports([report]);
	playerLoaded.value = false;
	store.selectReport(report.code, 3);
	playback.seekToFightTimestamp(135);
	await settle();
	store.youtubeVideoInfo = { byId: { late } };
	await settle();
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	await settle();
	assert.deepEqual(calls, [['load', late.id, false, 40]]);
});

for (const detached of [false, true]) {
	test(`Play in ${detached ? 'detached' : 'attached'} Replay follows a scrub through player startup`, async t => {
		const { store, calls, playerLoaded, playback, detachedAction } = await setup(t);
		playerLoaded.value = false;
		store.selectReport(report.code, 3);
		playback.seekToFightTimestamp(45);
		await settle();
		if (detached) detachedAction({ type: 'set-playing', playing: true });
		else playback.youtube.setPlaying(true);
		await settle();
		assert.equal(store.playback.request.play, true);
		playback.seekToFightTimestamp(50);
		await settle();
		assert.deepEqual(calls, []);
		playerLoaded.value = true;
		playback.requestSelectedVideoPlayback();
		await settle();
		assert.deepEqual(calls, [['seek', 655], 'play']);
	});
}

for (const play of [true, false]) {
	test(`an explicit ${play ? 'Play' : 'Pause'} during startup survives the first conflicting event`, async t => {
		const view = await setup(t, videos, { delayed: true });
		view.store.setReports([report]);
		view.store.selectReport(report.code, 3);
		view.playback.youtube.setPlaying(play);
		view.playback.stepFight(5);
		await view.ready();
		assert.deepEqual(view.calls.at(-1), ['load', first.id, play, 610]);
		view.changeState(play ? 'paused' : 'playing', 610, first.id);
		assert.equal(view.session.playing, play);
		view.changeState(play ? 'playing' : 'paused', 610);
		view.changeState(play ? 'paused' : 'playing', 611);
		assert.equal(view.session.playing, !play);
		assert.equal(view.session.videoSeconds, 611);
	});
}

test('a second Replay click can undo Play before YouTube acknowledges the first', async t => {
	const { store, calls, playback, changeState, detachedAction } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	changeState('cued');
	calls.length = 0;
	playback.youtube.setPlaying(true);
	detachedAction({ type: 'set-playing', playing: false });
	changeState('buffering');
	playback.seekToFightTimestamp(35);
	await settle();
	assert.deepEqual(calls, ['play', 'pause', ['load', first.id, false, 640]]);
});

test('a cue acknowledges Pause without moving the cursor, then YouTube can play it', async t => {
	const view = await setup(t, videos, { delayed: true });
	view.store.setReports([report]);
	view.store.selectReport(report.code, 3);
	view.playback.youtube.setPlaying(false);
	await view.ready();
	view.changeState('cued', 0, first.id);
	assert.equal(view.session.videoSeconds, 605);
	assert.equal(view.session.playing, false);
	view.changeState('playing', 605.15);
	assert.equal(view.session.playing, true);
	assert.equal(view.session.videoSeconds, 605.15);
});

test('a transient key during player startup cannot consume the pending playback', async t => {
	const { store, detachedAction, playerLoaded, playback, calls } = await setup(t);
	playerLoaded.value = false;
	await store.openVideoFromDeepLink(late.id, 35);
	await settle();
	detachedAction({ type: 'player-hotkey', input: { key: '.', code: 'Period' } });
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	await settle();
	assert.deepEqual(calls, [['load', late.id, true, 35]]);
});

test('returning to a video while the iframe still reports it overrides the intervening load', async t => {
	const { store, player, calls } = await setup(t);
	player.value.getVideoId = () => first.id;
	store.selectVideo(late);
	await settle();
	store.selectVideo(first);
	await settle();
	assert.deepEqual(calls, [['load', late.id, true, 0], ['load', first.id, true, 0]]);
});

test('player controls stay usable while recording changes but time-dependent hotkeys wait', async t => {
	const { store, calls, hotkeys, player, detachedAction, timers } = await setup(t);
	player.value.getVideoId = () => first.id;
	store.selectVideo(late);
	await settle();
	calls.length = 0;
	hotkeys.handlePlayerHotkey({ code: 'KeyF' });
	hotkeys.handlePlayerHotkey({ code: 'KeyF', repeat: true });
	hotkeys.handlePlayerHotkey({ code: 'KeyM' });
	hotkeys.handlePlayerHotkey({ code: 'Space' });
	player.value.getState = () => 'playing';
	detachedAction({ type: 'player-hotkey', input: { code: 'KeyK' } });
	for (const code of ['ArrowRight', 'KeyL', 'Comma', 'Period']) {
		detachedAction({ type: 'player-hotkey', input: { key: code, code } });
	}
	player.value.getVideoId = () => late.id;
	for (const timer of [...timers.values()]) if (timer.delay < 100) timer.fn();
	assert.deepEqual(calls, ['fullscreen', 'mute', 'play', 'pause']);
});

test('the main window forwards a new pull and pause while Electron is opening the timeline', async t => {
	const { store, timeline, sent, playback } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await settle();
	const opening = Promise.withResolvers();
	const invoke = ipc.invoke;
	t.mock.method(ipc, 'invoke', (key, ...args) => key === IPC_EVENTS.TIMELINE_WINDOW_OPEN
		? opening.promise : invoke(key, ...args));
	const done = timeline.detachTimeline();
	playback.seekToPullTimestamp(4, 31);
	await settle();
	playback.youtube.setPlaying(false);
	await settle();
	opening.resolve({ success: true });
	await done;
	const changed = sent.findLast(([key]) => key === IPC_EVENTS.TIMELINE_WINDOW_CONTEXT_SET);
	assert.equal(changed?.[1].fightID, 4);
	assert.equal('dataSnapshot' in changed[1], false);
	assert.equal(changed[1].cursorPercent, 31 / 340);
	assert.deepEqual(sent.at(-1), [IPC_EVENTS.TIMELINE_WINDOW_PLAYBACK_SET, false]);
	assert.equal(store.timelineWindowDetached, true);
});

test('a failed window open leaves the expanded timeline usable', async t => {
	const { store, timeline } = await setup(t);
	store.setReports([report]);
	store.selectReport(report.code, 3);
	store.timelineExpanded = true;
	await settle();
	t.mock.method(ipc, 'invoke', async () => ({ success: false, error: 'Window creation failed' }));
	await timeline.detachTimeline();
	assert.equal(store.timelineWindowDetached, false);
	assert.equal(store.timelineExpanded, true);
});

test('applying a detached snapshot does not start a selection or refetch the report', async t => {
	await setup(t);
	const detached = useReviewsStore(createPinia());
	await settle();
	const invoke = t.mock.method(ipc, 'invoke');
	detached.hydrateTimelineWindowContext({ reportCode: report.code, reportDetails: report, fightID: 3 });
	detached.hydrateTimelineWindowContext({ reportCode: report.code, reportDetails: report, fightID: 4 });
	await settle();
	assert.equal(detached.getSelectedFight.id, 4);
	assert.equal(detached.playback.request, null);
	assert.deepEqual(invoke.mock.calls.map(call => call.arguments[0]).sort(), [
		IPC_EVENTS.WCL_REQUEST_FIGHT_EVENTS, IPC_EVENTS.WCL_REQUEST_FIGHT_COOLDOWNS,
	].sort());
	detached.$dispose();
});

test('seeking in the main window replaces an earlier detached seek before readiness', async t => {
	const { store, playback, detachedAction, playerLoaded, calls } = await setup(t);
	playerLoaded.value = false;
	store.selectReport(report.code, 3);
	detachedAction({ type: 'seek', timestampSeconds: 5 });
	playback.seekToFightTimestamp(15);
	playerLoaded.value = true;
	playback.requestSelectedVideoPlayback();
	assert.equal(store.hasPendingTimelineWindowActions, false);
	await settle();
	assert.deepEqual(calls, [['seek', 620]]);
});

// Start at 2:30 in the pull, 12:35 on the first recording. No command
// changes the iframe here until changeState supplies the next sample.
async function delayedPlayer(t, initial = 'playing') {
	const view = await setup(t, videos, { delayed: true, detached: true });
	view.store.setReports([report]);
	view.store.selectReport(report.code, 3);
	await view.ready();
	view.changeState('playing', 605, first.id);
	view.changeState(initial, 755);
	await settle();
	view.calls.length = 0;
	return view;
}

const signals = {
	buffering: [['buffering', 755]],
	'stale pause': [['buffering', 755], ['paused', 755]],
	'stale playback': [['playing', 755], ['buffering', 755]],
	'paused landing': [['paused', 675], ['buffering', 675]],
	'playing landing': [['playing', 675]],
	'placeholder zero': [['buffering', 755], ['buffering', 0], ['playing', 675]],
};
for (const [label, events] of Object.entries(signals)) {
	for (const action of ['keyboard', 'offset', 'step', 'detached', 'recording', 'retry']) {
		test(`${action} follows the latest jump after ${label}`, async t => {
			const view = await delayedPlayer(t);
			const { store, session, playback, calls } = view;
			playback.seekToFightTimestamp(70);
			await settle();
			for (const event of events) view.changeState(...event);
			const playing = label !== 'paused landing';
			assert.equal(playback.currentFightCursor.value, 70 / 250);
			assert.equal(session.playing, playing);
			calls.length = 0;
			let expected = 75;
			switch (action) {
				case 'keyboard':
					view.hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
					view.advance(80);
					break;
				case 'offset':
					playback.setManualSyncOffset(1);
					assert.deepEqual(calls, [['seek', 676]]);
					expected = 70;
					break;
				case 'step':
					playback.stepFight(5);
					break;
				case 'detached':
					view.detachedAction({ type: 'step', seconds: 5 });
					break;
				case 'recording':
					playback.seekToFightTimestamp(140);
					await settle();
					store.selectVideo(late);
					expected = 140;
					break;
				case 'retry':
					view.error(150);
					view.advance(250);
					view.advance(1500);
					await view.ready();
					assert.deepEqual(calls.at(-1), ['load', first.id, playing, 675]);
					expected = 70;
					break;
			}
			await settle();
			if (action === 'recording') assert.deepEqual(calls.at(-1), ['load', late.id, true, 45]);
			assert.equal(playback.currentFightCursor.value, expected / 250);
			assert.equal(session.playing, playing || action === 'recording');
		});
	}
}

test('an older response cannot undo a second jump, then native transport takes over', async t => {
	const { playback, changeState, session, advance } = await delayedPlayer(t);
	playback.seekToFightTimestamp(70);
	await settle();
	playback.seekToFightTimestamp(120);
	await settle();
	changeState('paused', 675);
	assert.equal(session.videoSeconds, 725);
	assert.equal(session.playing, true);
	changeState('playing', 725.1);
	changeState('paused', 690);
	assert.equal(session.videoSeconds, 690);
	assert.equal(session.playing, false);
	changeState('playing', 710);
	changeState('ended', 900);
	assert.equal(playback.currentFightCursor.value, 1);
	assert.equal(session.playing, false);

	playback.seekToFightTimestamp(70);
	await settle();
	changeState('paused', 695);
	assert.equal(session.videoSeconds, 675);
	advance(10_000);
	assert.equal(session.videoSeconds, 695);
	changeState('paused', 696);
	assert.equal(session.videoSeconds, 696);
});

test('explicit Play and Pause survive stale callbacks at the correct time', async t => {
	const { playback, changeState, session, detachedAction } = await delayedPlayer(t, 'paused');
	playback.youtube.setPlaying(true);
	playback.seekToFightTimestamp(70);
	await settle();
	changeState('paused', 675);
	assert.equal(session.playing, true);
	detachedAction({ type: 'set-playing', playing: false });
	changeState('playing', 675);
	assert.equal(session.playing, false);
	changeState('paused', 675);
	changeState('playing', 676);
	assert.equal(session.playing, true);
	assert.equal(session.videoSeconds, 676);
});

test('Replay controls the incoming recording while Space still addresses the outgoing one', async t => {
	const { store, playback, calls, hotkeys, detachedAction, session, changeState, advance } = await delayedPlayer(t, 'paused');
	store.selectVideo(late);
	await settle();
	changeState('paused', 755, first.id);
	assert.equal(session.playing, true);
	hotkeys.handlePlayerHotkey({ code: 'Space' });
	assert.equal(session.playing, true);
	detachedAction({ type: 'set-playing', playing: false });
	assert.deepEqual(calls, [['load', late.id, true, 55], 'play', ['load', late.id, false, 55]]);
	playback.youtube.setPlaying(true);
	assert.deepEqual(calls.at(-1), ['load', late.id, true, 55]);
	changeState('buffering', 0, late.id);
	hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
	await settle();
	assert.equal(playback.getStreamTimestamp(late), 55);
	advance(80);
	assert.deepEqual(calls.at(-1), ['seek', 60]);
	assert.equal(playback.getStreamTimestamp(late), 60);
});

test('a skip retries if normal playback crosses the target and stops on a new jump', async t => {
	const { playback, hotkeys, calls, changeState, advance } = await delayedPlayer(t);
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	hotkeys.handlePlayerHotkey({ code: 'ArrowRight', altKey: true });
	advance(80);
	now += 1000;
	changeState('playing', 756);
	now += 200;
	advance(1200);
	assert.deepEqual(calls, [['seek', 756], ['seek', 756]]);
	playback.seekToFightTimestamp(70);
	await settle();
	advance(1200);
	assert.deepEqual(calls.slice(2), [['seek', 675], 'play']);
});

test('an ignored skip needs only one retry when the first tick is just past the target', async t => {
	const { hotkeys, calls, session, tick, advance } = await delayedPlayer(t);
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
	advance(80);
	now = 1200;
	tick(756.2);
	advance(1200);
	assert.deepEqual(calls, [['seek', 760], ['seek', 760]]);
	now += 62.5;
	tick(760.0625);
	now = 2400;
	tick(761.2);
	advance(1200);
	assert.equal(calls.length, 2);
	assert.equal(session.videoSeconds, 761.2);
});

test('buffering time does not count as playing through a short skip', async t => {
	const { hotkeys, calls, session, advance, changeState, changeRate, tick } = await delayedPlayer(t);
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	changeRate(2);
	hotkeys.handlePlayerHotkey({ code: 'ArrowRight', altKey: true });
	advance(80);
	now += 50;
	changeState('buffering', 755.1);
	now += 900;
	changeState('playing', 756.05);
	now += 250;
	tick(756.55);
	advance(1200);
	assert.deepEqual(calls, [['seek', 756]]);
	assert.equal(session.videoSeconds, 756.55);
});

test('playback rate changes count when detecting a naturally crossed skip', async t => {
	const { hotkeys, calls, advance, changeRate, tick } = await delayedPlayer(t);
	let now = 0;
	t.mock.method(performance, 'now', () => now);
	hotkeys.handlePlayerHotkey({ code: 'ArrowRight', altKey: true });
	advance(80);
	now = 100;
	changeRate(2);
	now = 550;
	tick(756);
	now = 1200;
	tick(757.3);
	advance(1200);
	assert.deepEqual(calls, [['seek', 756], ['seek', 756]]);
});

test('repeating a jump before landing accepts the next playing frame', async t => {
	const { playback, tick, session } = await delayedPlayer(t);
	for (let i = 0; i < 2; ++i) {
		playback.seekToFightTimestamp(70);
		await settle();
	}
	tick(675.05);
	tick(677.05);
	assert.equal(session.videoSeconds, 677.05);
});

test('holding Period follows the next playing frame even when the clock has advanced', async t => {
	const { hotkeys, tick, calls } = await delayedPlayer(t);
	const step = () => hotkeys.handlePlayerHotkey({ code: 'Period', repeat: true });
	step();
	const frame = 755 + 1 / 30;
	assert.deepEqual(calls.at(-1), ['seek', frame]);
	tick(frame + 0.0625);
	step();
	assert.deepEqual(calls.at(-1), ['seek', frame + 0.0625 + 1 / 30]);
});

test('a thumbnail still steps from the saved frame after the confirmation deadline', async t => {
	const view = await delayedPlayer(t, 'paused');
	view.playback.seekToPullTimestamp(4, 30);
	await settle();
	view.changeState('cued', 0, late.id);
	view.advance(10_000);
	view.hotkeys.handlePlayerHotkey({ code: 'Period' });
	assert.deepEqual(view.calls.at(-1), ['load', late.id, false, 535 + 1 / 30]);
});

test('a late thumbnail cannot pause a newer load on the same recording', async t => {
	const view = await delayedPlayer(t, 'paused');
	view.playback.seekToPullTimestamp(4, 30);
	await settle();
	view.changeState('buffering', 0, late.id);
	view.store.selectedFightID = 5;
	await settle();
	view.changeState('cued', 0);
	assert.equal(view.session.playing, true);
	view.playback.stepFight(5);
	await settle();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 1110]);
});

test('a new keypress postpones an older retry until the next batch is sent', async t => {
	const { hotkeys, advance, calls, timers } = await delayedPlayer(t);
	hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
	advance(80);
	const retry = [...timers].find(([, timer]) => timer.delay === 1200)[0];
	hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
	assert.equal(timers.has(retry), false);
	advance(80);
	assert.deepEqual(calls, [['seek', 760], ['seek', 765]]);
});

test('opposite keys in one batch leave an earlier pending skip intact', async t => {
	const { hotkeys, advance, calls } = await delayedPlayer(t, 'paused');
	const key = code => hotkeys.handlePlayerHotkey({ code });
	key('ArrowRight');
	key('ArrowLeft');
	advance(80);
	assert.deepEqual(calls, []);
	assert.equal(hotkeys.queuedSeekDeltaLabel.value, '');
	key('ArrowRight');
	advance(80);
	key('ArrowRight');
	key('ArrowLeft');
	advance(80);
	assert.deepEqual(calls, [['seek', 760]]);
	assert.equal(hotkeys.queuedSeekDeltaLabel.value, '+5s');
	advance(1200);
	assert.deepEqual(calls, [['seek', 760], ['seek', 760]]);
});

test('arrow and frame shortcuts at the video boundaries do not restart the seek', async t => {
	const { changeState, calls, hotkeys, advance } = await delayedPlayer(t, 'paused');
	for (const [time, arrow, frame] of [[0, 'ArrowLeft', 'Comma'], [2000, 'ArrowRight', 'Period']]) {
		changeState('paused', time);
		hotkeys.handlePlayerHotkey({ code: arrow });
		advance(80);
		assert.equal(hotkeys.queuedSeekDeltaLabel.value, '');
		hotkeys.handlePlayerHotkey({ code: frame });
	}
	assert.deepEqual(calls, []);
});

test('a skip clamped to the end of the recording stops without retrying', async t => {
	const view = await delayedPlayer(t);
	view.tick(1999.9);
	view.hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
	view.advance(80);
	view.changeState('ended', 2000);
	view.advance(1200);
	assert.deepEqual(view.calls, [['seek', 2000]]);
	assert.equal(view.session.playing, false);
});

test('holding frame step after a delayed jump waits for each new frame', async t => {
	const { playback, hotkeys, calls, player } = await delayedPlayer(t, 'paused');
	playback.seekToFightTimestamp(70);
	await settle();
	const step = () => hotkeys.handlePlayerHotkey({ code: 'Period', repeat: true });
	step();
	step();
	const frame = 675 + 1 / 30;
	assert.deepEqual(calls, [['seek', 675], ['seek', frame], ['seek', frame]]);
	player.value._player.getCurrentTime = () => frame;
	step();
	step();
	assert.equal(calls.at(-1)[1], frame + 1 / 30);
});

test('a recording opened at zero follows the first real tick, even if it is already playing', async t => {
	const view = await setup(t, videos, { delayed: true });
	await view.store.openVideoFromDeepLink(late.id, 0);
	await view.ready();
	view.changeState('playing', 0.1, late.id);
	assert.equal(view.session.videoSeconds, 0.1);
	view.changeState('playing', 2.4);
	assert.equal(view.session.videoSeconds, 2.4);
});

test('a paused cue at zero still moves its thumbnail on a skip before startup', async t => {
	const view = await setup(t, videos, { delayed: true });
	await view.store.openVideoFromDeepLink(late.id, 0);
	await view.ready();
	view.leave();
	view.mount();
	await view.ready();
	view.changeState('unstarted', 0, late.id);
	view.hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
	view.advance(80);
	assert.deepEqual(view.calls.at(-1), ['load', late.id, false, 5]);
	view.changeState('buffering', 0);
	view.hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
	view.advance(80);
	assert.deepEqual(view.calls.at(-1), ['load', late.id, false, 10]);
});

for (const code of [2, 100, 101, 150, 153]) {
	test(`an outgoing YouTube error ${code} cannot freeze the next recording or consume its retry`, async t => {
		const view = await delayedPlayer(t);
		view.store.selectVideo(late);
		await settle();
		view.error(code);
		view.changeState('paused', 755, first.id);
		assert.equal(view.session.playing, true);
		view.changeState('playing', 55, late.id);
		view.tick(55.1);
		view.advance(1500);
		view.advance(10000);
		assert.equal(view.playback.youtube.reloadRevision.value, 0);
		assert.equal(view.playerPlaying.value, true);
		view.tick(64);
		assert.equal(view.session.fightSeconds, 159);
		view.changeState('paused', 65);
		assert.equal(view.session.fightSeconds, 160);
		assert.equal(view.session.playing, false);
		view.error(153);
		view.advance(1500);
		assert.equal(view.playback.youtube.reloadRevision.value, 1);
	});
}

for (const seconds of [0, 55]) {
	test(`a playing frame frozen at the requested ${seconds}s cannot dismiss a switch error`, async t => {
		const view = await delayedPlayer(t);
		await view.store.openVideoFromDeepLink(late.id, seconds);
		await settle();
		assert.deepEqual(view.calls.at(-1), ['load', late.id, true, seconds]);
		view.error(153);
		view.changeState('playing', seconds, late.id);
		view.tick(seconds);
		view.advance(10000);
		view.advance(1500);
		assert.equal(view.playback.youtube.reloadRevision.value, 1);
		await view.ready();
		assert.deepEqual(view.calls.at(-1), ['load', late.id, true, seconds]);
	});
}

test('a placeholder pause after a frozen landing keeps the requested retry time', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.error(153);
	view.changeState('playing', 55, late.id);
	view.changeState('paused', 0);
	assert.equal(view.session.videoSeconds, 55);
	view.advance(10000);
	view.advance(1500);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 55]);
});

test('Play before the ID change restarts the clock and marker checks on the first matching tick', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.error(100);
	view.changeState('playing', 755, first.id);
	assert.equal(view.playerPlaying.value, false);
	view.player.value._player.getVideoData = () => ({ video_id: late.id });
	view.tick(55);
	assert.equal(view.playerPlaying.value, true);
	view.tick(59);
	assert.equal(view.session.videoSeconds, 59);
	view.error(153);
	view.tick(60);
	view.advance(250);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
	assert.equal(view.session.fightSeconds, 155);
});

for (const code of [100, 153]) {
	test(`a late error ${code} after the first frame does not stop an advancing recording`, async t => {
		const view = await delayedPlayer(t);
		view.store.selectVideo(late);
		await settle();
		view.changeState('playing', 55, late.id);
		view.error(code);
		view.tick(55);
		view.tick(55.25);
		assert.equal(view.session.videoSeconds, 55.25);
		view.advance(250);
		view.advance(1500);
		view.tick(64);
		assert.equal(view.session.fightSeconds, 159);
		assert.equal(view.playback.youtube.reloadRevision.value, 0);
		assert.equal(view.playerPlaying.value, true);
		view.changeState('paused', 65);
		assert.equal(view.session.fightSeconds, 160);
		assert.equal(view.session.playing, false);
	});
}

test('a reported playing state without advancing time still gets one embed retry', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.changeState('playing', 55, late.id);
	view.error(153);
	view.tick(55);
	view.advance(250);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 1);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 55]);
});

test('a delayed error cannot reset the clock to a failed iframe placeholder', async t => {
	const view = await delayedPlayer(t);
	view.error(100);
	view.changeState('paused', 0);
	view.advance(250);
	assert.equal(view.session.videoSeconds, 755);
	assert.equal(view.session.playing, false);
});

test('a seek, switch or unmount supersedes a playing iframe error check', async t => {
	const view = await delayedPlayer(t);
	view.error(153);
	view.playback.seekToFightTimestamp(70);
	await settle();
	view.advance(250);
	view.advance(1500);
	view.tick(675);
	assert.equal(view.session.fightSeconds, 70);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
	view.tick(755);
	view.error(153);
	view.store.selectVideo(late);
	await settle();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 55]);
	view.advance(250);
	view.advance(10000);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
	view.changeState('playing', 55, late.id);
	view.error(153);
	view.leave();
	view.advance(250);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
});

test('a second paused seek during a switch still ignores errors from the outgoing recording', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.playback.youtube.setPlaying(false);
	view.playback.seekToFightTimestamp(165);
	await settle();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, false, 70]);
	view.error(153);
	view.changeState('cued', 0, late.id);
	view.advance(10000);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
	assert.equal(view.session.videoSeconds, 70);
	assert.equal(view.session.playing, false);
	view.changeState('playing', 70, late.id);
	view.tick(75);
	assert.equal(view.session.fightSeconds, 170);
});

test('a playing seek after the ID changes still belongs to the unconfirmed switch', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.changeState('buffering', 0, late.id);
	view.playback.seekToFightTimestamp(165);
	await settle();
	view.error(153);
	view.changeState('playing', 70);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
	view.tick(75);
	assert.equal(view.session.fightSeconds, 170);
});

test('the new video ID can arrive before the previous error and first confirmed frame', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.changeState('unstarted', 0, late.id);
	view.error(100);
	view.changeState('paused', 0);
	assert.equal(view.session.videoSeconds, 55);
	view.changeState('playing', 55);
	view.tick(58);
	assert.equal(view.session.fightSeconds, 153);
	assert.equal(view.playerPlaying.value, true);
	view.error(100);
	view.advance(250);
	assert.equal(view.session.playing, false);
	view.changeState('paused', 0);
	assert.equal(view.session.videoSeconds, 58);
	view.changeState('playing', 760, first.id);
	assert.equal(view.session.playing, false);
	view.changeState('playing', 59, late.id);
	view.tick(60);
	assert.equal(view.session.fightSeconds, 155);
});

test('a late start can recover after an ambiguous switch error timed out', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.error(100);
	view.advance(10000);
	assert.equal(view.session.playing, false);
	view.changeState('playing', 55, late.id);
	assert.equal(view.playerPlaying.value, true);
	view.tick(58);
	assert.equal(view.session.fightSeconds, 153);
});

test('if the requested recording never appears, the switch reports the unresolved error', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.error(100);
	view.advance(10000);
	assert.equal(view.session.playing, false);
	assert.equal(view.session.videoSeconds, 55);
	assert.equal(view.playerPlaying.value, false);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
});

test('a destination that reports its ID but stalls on a placeholder still gets an embed retry', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	// An earlier error from the outgoing recording must not mask this one.
	view.error(100);
	view.changeState('unstarted', 0, late.id);
	view.error(153);
	view.changeState('paused', 0);
	view.advance(10000);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 1);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 55]);
});

test('a playing placeholder that never advances cannot confirm a failed switch', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.changeState('playing', 0, late.id);
	view.error(153);
	view.advance(250);
	view.advance(10000);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 1);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 55]);
});

test('a late switch error cannot override a moving video that landed outside seek tolerance', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.error(153);
	view.changeState('playing', 56, late.id);
	view.tick(60);
	view.advance(10000);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
	assert.equal(view.session.videoSeconds, 60);
	view.tick(61);
	assert.equal(view.session.fightSeconds, 156);
});

test('a switch that starts late without another Play event keeps its clock', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.changeState('playing', 0, late.id);
	view.error(153);
	view.advance(250);
	view.setTime(55);
	view.advance(10000);
	view.tick(60);
	assert.equal(view.session.fightSeconds, 155);
});

test('a switched iframe can briefly keep the previous playing time before starting earlier', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.changeState('playing', 755, late.id);
	view.error(100);
	view.changeState('playing', 55, late.id);
	view.advance(250);
	view.tick(56);
	assert.equal(view.session.fightSeconds, 151);
});

test('a failed switch with an empty iframe ID still has one bounded embed retry', async t => {
	const view = await delayedPlayer(t);
	view.store.selectVideo(late);
	await settle();
	view.changeState('unstarted', 0, null);
	view.error(153);
	view.advance(10000);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 1);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 55]);
	view.error(150);
	view.advance(10000);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 1);
	assert.equal(view.session.playing, false);
});

test('navigation during an embed retry only loads the final destination into the replacement', async t => {
	const view = await delayedPlayer(t);
	view.error(153);
	view.advance(250);
	await view.store.openVideoFromDeepLink(first.id, 665);
	await settle();
	view.playback.stepFight(5);
	view.playback.youtube.setPlaying(false);
	await settle();
	assert.deepEqual(view.calls, []);
	assert.equal(view.session.fightSeconds, 65);
	view.advance(1500);
	await view.ready();
	assert.deepEqual(view.calls.filter(Array.isArray), [['load', first.id, false, 670]]);
});

test('a different video can start immediately during an embed retry', async t => {
	const view = await delayedPlayer(t);
	view.error(150);
	view.advance(250);
	view.store.selectVideo(late);
	await settle();
	view.advance(1500);
	assert.deepEqual(view.calls, [['load', late.id, true, 55]]);
	assert.equal(view.playback.youtube.reloadRevision.value, 0);
	view.changeState('playing', 55, late.id);
	view.tick(56);
	assert.equal(view.session.fightSeconds, 151);
});

test('a late pause from a failed iframe cannot overwrite the jump being retried', async t => {
	const view = await delayedPlayer(t);
	view.playback.seekToFightTimestamp(82);
	await settle();
	view.error(153);
	view.advance(250);
	view.changeState('paused', 755);
	view.advance(1500);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', first.id, true, 687]);
});

test('a delayed recording error retries the current link once, keeping its exact time', async t => {
	const view = await setup(t, videos, { delayed: true });
	await view.store.openVideoFromDeepLink(late.id, 923);
	await view.ready();
	view.error(153);
	view.advance(1500);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 923]);
	view.changeState('playing', 923.2, late.id);
	assert.equal(view.session.videoSeconds, 923.2);
	view.error(150);
	view.advance(250);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 1);
	assert.equal(view.session.playing, false);
	view.leave();
	view.mount();
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, false, 923.2]);
});

test('a paused skip is retried by the new iframe only', async t => {
	const view = await delayedPlayer(t, 'paused');
	view.hotkeys.handlePlayerHotkey({ code: 'ArrowRight' });
	view.advance(80);
	view.error(150);
	view.advance(1200);
	view.advance(1500);
	await view.ready();
	assert.deepEqual(view.calls.filter(Array.isArray), [['seek', 760], ['load', first.id, false, 760]]);
});

test('reopening Reviews on an uncovered detached seek restores the last playable frame', async t => {
	const view = await setup(t, { byId: { late } }, { delayed: true, detached: true });
	view.store.setReports([report]);
	view.store.selectReport(report.code, 3);
	await view.ready();
	view.changeState('playing', 0, late.id);
	view.playback.seekToFightTimestamp(150);
	await settle();
	view.changeState('paused', 55);
	view.leave();
	view.calls.length = 0;
	view.detachedAction({ type: 'seek', timestampSeconds: 20 });
	view.mount();
	await view.ready();
	assert.equal(view.session.fightSeconds, 150);
	assert.equal(view.session.syncUnavailable, false);
	assert.deepEqual(view.calls, ['mute', ['load', late.id, false, 55]]);
});

test('stepping during a detached pull switch cannot restore the previous pull clock', async t => {
	const view = await setup(t, { byId: { late } }, { delayed: true, detached: true });
	view.store.setReports([report]);
	view.store.selectReport(report.code, 4);
	await view.ready();
	view.changeState('playing', 505, late.id);
	view.changeState('paused', 555);
	view.leave();
	view.detachedAction({ type: 'seek-pull', fightID: 3, timestampSeconds: 20 });
	view.mount();
	view.detachedAction({ type: 'step', seconds: 5 });
	await view.ready();
	assert.equal(view.session.fightSeconds, 25);
	assert.equal(view.session.syncUnavailable, true);
	assert.deepEqual(view.calls.at(-1), ['load', late.id, false, 0]);
});

test('a slow settings read supplies the offset before the first pull is dispatched', async t => {
	const lookup = Promise.withResolvers();
	const view = await setup(t, videos, { delayed: true, preferences: { get: () => lookup.promise } });
	view.store.selectReport(report.code, 3);
	await view.ready();
	assert.deepEqual(view.calls, ['mute']);
	lookup.resolve({ first: 3.5 });
	await settle();
	assert.deepEqual(view.calls, ['mute', ['load', first.id, true, 608.5]]);
	assert.equal(view.session.fightSeconds, 0);
});

test('an offset arriving late can keep the selected recording at the start of the pull', async t => {
	const lookup = Promise.withResolvers();
	const view = await setup(t, videos, { delayed: true, preferences: { get: () => lookup.promise } });
	view.store.setReports([report]);
	view.store.selectVideo(late);
	view.store.selectReport(report.code, 3);
	await view.ready();
	lookup.resolve({ late: 100 });
	await settle();
	assert.deepEqual(view.calls, ['mute', ['load', late.id, true, 5]]);
});

test('after a failed settings read a reset retries without erasing other offsets', async t => {
	const retry = Promise.withResolvers();
	const preferences = {
		get: t.mock.fn(() => retry.promise),
		set: t.mock.fn(async () => {}),
	};
	preferences.get.mock.mockImplementationOnce(async () => { throw new Error('Offline'); });
	const view = await setup(t, videos, { delayed: true, preferences });
	view.store.selectReport(report.code, 3);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', first.id, true, 605]);
	view.playback.setManualSyncOffset(0);
	assert.equal(preferences.set.mock.callCount(), 0);
	retry.resolve({ first: 10, late: -5 });
	await settle();
	assert.deepEqual(preferences.set.mock.calls[0].arguments, ['reviewVideoManualSyncOffsets', { late: -5 }]);
});

test('early offset edits survive a remount without overwriting other recordings', async t => {
	const lookup = Promise.withResolvers();
	const writes = [];
	const preferences = {
		get: t.mock.fn(() => lookup.promise),
		async set(key, offsets) { writes.push([key, structuredClone(offsets)]); },
	};
	const view = await setup(t, videos, { delayed: true, preferences });
	view.store.selectReport(report.code, 3);
	await settle();
	view.leave();
	view.mount();
	await settle();
	view.playback.setManualSyncOffset(3);
	await view.ready();
	assert.equal(preferences.get.mock.callCount(), 1);
	assert.deepEqual(writes, []);
	lookup.resolve({ first: 10, late: -5 });
	await settle();
	assert.equal(view.session.manualOffsetSeconds, 3);
	assert.deepEqual(writes, [['reviewVideoManualSyncOffsets', { first: 3, late: -5 }]]);
	assert.deepEqual(view.calls.at(-1), ['load', first.id, false, 608]);
});

test('the detached timeline follows recording availability without a mounted Reviews player', async t => {
	const view = await delayedPlayer(t);
	view.changeState('paused', 685);
	await settle();
	view.leave();
	view.calls.length = 0;
	view.sent.length = 0;
	view.store.youtubeVideoInfo = { byId: { late } };
	await settle();
	const latest = () => view.sent.findLast(([key]) => key === IPC_EVENTS.TIMELINE_WINDOW_CONTEXT_SET)?.[1];
	assert.equal(view.session.videoID, null);
	assert.equal(view.session.fightSeconds, 80);
	assert.equal(latest()?.hasRecording, false);
	assert.equal(latest().cursorPercent, 80 / 250);
	view.store.youtubeVideoInfo = videos;
	await settle();
	assert.equal(view.session.videoID, first.id);
	assert.equal(latest()?.hasRecording, true);
	assert.equal(latest().playing, false);
	assert.deepEqual(view.calls, []);
	view.detachedAction({ type: 'set-playing', playing: true });
	view.mount();
	await view.ready();
	assert.deepEqual(view.calls, ['mute', ['load', first.id, true, 685]]);
});

test('a reopened tab can step through a missing recording and cue the recording when it appears', async t => {
	const view = await delayedPlayer(t);
	view.leave();
	view.store.youtubeVideoInfo = { byId: {} };
	await settle();
	view.detachedAction({ type: 'step', seconds: 5 });
	view.mount();
	await view.ready();
	assert.equal(view.session.fightSeconds, 155);
	view.store.youtubeVideoInfo = { byId: { late } };
	await settle();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, false, 60]);
});

test('a detached step after leaving Reviews uses the saved offset and stays paused', async t => {
	const view = await delayedPlayer(t);
	view.playback.setManualSyncOffset(10);
	view.changeState('playing', 765);
	await settle();
	view.leave();
	await settle();
	assert.deepEqual(view.sent.at(-1), [IPC_EVENTS.TIMELINE_WINDOW_PLAYBACK_SET, false]);
	view.detachedAction({ type: 'step', seconds: 5 });
	view.mount();
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', first.id, false, 770]);
	assert.equal(view.playback.currentFightCursor.value, 155 / 250);
	view.leave();
	view.detachedAction({ type: 'set-playing', playing: true });
	view.mount();
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', first.id, true, 770]);
});

// Keep a rejected slider position out of the map even if the main clock
// never changes. The rendered Replay owns a preview only during a drag.
test('Replay rejects an uncovered drag and applies two rapid steps from the shared cursor', async t => {
	const view = await setup(t, { byId: { late } }, { delayed: true });
	const { store, playback, session } = view;
	store.setReports([report]);
	store.selectReport(report.code, 3);
	await view.ready();
	view.changeState('playing', 0, late.id);
	playback.seekToFightTimestamp(130);
	await settle();
	assert.equal(playback.syncPrototypeStatus.value, '');

	const { default: Replay } = await vite.ssrLoadModule('/renderer/components/ReviewReplay.vue');
	const { reviewTimelinePlaybackKey } = await vite.ssrLoadModule('/renderer/composables/useReviewTimelinePlayback.ts');
	const invoke = ipc.invoke;
	t.mock.method(ipc, 'invoke', async (key, ...args) => key === IPC_EVENTS.WCL_REQUEST_FIGHT_REPLAY
		? { success: true, data: { duration: 250_000, actors: [], casts: [] } }
		: invoke(key, ...args));
	const renderer = createRenderer({ createComment: () => ({}), insert() {}, remove() {} });
	let controls;
	const app = renderer.createApp({
		setup() {
			controls = Replay.setup({ reportCode: report.code, fightID: 3 }, {
				expose() {},
				emit(type, seconds) {
					if (type === 'seek') playback.seekToFightTimestamp(seconds);
					if (type === 'step') playback.stepFight(seconds);
				},
			});
			return () => null;
		},
	});
	app.use(view.pinia);
	app.provide(ssrContextKey, {});
	app.provide(reviewTimelinePlaybackKey, {
		cursorPercent: playback.currentFightCursor, playing: playback.playbackRequested, hasRecording: view.hasRecording,
	});
	app.mount({});
	t.after(() => app.unmount());
	await settle();
	controls.previewSeek({ target: { value: '20000' } });
	assert.equal(controls.timestamp.value, 20_000);
	controls.seek(20_000);
	await settle();
	view.changeState('paused', 0);
	assert.equal(controls.timestamp.value, 130_000);
	assert.equal(session.playing, true);
	controls.seekBy(5);
	controls.seekBy(5);
	await settle();
	assert.equal(controls.timestamp.value, 140_000);
	assert.equal(session.videoSeconds, 45);
	controls.previewSeek({ target: { value: '210000' } });
	view.changeState('playing', 45);
	view.changeState('playing', 46);
	controls.cancelSeekPreview();
	assert.equal(controls.timestamp.value, 141_000);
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

async function mockSyncFrames(t) {
	const marker = await vite.ssrLoadModule('/reviewSyncMarker.ts');
	const data = new Uint8ClampedArray(4 * 48 * 4);
	globalThis.Image = class {
		naturalWidth = 4;
		naturalHeight = 48;
		set src(value) { this.onload(); }
	};
	const previousDocument = globalThis.document;
	globalThis.document = {
		...previousDocument,
		createElement: () => ({ getContext: () => ({
			drawImage() {},
			getImageData: () => ({ width: 4, height: 48, data }),
		}) }),
	};
	t.after(() => {
		delete globalThis.Image;
		if (previousDocument && globalThis.document) globalThis.document = previousDocument;
		else delete globalThis.document;
	});
	const bounds = y => marker.getDisplayedReviewSyncMarkerBounds({ x: 0, y, width: 640, height: 360 });
	function draw(timestamp) {
		const symbols = marker.encodeReviewSyncMarkerPayload(timestamp);
		const luminance = [23, 95, 166, 246];
		// Each output row averages three rows of the 1080p overlay. Only the first
		// two columns of this crop contain the strip at 360p.
		for (let y = 0; y < 48; y++) {
			let total = 0;
			for (let row = 3 * y; row < 3 * y + 3; row++) {
				total += luminance[symbols[Math.floor((row - 4) / 8)]] ?? 30;
			}
			data.fill(Math.round(total / 3), 16 * y, 16 * y + 8);
		}
	}
	return { bounds, draw };
}

test('360p sync strip survives half-pixel vertical placement without accepting a blank frame', async t => {
	const { decodeReviewSyncMarkerImage } = await vite.ssrLoadModule('/renderer/reviewSyncMarkerDecoder.ts');
	const { bounds, draw } = await mockSyncFrames(t);
	const timestamp = 1788957897700;
	await assert.rejects(decodeReviewSyncMarkerImage('blank', bounds(0), timestamp), /not detected/);
	draw(timestamp);
	for (const shift of [-0.5, 0, 0.5]) {
		const result = await decodeReviewSyncMarkerImage('strip', bounds(shift), timestamp);
		assert.equal(result.timestampMs, timestamp);
	}
});

async function markerReader(t, playback) {
	const { draw, bounds } = await mockSyncFrames(t);
	let now = Date.now();
	t.mock.method(Date, 'now', () => now);
	const invoke = ipc.invoke;
	t.mock.method(ipc, 'invoke', async (channel, ...args) => channel === IPC_EVENTS.REVIEW_SYNC_CAPTURE_VIDEO_FRAME ? {
		dataUrl: 'strip', markerBounds: bounds(0), captureStartedAtMs: now, captureFinishedAtMs: now,
	} : invoke(channel, ...args));
	return async function readFrames(timestamp, count = 2) {
		draw(timestamp);
		for (let i = 0; i < count; i++) {
			now += 250;
			await playback.captureReviewSyncMarker('player-state');
		}
	};
}

test('two coherent frames correct a paused jump and the corrected frames verify it', async t => {
	const { store, playback, calls, timers, changeState } = await setup(t);
	const readPair = await markerReader(t, playback);
	store.selectReport(report.code, 3);
	await settle();
	changeState('paused');
	calls.length = 0;
	playback.seekToFightTimestamp(20);
	await settle();
	assert.deepEqual(calls, [['seek', 625]]);
	assert.ok([...timers.values()].some(timer => timer.delay === 150));
	await readPair(1_622_000);
	assert.deepEqual(calls, [['seek', 625], ['seek', 623]]);
	await readPair(1_620_000);
	assert.deepEqual(calls, [['seek', 625], ['seek', 623]]);
	assert.equal(playback.currentFightCursor.value, 20 / 250);
	assert.equal(playback.syncPrototypeStatus.value, '');
});

for (const [stale, step, time, marker] of [
	['picture', 5, 760, 1_750_000],
	['picture on a short scrub', 0.1, 755.1, 1_750_000],
	['player time', -5, 755, 1_745_000],
]) {
	test(`a stale paused ${stale} cannot change the offset during a step`, async t => {
		const view = await delayedPlayer(t, 'paused');
		const read = await markerReader(t, view.playback);
		view.playback.seekToFightTimestamp(150);
		await settle();
		await read(1_750_000);
		const anchor = view.session.anchor;
		assert.ok(anchor);
		view.calls.length = 0;
		view.playback.stepFight(step);
		await settle();
		view.changeState('paused', time);
		await read(marker);
		assert.deepEqual(view.calls, [['seek', 755 + step]]);
		assert.equal(view.session.anchor, anchor);
		view.changeState('paused', 755 + step);
		await read(1_750_000 + step * 1000);
		assert.equal(view.session.anchor.timestampMs, 1_750_000 + step * 1000);
		assert.equal(view.session.fightSeconds, 150 + step);
	});
}

test('a first calibration can correct a real offset equal to the step size', async t => {
	const view = await delayedPlayer(t, 'paused');
	const read = await markerReader(t, view.playback);
	view.playback.stepFight(5);
	await settle();
	view.changeState('paused', 760);
	await read(1_750_000);
	assert.deepEqual(view.calls, [['seek', 760], ['seek', 765]]);
	view.changeState('paused', 765);
	await read(1_755_000);
	assert.equal(view.session.fightSeconds, 155);
});

test('a paused correction ignores the old picture until the adjusted frame is painted', async t => {
	const view = await delayedPlayer(t, 'paused');
	const read = await markerReader(t, view.playback);
	view.playback.seekToFightTimestamp(70);
	await settle();
	view.changeState('paused', 675);
	await read(1_670_500);
	view.changeState('paused', 674.5);
	await read(1_670_500);
	await read(1_670_000);
	assert.deepEqual(view.calls, [['seek', 675], ['seek', 674.5]]);
	assert.equal(view.session.fightSeconds, 70);
});

test('a retried pull load still corrects a two-second marker error', async t => {
	const view = await delayedPlayer(t);
	const readPair = await markerReader(t, view.playback);
	view.playback.seekToPullTimestamp(4, 70);
	await settle();
	view.error(153);
	view.advance(10000);
	view.advance(1500);
	assert.equal(view.playback.youtube.reloadRevision.value, 1);
	await view.ready();
	assert.deepEqual(view.calls.at(-1), ['load', late.id, true, 575]);
	view.changeState('playing', 575, late.id);
	await readPair(2_272_000);
	assert.deepEqual(view.calls.at(-1), ['seek', 573]);
	assert.equal(view.session.fightSeconds, 70);
});

test('a native scrub after landing supersedes marker correction for the previous jump', async t => {
	const view = await delayedPlayer(t, 'paused');
	const readPair = await markerReader(t, view.playback);
	view.playback.seekToFightTimestamp(70);
	await settle();
	view.changeState('paused', 675);
	view.changeState('buffering', 675);
	view.changeState('paused', 690);
	await readPair(1_685_000);
	assert.deepEqual(view.calls, [['seek', 675]]);
	assert.equal(view.session.fightSeconds, 85);
});

test('a marker read notices a paused YouTube scrub without a time event', async t => {
	const view = await delayedPlayer(t, 'paused');
	const read = await markerReader(t, view.playback);
	view.playback.seekToFightTimestamp(70);
	await settle();
	view.setTime(675);
	await read(1_670_000, 1);
	view.setTime(695);
	await read(1_690_000);
	assert.deepEqual(view.calls, [['seek', 675]]);
	assert.equal(view.session.fightSeconds, 90);
});

test('a late marker cannot restart a jump that timed out on a different frame', async t => {
	const view = await delayedPlayer(t, 'paused');
	const read = await markerReader(t, view.playback);
	view.playback.seekToFightTimestamp(70);
	await settle();
	view.setTime(695);
	view.advance(10_000);
	assert.equal(view.session.fightSeconds, 90);
	await read(1_690_000);
	assert.deepEqual(view.calls, [['seek', 675]]);
	assert.equal(view.session.fightSeconds, 90);
});

test('marker observations from two iframes cannot confirm a correction together', async t => {
	const view = await delayedPlayer(t, 'paused');
	const read = await markerReader(t, view.playback);
	view.playback.seekToFightTimestamp(70);
	await settle();
	view.changeState('paused', 675);
	await read(1_672_000, 1);
	view.error(150);
	view.advance(1500);
	await view.ready();
	view.changeState('playing', 675, first.id);
	await read(1_672_000, 1);
	assert.deepEqual(view.calls.at(-1), ['load', first.id, false, 675]);
	await read(1_672_000, 1);
	assert.deepEqual(view.calls.at(-1), ['seek', 673]);
});

test('an old marker read cannot fail a newer seek on the same video', async t => {
	const { store, playback, calls, timers, changeState } = await setup(t);
	store.selectReport(report.code, 3);
	await settle();
	changeState('paused');
	const lookup = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', () => lookup.promise);
	const capture = playback.captureReviewSyncMarker('manual');
	playback.seekToFightTimestamp(45);
	await settle();
	lookup.reject(new Error('Old capture'));
	await capture;
	assert.equal(playback.syncPrototypeStatus.value, '');
	assert.deepEqual(calls.at(-1), ['seek', 650]);
	assert.ok([...timers.values()].some(timer => timer.delay === 150));
});

test('an in-flight sync read is discarded when its iframe fails before a retry', async t => {
	const { playback, error } = await setup(t);
	const lookup = Promise.withResolvers();
	t.mock.method(ipc, 'invoke', () => lookup.promise);
	const capture = playback.captureReviewSyncMarker('manual');
	error(153);
	lookup.reject(new Error('Old capture'));
	await capture;
	assert.equal(playback.syncPrototypeStatus.value, '');
	assert.equal(playback.isSyncPrototypeCapturing.value, false);
});

test('a delayed sync failure from the previous video stays off the new video', async t => {
	const { store, playback } = await setup(t);
	let rejectCapture;
	const pending = new Promise((resolve, reject) => { rejectCapture = reject; });
	t.mock.method(ipc, 'invoke', () => pending);
	const capture = playback.captureReviewSyncMarker('manual');
	assert.equal(playback.isSyncPrototypeCapturing.value, true);
	store.selectVideo(late);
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

test('an unresponsive embed can be retried and cannot take over when it finally loads', async t => {
	const view = await setup(t, videos, { delayed: true });
	view.session.video = videos.byId.first;
	view.session.setPosition(40, false);
	view.iframe.value = { id: 'waiting' };
	await settle();
	view.advance(15000);
	assert.equal(view.playback.youtube.loadFailed.value, true);
	assert.equal(view.player.value.destroyed, true);
	await view.playerReady();
	assert.equal(view.playerLoaded.value, false);
	view.playback.youtube.reload();
	await view.ready();
	view.advance(15000);
	assert.equal(view.playback.youtube.loadFailed.value, false);
	assert.equal(view.playerLoaded.value, true);
	assert.deepEqual(view.calls.filter(Array.isArray), [['load', first.id, false, 40]]);
});

test('a stalled YouTube script exposes a retry and restores the selected recording', async t => {
	const view = await setup(t, videos, { delayed: true });
	const api = window.YT;
	delete window.YT;
	const scripts = [];
	document.createElement = () => ({});
	document.head = { appendChild: script => scripts.push(script) };
	view.session.video = videos.byId.first;
	view.session.setPosition(40, false);
	view.iframe.value = { id: 'waiting' };
	await settle();
	view.advance(15000);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(view.playback.youtube.loadFailed.value, true);
	view.playback.youtube.reload();
	view.iframe.value = { id: 'retry' };
	await settle();
	assert.equal(scripts.length, 2);
	assert.equal(view.playback.youtube.loadFailed.value, false);
	window.YT = api;
	window.onYouTubeIframeAPIReady();
	await new Promise(resolve => setImmediate(resolve));
	await view.playerReady();
	assert.deepEqual(view.calls.filter(Array.isArray), [['load', first.id, false, 40]]);
});

test('reopening Reviews retries a failed YouTube script once and shares an in-flight load', async t => {
	const { default: Player } = await vite.ssrLoadModule('/renderer/yt-player.ts');
	const scripts = [];
	const errors = [];
	const players = [];
	globalThis.window = { setTimeout, clearTimeout };
	globalThis.document = {
		createElement: () => ({}),
		getElementsByTagName: () => scripts,
		head: { appendChild: script => scripts.push(script) },
	};
	t.after(() => {
		delete globalThis.window;
		delete globalThis.document;
	});
	const open = id => new Player({ id }).on('error', error => errors.push(error));
	const failed = open('first');
	scripts[0].onerror();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(errors.length, 1);
	assert.equal(failed.destroyed, true);
	const closed = open('second');
	closed.destroy();
	const active = open('third');
	assert.equal(scripts.length, 2);
	window.YT = { Player: class {
		constructor(id) { players.push(id); }
		destroy() {}
	} };
	scripts[1].onload();
	window.onYouTubeIframeAPIReady();
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(players, ['third']);
	assert.equal(errors.length, 1);
	active.destroy();
});

test('YouTube readiness, timers and retries are scoped to the selected video', async t => {
	const { useReviewYoutubePlayer } = await vite.ssrLoadModule('/renderer/composables/useReviewYoutubePlayer.ts');
	const loads = [];
	const timers = new Map();
	const intervals = new Set();
	let state = 5;
	let time = 0;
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
			getPlayerState() { return state; }
			getPlaybackRate() { return 1; }
			getCurrentTime() { return time; }
			getVideoData() { return { video_id: session.videoID }; }
			loadVideoById(...args) { loads.push(args); }
			cueVideoById(...args) { loads.push(['cue', ...args]); }
			destroy() {}
		} },
	};
	const iframe = ref(null);
	const { useReviewPlaybackSession } = await vite.ssrLoadModule('/renderer/composables/useReviewPlaybackSession.ts');
	const session = useReviewPlaybackSession(ref(0), ref(0));
	session.video = first;
	const noop = () => {};
	let youtube;
	const app = createRenderer({ createComment: () => ({}), insert() {}, remove() {} }).createApp({
		setup() {
			youtube = useReviewYoutubePlayer({
				iframe, session,
				onBeforePlayerChange: noop, onPlaybackError: noop,
				onStateChange: noop, onPosition: noop, onSeekTimeout: noop,
				revealControls: noop, keepControlsVisible: noop,
				onReady: () => youtube.dispatchSeek(42, { play: true }),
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
	youtube.dispatchSeek(120, { play: false });
	youtube.dispatchSeek(session.videoSeconds + 5);
	assert.deepEqual(loads.at(-1), ['cue', 'first', 125]);
	assert.equal(session.videoSeconds, 125);
	assert.equal(youtube.player.value.getCurrentTime(), 0);
	const changeState = code => {
		state = code;
		events.onStateChange({ data: code });
	};
	changeState(5);
	// A thumbnail can outlive the normal stale-frame guard.
	advance(10000);
	for (const code of [-1, 3, 1]) {
		changeState(code);
		assert.equal(session.videoSeconds, 125);
		assert.equal(youtube.player.value.getCurrentTime(), 0);
	}
	time = 125.1;
	changeState(1);
	assert.equal(session.videoSeconds, 125.1);
	time = 0;
	changeState(2);
	assert.equal(session.videoSeconds, 0);

	events.onError({ data: 150 });
	advance(1500);
	assert.equal(youtube.reloadRevision.value, 1);
	await recreate();
	advance(2000);
	events.onError({ data: 150 });
	advance(1500);
	assert.equal(youtube.reloadRevision.value, 1);

	session.video = { id: 'second' };
	await nextTick();
	youtube.dispatchSeek(12, { play: true });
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

	session.video = { id: 'third' };
	await nextTick();
	youtube.dispatchSeek(27, { play: true });
	assert.deepEqual(loads.at(-1), ['third', 27]);
	events.onError({ data: 153 });
	session.video = { id: 'fourth' };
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
