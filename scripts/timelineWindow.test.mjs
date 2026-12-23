import test from 'node:test';
import assert from 'node:assert/strict';
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const timelineWindow = loadMainModule('timelineWindow.ts');

function loadMainModule(file, imports = {}) {
	const code = ts.transpileModule(readFileSync(new URL('../app/' + file, import.meta.url), 'utf8'), {
		compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
	}).outputText;
	const exports = {};
	runInNewContext(code, { exports, require: id => imports[id] });
	return exports;
}

test('a pull change, seek and pause while detaching arrive together without fight payloads', () => {
	const { IPC_EVENTS: events } = loadMainModule('events.ts');
	const handlers = new Map();
	const sent = [];
	const mainSent = [];
	const main = {
		webContents: { send: (key, data) => mainSent.push([key, structuredClone(data)]) },
		isDestroyed: () => false,
	};
	const child = {
		isDestroyed: () => false, show() {}, focus() {},
		webContents: { send: (key, data) => sent.push([key, structuredClone(data)]) },
	};
	const listen = (name, handler) => handlers.set(name, handler);
	const { default: Controller } = loadMainModule('main/timelineWindowController.ts', {
		'@/events': { IPC_EVENTS: events },
		electron: { ipcMain: { on: listen, handle: listen } },
	});
	const controller = new Controller({ getMainWindow: () => main });
	controller.timelineWindow = child;
	const fromMain = (key, data) => handlers.get(key)({ sender: main.webContents }, data);
	const context = fightID => ({
		reportCode: 'report', reportDetails: {}, fightID, cursorPercent: 0, playing: true,
	});
	fromMain(events.TIMELINE_WINDOW_OPEN, context(3));
	fromMain(events.TIMELINE_WINDOW_CONTEXT_SET, context(4));
	fromMain(events.TIMELINE_WINDOW_CURSOR_SET, 0.5);
	fromMain(events.TIMELINE_WINDOW_PLAYBACK_SET, false);
	assert.deepEqual(sent, []);
	handlers.get(events.TIMELINE_WINDOW_CONTEXT_READY)({ sender: child.webContents });
	const [key, ready] = sent.at(-1);
	assert.equal(key, events.TIMELINE_WINDOW_CONTEXT_UPDATED);
	assert.equal(ready.fightID, 4);
	assert.equal(ready.cursorPercent, 0.5);
	assert.equal(ready.playing, false);
	assert.equal('dataSnapshot' in ready, false);
	assert.equal(sent.length, 1);
	fromMain(events.TIMELINE_WINDOW_PLAYBACK_SET, true);
	fromMain(events.TIMELINE_WINDOW_CURSOR_SET, 0.6);
	assert.deepEqual(sent.slice(1), [
		[events.TIMELINE_WINDOW_PLAYBACK_UPDATED, true],
		[events.TIMELINE_WINDOW_CURSOR_UPDATED, 0.6],
	]);

	const update = { reportCode: 'report', fightID: 4, track: 'cooldowns' };
	controller.notifyOtherWindow(child.webContents, { ...update, fightID: 3 });
	controller.notifyOtherWindow(main.webContents, { ...update, reportCode: 'another' });
	controller.notifyOtherWindow(child.webContents, update);
	controller.notifyOtherWindow(main.webContents, update);
	assert.deepEqual(mainSent, [[events.WCL_TIMELINE_TRACK_UPDATED, update]]);
	assert.deepEqual(sent.slice(3), mainSent);
});

test('native detached-window close collapses the attached timeline', () => {
	assert.equal(timelineWindow.shouldExpandTimelineAfterReattach({
		reason: 'timeline-closed',
		returnToReviews: false,
	}), false);
});

test('Return to Reviews keeps the reattached timeline expanded', () => {
	assert.equal(timelineWindow.shouldExpandTimelineAfterReattach({
		reason: 'timeline-closed',
		returnToReviews: true,
	}), true);
});

test('automatic reattachment keeps the timeline expanded', () => {
	assert.equal(timelineWindow.shouldExpandTimelineAfterReattach({
		reason: 'main-minimized',
		returnToReviews: false,
	}), true);
	assert.equal(timelineWindow.shouldExpandTimelineAfterReattach({
		reason: 'main-hidden',
		returnToReviews: false,
	}), true);
});
