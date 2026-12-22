import 'dotenv/config';

import { app, BrowserWindow, ipcMain, dialog, Tray, Menu, nativeImage, protocol, shell, net, powerMonitor } from 'electron';
import { autoUpdater } from 'electron-updater';
import log from 'electron-log/main';
import { io as Socket } from 'socket.io-client';
import { jwtDecode } from 'jwt-decode';
import fs from 'fs';
import fsp from 'fs/promises';
import path from 'path';
import validator from 'validator';
import { fileURLToPath } from "node:url";
import { matchesInstallation } from '@/main/fileDataUtility';
import { FileManagementService } from '@/main/fileManagement';
import { getInstallDirectory } from '@/main/addonInstallation';
import { getWoWPath, validateWoWPath } from '@/main/wowPathUtility';
import mainWindowWrapper from '@/main/MainWindowWrapper';
import store from '@/main/store';
import { RegisterSVCallback } from '@/main/svWatcher';
import BackupService from '@/main/backupService';
import AppUpdateService from '@/main/appUpdateService';
import { getSafeInitialWindowBounds, getWindowSettingsFromWindow, type StoredWindowSettings } from '@/main/windowBounds';
import ObsWebsocketService, { type ObsSettings as ObsServiceSettings } from '@/main/obsWebsocketService';
import { registerRendererStoreSync } from '@/main/rendererStoreSync';
import { registerReviewSyncPrototypeIpc } from '@/main/reviewSyncPrototype';
import TimelineWindowController from '@/main/timelineWindowController';
import FileUploadService from '@/main/fileUploadService';
import { AddonCatalog } from '@/main/addonCatalog';
import WclRequestTransport, {
	normalizeWclFightRequest,
	normalizeWclReportCode,
} from '@/main/wclRequestTransport';
import WclDevelopmentBridge, { type DevelopmentWclQueryResult } from '@/main/wclDevelopmentBridge';


// @ts-ignore
store.delete('youtubeVideoInfo'); // reset
// store.set('authToken', null); // reset

import {
	SERVER_URL,
	SERVER_LOGIN_ENDPOINT,
	SERVER_DOWNLOAD_ENDPOINT
} from '@/main/serverEndpoints';

import {
	DOWNLOAD_REASON_NO_PATH_SET,
	DOWNLOAD_REASON_SYMLINK,
	DOWNLOAD_REASON_UPDATE,
	DOWNLOAD_REASON_INSTALL,
	DOWNLOAD_REASON_UP_TO_DATE,
} from '@/constants'

import { IPC_EVENTS, SOCKET_EVENTS } from '@/events';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

log.transports.file.level = 'info';
log.initialize({ preload: true });
registerRendererStoreSync();

process.on("uncaughtException", (error) => {
  log.error("uncaughtException", error);
  mainWindow?.webContents.send(IPC_EVENTS.APP_UNCAUGHT_EXCEPTION_CALLBACK, error);
});

process.on("unhandledRejection", (error) => {
  log.error("unhandledRejection", error);
  mainWindow?.webContents.send(IPC_EVENTS.APP_UNHANDLED_REJECTION_CALLBACK, error);
});

let isQuiting = false;
let isSystemShutdown = false;
let shutdownInProgress = false;

const TEMP_DIR = path.join(app.getPath('temp'), app.getName()); // Temporary directory for unzipped/zipped files

function getStoredWindowSettings(): StoredWindowSettings {
	return (store.get('windowSettings') || {}) as StoredWindowSettings;
}

function persistWindowSettings(win: BrowserWindow) {
	store.set('windowSettings', getWindowSettingsFromWindow(win));
}

let persistWindowSettingsTimeout: NodeJS.Timeout | null = null;

function persistWindowSettingsDebounced(win: BrowserWindow, delayMs = 250) {
	if (persistWindowSettingsTimeout) {
		clearTimeout(persistWindowSettingsTimeout);
	}

	persistWindowSettingsTimeout = setTimeout(() => {
		persistWindowSettings(win);
		persistWindowSettingsTimeout = null;
	}, delayMs);
}

const socket = Socket(SERVER_URL, { autoConnect: false });
let isWclSocketReady = false;
let isWclAuthorized = Boolean(store.get('WCL_REFRESH_TOKEN'));
const wclRequestTransport = new WclRequestTransport(
	socket,
	() => isWclSocketReady,
	log,
);
const backupService = new BackupService(() => isQuiting || isSystemShutdown);

function notifyRenderersWclReady(connectionID?: string) {
	// Ignore a late credential callback belonging to a socket that has already
	// disconnected or reconnected with a different identity.
	if (!connectionID || !socket.connected || socket.id !== connectionID) return;
	isWclSocketReady = true;
	wclRequestTransport.invalidateFightReplayCache();
	BrowserWindow.getAllWindows().forEach(window => {
		if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
			window.webContents.send(IPC_EVENTS.SOCKET_WCL_READY_CALLBACK);
		}
	});
}

async function requestDevelopmentWclQuery(
	query: string,
	variables: Record<string, unknown>,
): Promise<DevelopmentWclQueryResult> {
	if (!isDev) return { success: false, error: 'WCL development queries are only available in development' };
	return wclRequestTransport.requestDevelopmentQuery(query, variables);
}

function notifyRenderersWclAuthorizationStatus(authorized: boolean, connectionID?: string) {
	if (connectionID && (!socket.connected || socket.id !== connectionID)) return;
	isWclAuthorized = authorized;
	BrowserWindow.getAllWindows().forEach(window => {
		if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
			window.webContents.send(IPC_EVENTS.WCL_AUTH_STATUS_UPDATED, authorized);
		}
	});
}

const isDev = process.env.npm_lifecycle_event === 'app:dev' ? true : false;
const wclDevelopmentBridgeDescriptorPath = path.join(
	app.getPath('logs'),
	'dev-tools',
	'wcl-development-bridge.json',
);
let wclDevelopmentBridge: WclDevelopmentBridge | null = null;

if (isDev) {
	// store.delete('authToken'); // Clear auth token on startup for testing
	// store.delete('WCL_REFRESH_TOKEN'); // Clear auth token on startup for testing
}

const fileManagementService = new FileManagementService(socket, () => isQuiting || isSystemShutdown);

const startupLoginItemSettings = app.getLoginItemSettings();
log.info('Login item settings at startup:', startupLoginItemSettings);
log.info('process.argv:', process.argv);

function updateLoginItems() {
	if (!app.isPackaged) return; // Don't set login item settings in development mode

	// app was renamed at some point and
	// this login item may break the startup
	// settings so remove it
	const oldAppUserModelId = 'electron.app.Rak Gaming Updater'
	app.setLoginItemSettings({
		name: oldAppUserModelId,
		openAtLogin: false,
	})

	if (store.get('startWithWindows')) {
		app.setLoginItemSettings({
			openAtLogin: true,
			args: ['--hidden'],
		});
	} else {
		app.setLoginItemSettings({
			openAtLogin: false,
		});
	}
}

store.onDidChange('startWithWindows', (newValue) => {
	updateLoginItems();
});

store.onDidChange('startMinimized', (newValue) => {
	updateLoginItems();
});

function getObsSettingsFromStore(): ObsServiceSettings {
	const obsPort = Number(store.get('obsPort'));

	return {
		enabled: store.get('obsEnabled'),
		port: Number.isFinite(obsPort) ? obsPort : 4455,
		password: String(store.get('obsPassword') || ''),
	};
}


import taskBarIcon from '@/assets/taskbaricon.png';
import notificationIcon from '@/assets/icon.png';

let taskBarIconImage: Electron.NativeImage;
let notificationIconImage: Electron.NativeImage;

// 1) data:… ⇒ use createFromDataURL
if (taskBarIcon.startsWith('data:')) {
	taskBarIconImage = nativeImage.createFromDataURL(taskBarIcon);
	// 2) “/assets/…” or “assets/…” ⇒ resolve to your built files
} else {
	// __dirname in your bundled main.js points to dist/
	const iconOnDisk = path.join(__dirname, taskBarIcon.replace(/^\//, ''));
	taskBarIconImage = nativeImage.createFromPath(iconOnDisk);
}

if (notificationIcon.startsWith('data:')) {
	notificationIconImage = nativeImage.createFromDataURL(notificationIcon);
} else {
	const iconOnDisk = path.join(__dirname, notificationIcon.replace(/^\//, ''));
	notificationIconImage = nativeImage.createFromPath(iconOnDisk);
}

const preload = path.join(__dirname, 'preload.cjs');
const html = path.join(__dirname, 'index.html');

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { secure: true, standard: true } }]);

log.transports.file.level = 'info';

log.info('App starting...');

type QueuedDialog = {
	dialogOptions: Electron.MessageBoxOptions;
	resolve: (value: Electron.MessageBoxReturnValue) => void;
	reject: (error: unknown) => void;
};

const queuedDialogs: QueuedDialog[] = [];
let isShowingQueuedDialog = false;

let mainWindow: BrowserWindow | null = null;
let tray: Tray | null = null;

function queueDialog(dialogOptions: Electron.MessageBoxOptions): Promise<Electron.MessageBoxReturnValue> {
	return new Promise((resolve, reject) => {
		queuedDialogs.push({ dialogOptions, resolve, reject });
		void drainDialogQueue();
	});
}

async function drainDialogQueue(): Promise<void> {
	if (isShowingQueuedDialog) return;
	const window = mainWindow;
	if (!window || window.isDestroyed() || !window.isVisible()) return;

	isShowingQueuedDialog = true;
	try {
		while (queuedDialogs.length > 0) {
			const currentWindow = mainWindow;
			if (!currentWindow || currentWindow.isDestroyed() || !currentWindow.isVisible()) return;

			const queuedDialog = queuedDialogs.shift();
			if (!queuedDialog) return;
			try {
				queuedDialog.resolve(await dialog.showMessageBox(currentWindow, queuedDialog.dialogOptions));
			} catch (error) {
				queuedDialog.reject(error);
			}
		}
	} finally {
		isShowingQueuedDialog = false;
	}
}
let isYouTubePlayerFullscreen = false;
let desiredYouTubePlayerFullscreen = false;
let lastYouTubePlayerPointerActivityAt = 0;
let pendingYouTubePlayerDoubleClick = false;
let youtubePlayerPointerBounds: { left: number; top: number; right: number; bottom: number } | null = null;
type YouTubeFullscreenTransition = {
	targetWindow: BrowserWindow;
	fullscreen: boolean;
	promise: Promise<boolean>;
	resolve: (fullscreen: boolean) => void;
	timeout: ReturnType<typeof setTimeout>;
};
let youtubeFullscreenTransition: YouTubeFullscreenTransition | null = null;
const YOUTUBE_FULLSCREEN_TRANSITION_TIMEOUT_MS = 3000;

function publishYouTubePlayerFullscreenState() {
	if (!mainWindow || mainWindow.isDestroyed()) return;
	mainWindow.webContents.send(IPC_EVENTS.YOUTUBE_PLAYER_FULLSCREEN_CHANGED, isYouTubePlayerFullscreen);
}

function finishYouTubeFullscreenTransition(transition: YouTubeFullscreenTransition, actualFullscreen: boolean) {
	if (youtubeFullscreenTransition !== transition) return;

	clearTimeout(transition.timeout);
	youtubeFullscreenTransition = null;
	if (actualFullscreen === transition.fullscreen) {
		isYouTubePlayerFullscreen = actualFullscreen;
	} else if (desiredYouTubePlayerFullscreen === transition.fullscreen) {
		// Stop retrying a transition that Electron did not complete.
		desiredYouTubePlayerFullscreen = isYouTubePlayerFullscreen;
	}
	publishYouTubePlayerFullscreenState();
	transition.resolve(isYouTubePlayerFullscreen);
}

async function reconcileYouTubePlayerFullscreen(targetWindow: BrowserWindow): Promise<boolean> {
	if (targetWindow !== mainWindow || targetWindow.isDestroyed()) return false;

	if (youtubeFullscreenTransition) {
		await youtubeFullscreenTransition.promise;
		return reconcileYouTubePlayerFullscreen(targetWindow);
	}

	const requestedFullscreen = desiredYouTubePlayerFullscreen;
	if (targetWindow.isFullScreen() === requestedFullscreen) {
		if (isYouTubePlayerFullscreen !== requestedFullscreen) {
			isYouTubePlayerFullscreen = requestedFullscreen;
			publishYouTubePlayerFullscreenState();
		}
		return isYouTubePlayerFullscreen;
	}

	let resolveTransition!: (fullscreen: boolean) => void;
	const promise = new Promise<boolean>((resolve) => {
		resolveTransition = resolve;
	});
	const transition = {
		targetWindow,
		fullscreen: requestedFullscreen,
		promise,
		resolve: resolveTransition,
		timeout: undefined as unknown as ReturnType<typeof setTimeout>,
	};
	transition.timeout = setTimeout(() => {
		finishYouTubeFullscreenTransition(transition, !targetWindow.isDestroyed() && targetWindow.isFullScreen());
	}, YOUTUBE_FULLSCREEN_TRANSITION_TIMEOUT_MS);
	youtubeFullscreenTransition = transition;

	try {
		targetWindow.setFullScreen(requestedFullscreen);
	} catch (error) {
		log.warn('Failed to transition YouTube player fullscreen state', error);
		finishYouTubeFullscreenTransition(transition, !targetWindow.isDestroyed() && targetWindow.isFullScreen());
	}

	await promise;
	return reconcileYouTubePlayerFullscreen(targetWindow);
}

function setYouTubePlayerFullscreen(targetWindow: BrowserWindow, fullscreen: boolean): Promise<boolean> {
	if (targetWindow !== mainWindow || targetWindow.isDestroyed()) return Promise.resolve(false);
	desiredYouTubePlayerFullscreen = fullscreen;
	return reconcileYouTubePlayerFullscreen(targetWindow);
}

function onYouTubePlayerFullscreenChanged(targetWindow: BrowserWindow, fullscreen: boolean) {
	const transition = youtubeFullscreenTransition;
	if (transition?.targetWindow === targetWindow && transition.fullscreen === fullscreen) {
		finishYouTubeFullscreenTransition(transition, fullscreen);
		return;
	}

	if (targetWindow !== mainWindow) return;
	if (!fullscreen && isYouTubePlayerFullscreen) {
		desiredYouTubePlayerFullscreen = false;
		isYouTubePlayerFullscreen = false;
		publishYouTubePlayerFullscreenState();
		return;
	}
	if (fullscreen === desiredYouTubePlayerFullscreen) {
		isYouTubePlayerFullscreen = fullscreen;
		publishYouTubePlayerFullscreenState();
		return;
	}

	void reconcileYouTubePlayerFullscreen(targetWindow);
}

const timelineWindowController = new TimelineWindowController({
	getMainWindow: () => mainWindow,
	preloadPath: preload,
	htmlPath: html,
	devUrl: isDev ? 'http://localhost:5173/?window=timeline' : undefined,
	icon: taskBarIconImage,
	isAppClosing: () => isQuiting || isSystemShutdown,
});

const appUpdateService = new AppUpdateService({
	updater: autoUpdater,
	pendingPublication: () => fileManagementService.pendingPublication,
	backupService,
	getMainWindow: () => mainWindow,
	showDialog: queueDialog,
	notificationIcon: notificationIconImage,
	setAppQuitting: (isQuitting) => {
		isQuiting = isQuitting;
	},
});

const addonCatalog = new AddonCatalog((files, rescan) => {
	fileManagementService.reconcileCatalog(files);
	mainWindowWrapper.webContents?.send(IPC_EVENTS.UPDATER_CATALOG_CHANGED, files, rescan);
});

function refreshAddonCatalog(rescan = false) {
	void addonCatalog.refresh(rescan).catch(error => log.error('Could not refresh the add-on catalog', error));
}

const fileUploadService = new FileUploadService({
	catalog: addonCatalog,
	getAuthToken: () => store.get('authToken'),
	getMainWindow: () => mainWindow,
	getRelativePath: () => store.get('relativePath') as string | null | undefined,
	tempDirectory: TEMP_DIR,
});

const obsService = new ObsWebsocketService({
	onStatus: (status) => {
		mainWindow?.webContents.send(IPC_EVENTS.OBS_STATUS_UPDATED, status);
	},
	onStreamStarted: (payload) => {
		log.info('[OBS] Stream is live', payload.youtubeUrl);

		if (!socket.connected) {
			log.warn('[OBS] Server socket is disconnected, skipping YouTube URL emit');
			return;
		}

		socket.emit(SOCKET_EVENTS.YOUTUBE_VIDEO_INFO_ADD, { URL: payload.youtubeUrl }, (response: { success: boolean; error?: string }) => {
			if (response.success) {
				log.info('[OBS] Sent YouTube URL to server', payload.youtubeUrl);
			} else {
				log.warn('[OBS] Failed to send YouTube URL to server', response.error);
			}
		});
	},
	log,
});
registerReviewSyncPrototypeIpc(obsService);

const OBS_STORE_KEYS = ['obsEnabled', 'obsPort', 'obsPassword'] as const;
for (const key of OBS_STORE_KEYS) {
	store.onDidChange(key, () => {
		void obsService.updateSettings(getObsSettingsFromStore());
	});
}

const DEEP_LINK_PROTOCOL = 'rak-gaming-updater';

type AppDeepLinkPayload = {
	tab: 'reviews';
	action: 'open-video';
	videoId: string;
	timestampSeconds: number;
	rawUrl: string;
};

const queuedDeepLinks: AppDeepLinkPayload[] = [];
let isMainWindowReadyForDeepLinks = false;

function extractDeepLinkUrlFromArgv(argv: string[]): string | null {
	return argv.find((arg) => arg.startsWith(`${DEEP_LINK_PROTOCOL}://`)) ?? null;
}

function parseDeepLinkUrl(url: string): AppDeepLinkPayload | null {
	try {
		const parsedUrl = new URL(url);
		if (parsedUrl.protocol !== `${DEEP_LINK_PROTOCOL}:`) return null;

		const normalizedPathname = parsedUrl.pathname.replace(/\/+$/, '');
		const normalizedRoute = parsedUrl.hostname
			? `/${parsedUrl.hostname}${normalizedPathname}`
			: normalizedPathname;

		if (normalizedRoute !== '/open/reviews') return null;

		const videoId = parsedUrl.searchParams.get('videoId')?.trim();
		if (!videoId) return null;

		const timestampRaw = parsedUrl.searchParams.get('t') ?? parsedUrl.searchParams.get('timestamp') ?? '0';
		const timestampSeconds = Number(timestampRaw);
		if (!Number.isFinite(timestampSeconds) || timestampSeconds < 0) return null;

		return {
			tab: 'reviews',
			action: 'open-video',
			videoId,
			timestampSeconds,
			rawUrl: url,
		};
	} catch (error) {
		log.warn('Failed to parse deep link URL', url, error);
		return null;
	}
}

function flushQueuedDeepLinks() {
	if (!mainWindow || !isMainWindowReadyForDeepLinks || queuedDeepLinks.length === 0) return;

	while (queuedDeepLinks.length > 0) {
		const payload = queuedDeepLinks.shift();
		if (!payload) continue;
		log.info('Dispatching deep link payload to renderer', payload);
		mainWindow.webContents.send(IPC_EVENTS.APP_DEEP_LINK_CALLBACK, payload);
	}
}

function ensureMainWindowForDeepLink() {
	if (!app.isReady()) return;

	if (!mainWindow) {
		startProcess();
	}

	if (!mainWindow) return;

	if (!mainWindow.isVisible()) {
		mainWindow.show();
	}

	mainWindow.focus();

	if (process.platform === 'darwin') {
		void app.dock.show();
	}
}

function queueDeepLinkUrl(url: string, source: string) {
	const payload = parseDeepLinkUrl(url);
	if (!payload) {
		log.warn(`Ignoring unsupported deep link from ${source}:`, url);
		return;
	}

	log.info(`Queueing deep link from ${source}:`, payload);
	queuedDeepLinks.push(payload);
	flushQueuedDeepLinks();
}

function registerDeepLinkProtocolClient() {
	if (app.isPackaged) {
		app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL);
		return;
	}

	if (process.defaultApp) {
		const entryPoint = process.argv[1];
		if (entryPoint) {
			app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL, process.execPath, [path.resolve(entryPoint)]);
			return;
		}
	}

	app.setAsDefaultProtocolClient(DEEP_LINK_PROTOCOL);
}

function beginSystemShutdown(source: string) {
	if (shutdownInProgress) return;
	shutdownInProgress = true;

	isSystemShutdown = true;
	isQuiting = true;
	forceClose = true;

	log.info(`System shutdown requested from ${source}`);

	appUpdateService.dispose();

	try {
		if (socket.connected) {
			socket.disconnect();
		}
	} catch (error) {
		log.warn('Failed to disconnect socket during shutdown', error);
	}

	void obsService.dispose();

	try {
		tray?.destroy();
		tray = null;
	} catch (error) {
		log.warn('Failed to destroy tray during shutdown', error);
	}

	socket.disconnect();
	mainWindow?.close();
	app.quit();
}

async function startProcess() {
	if (!app.isReady() || mainWindow) return;
	createWindow();
	void appUpdateService.checkForUpdates('startup');
	backupService.InitiateBackup(false);
}

let forceClose = false;
let backupCloseDialogPending = false;
let waitingForPublication = false;
function shouldAppClose(): boolean {
	if (isSystemShutdown) {
		return true;
	}

	const pending = fileManagementService.pendingPublication;
	if (pending) {
		if (!waitingForPublication) {
			waitingForPublication = true;
			void pending.then(() => {
				waitingForPublication = false;
				if (isQuiting) app.quit();
			});
		}
		return false;
	}

	if (backupService.IsBackupInProgress() && !forceClose) {
		if (backupCloseDialogPending) {
			return false;
		}
		backupCloseDialogPending = true;
		const dialogOpts = {
			buttons: ['Okay', 'Force Close'],
			title: 'Rak Gaming Updater',
			message: `Backup in process`,
			detail: `Backup is currently running. Please wait until it finishes.`,
			noLink: true,
			modal: true,
			parent: mainWindow,
		} as Electron.MessageBoxOptions;

		void queueDialog(dialogOpts).then(({ response }) => {
			backupCloseDialogPending = false;
			if (response === 1) {
				log.info('Forcing close of the app');
				forceClose = true;
				app.quit();
			} else {
				isQuiting = false;
				log.info('User chose to wait for backup to finish');
			}
		}).catch((error) => {
			backupCloseDialogPending = false;
			isQuiting = false;
			log.error('Could not display backup close dialog:', error);
		});
		mainWindow?.show();
		return false;
	}

	return true; // if true then app should close
}

async function createWindow() {
	updateLoginItems();
	isMainWindowReadyForDeepLinks = false;

	const startMinimized = process.argv.includes('--hidden') && store.get('startMinimized');
	log.info('Creating window', { startMinimized });
	const windowSettings = getStoredWindowSettings();
	const initialBounds = getSafeInitialWindowBounds(windowSettings);
	mainWindow = new BrowserWindow({
		x: initialBounds.x,
		y: initialBounds.y,
		width: initialBounds.width,
		height: initialBounds.height,
		minWidth: 900,
		minHeight: 600,
		icon: taskBarIconImage,
		minimizable: true,
		resizable: true,
		fullscreenable: true,
		frame: false,
		backgroundColor: '#00000000',
		titleBarStyle: 'hidden',
		webPreferences: {
			preload: preload,
			nodeIntegration: false,
			contextIsolation: true,
			sandbox: true,
			webSecurity: true,
			allowRunningInsecureContent: false,
			webviewTag: false,
			partition: 'persist:youtube', // keeps cookies / sessions stable
		},
		skipTaskbar: startMinimized,
		show: !startMinimized,
	});

	mainWindow.on('enter-full-screen', () => {
		if (mainWindow) onYouTubePlayerFullscreenChanged(mainWindow, true);
	});
	mainWindow.on('leave-full-screen', () => {
		if (mainWindow) onYouTubePlayerFullscreenChanged(mainWindow, false);
	});
	mainWindow.on('minimize', () => {
		if ((desiredYouTubePlayerFullscreen || isYouTubePlayerFullscreen) && mainWindow) {
			void setYouTubePlayerFullscreen(mainWindow, false);
		}
	});
	mainWindow.on('hide', () => {
		if ((desiredYouTubePlayerFullscreen || isYouTubePlayerFullscreen) && mainWindow) {
			void setYouTubePlayerFullscreen(mainWindow, false);
		}
	});

	const sess = mainWindow.webContents.session;

	// fix no referer for youtube embeds
	const filter = { urls: ["*://*.youtube.com/*", "*://*.youtube-nocookie.com/*", "*://*.googlevideo.com/*"] };
	sess.webRequest.onBeforeSendHeaders(filter, (details, callback) => {
		// log.info('yt embed url:', details.url);

		details.requestHeaders['Referer'] = 'file:///'; // or 'https://example.com'

		callback({ requestHeaders: details.requestHeaders });
	});

	if (windowSettings?.maximized) {
		mainWindow?.maximize();
	}

	mainWindowWrapper.init(mainWindow);

	mainWindow?.webContents.setWindowOpenHandler(({ url }) => {
		if (url.startsWith('https:')) {
			void shell.openExternal(url);
		}
		return { action: 'deny' };
	});

	mainWindow?.once('ready-to-show', () => {
		log.info(`Ready to show. Start args: ${process.argv.join(' ')}`);

		log.debug('AUTH TOKEN:', store.get('authToken') ? 'SET' : 'NOT SET');
	});

	mainWindow?.webContents.once('did-finish-load', () => {
		log.info('Renderer finished loading; deep links can now be dispatched');
		isMainWindowReadyForDeepLinks = true;
		mainWindow?.webContents.send(IPC_EVENTS.OBS_STATUS_UPDATED, obsService.getStatus());
		flushQueuedDeepLinks();
	});

	mainWindow?.setMenu(null);

	if (isDev) {
		log.info('Running in development mode');
		mainWindow.loadURL('http://localhost:5173/');
	} else {
		log.info(`Loading File: ${html}`);
		mainWindow?.loadFile(html);
	}

	mainWindow?.on('closed', () => {
		if (youtubeFullscreenTransition) {
			clearTimeout(youtubeFullscreenTransition.timeout);
			youtubeFullscreenTransition.resolve(false);
			youtubeFullscreenTransition = null;
		}
		mainWindowWrapper.clear(mainWindow ?? undefined);
		mainWindow = null;
		isYouTubePlayerFullscreen = false;
		desiredYouTubePlayerFullscreen = false;
		youtubePlayerPointerBounds = null;
		isMainWindowReadyForDeepLinks = false;
	});

	tray = new Tray(taskBarIconImage);
	const contextMenu = Menu.buildFromTemplate([
		{ label: 'Show', click: () => mainWindow?.show() },
		{
			label: 'Quit',
			click: () => {
				isQuiting = true;
				if (shouldAppClose()) {
					app.quit();
				}
			},
		},
	]);
	tray?.setToolTip('Rak Gaming Updater');
	tray?.setContextMenu(contextMenu);
	tray?.setIgnoreDoubleClickEvents(true);

	tray?.on('right-click', () => tray?.popUpContextMenu(contextMenu));
	tray?.on('click', () => {
		if (mainWindow?.isVisible()) {
			mainWindow?.hide();

			if (process.platform === 'darwin') {
				app.dock.hide();
			}
		} else {
			mainWindow?.show();

			if (process.platform === 'darwin') {
				void app.dock.show();
			}
		}
	});

	mainWindow?.webContents.on('will-navigate', (event) => {
		// if (mainWindow?.webContents.getURL() !== winURL) {
		event.preventDefault();
		// }
	});

	mainWindow?.on('show', () => {
		mainWindow?.setSkipTaskbar(false);
		void drainDialogQueue();
	});

	mainWindow?.on('unmaximize', () => {
		mainWindow?.webContents.send(IPC_EVENTS.WINDOW_MAXIMIZE_TOGGLE_CALLBACK, false);
		if (mainWindow) {
			persistWindowSettings(mainWindow);
		}
	});

	mainWindow?.on('maximize', () => {
		mainWindow?.webContents.send(IPC_EVENTS.WINDOW_MAXIMIZE_TOGGLE_CALLBACK, true);
		if (mainWindow) {
			persistWindowSettings(mainWindow);
		}
	});

	mainWindow?.on('resized', () => {
		if (!mainWindow) return;
		persistWindowSettingsDebounced(mainWindow);
	});

	mainWindow?.on('moved', () => {
		if (!mainWindow) return;
		persistWindowSettingsDebounced(mainWindow);
	});

	mainWindow?.on('move', () => {
		if (!mainWindow) return;
		persistWindowSettingsDebounced(mainWindow);
	});

	mainWindow?.on('close', async (event: Electron.Event) => {
		if (mainWindow) {
			persistWindowSettings(mainWindow);
		}

		if (!isQuiting && !isSystemShutdown && !store.get('quitOnClose')) {
			event.preventDefault();
			mainWindow?.hide();
			return;
		}

		isQuiting = true;
		if (!shouldAppClose()) {
			event.preventDefault();
		}
	});

	mainWindow?.on('query-session-end', () => {
		beginSystemShutdown('query-session-end');
	});

	mainWindow?.on('session-end', () => {
		beginSystemShutdown('session-end');
	});

	timelineWindowController.bindMainWindowLifecycle(mainWindow);
}

if (!app.requestSingleInstanceLock()) {
	log.info('Second instance detected, quitting');
	app.quit();
} else {
	app.on('second-instance', (event, argv) => {
		log.info('Second instance started');
		ensureMainWindowForDeepLink();

		const deepLinkUrl = extractDeepLinkUrlFromArgv(argv);
		if (deepLinkUrl) {
			queueDeepLinkUrl(deepLinkUrl, 'second-instance');
		}
	});

	app.whenReady().then(async () => {
		log.info('App is ready');
		await fileUploadService.cleanupAbandonedWorkspaces();
		(powerMonitor as any).on('shutdown', (event: Electron.Event) => {
			log.info('Power monitor reported system shutdown');
			event.preventDefault();
			beginSystemShutdown('powerMonitor-shutdown');
		});

		startProcess();
		if (isDev) {
			wclDevelopmentBridge = new WclDevelopmentBridge({
				descriptorPath: wclDevelopmentBridgeDescriptorPath,
				requestQuery: requestDevelopmentWclQuery,
				log,
			});
			try {
				await wclDevelopmentBridge.start();
			} catch (error) {
				log.warn('Failed to start development WCL bridge', { error });
				wclDevelopmentBridge = null;
			}
		}

		const initialDeepLinkUrl = extractDeepLinkUrlFromArgv(process.argv);
		if (initialDeepLinkUrl) {
			queueDeepLinkUrl(initialDeepLinkUrl, 'startup');
		}
	});
}

app.on('window-all-closed', () => {
	if (process.platform !== 'darwin') {
		app.quit();
	}
});

app.on('before-quit', (event) => {
	isQuiting = true;
	if (isSystemShutdown) {
		forceClose = true;
	}
	if (!shouldAppClose()) {
		event.preventDefault();
		return;
	}
	timelineWindowController.destroyForQuit();
	void wclDevelopmentBridge?.stop();
});

app.on('will-quit', (event) => {
	appUpdateService.dispose();
	if (isQuiting) {
		socket.disconnect();
	}
	void obsService.dispose();
});

app.on('activate', () => {
	if (mainWindow === null) {
		createWindow();

		if (process.platform === 'darwin') {
			void app.dock.show();
		}
	}
});

// important for notifications on Windows
app.setAppUserModelId('com.rak-gaming-updater');
registerDeepLinkProtocolClient();

function isYouTubePlayerFrameUrl(frameUrl?: string): boolean {
	if (!frameUrl) return false;

	try {
		const hostname = new URL(frameUrl).hostname.toLowerCase();
		return hostname === 'youtube.com'
			|| hostname.endsWith('.youtube.com')
			|| hostname === 'youtube-nocookie.com'
			|| hostname.endsWith('.youtube-nocookie.com');
	} catch {
		return false;
	}
}

// Protocol handler for macOS
app.on('open-url', (event, url) => {
	event.preventDefault();
	ensureMainWindowForDeepLink();
	queueDeepLinkUrl(url, 'open-url');
});

// DevTools stay closed on development startup, but remain available in the
// currently focused app window through the standard Ctrl+Shift+I or F12 shortcuts.
app.on('web-contents-created', (_event, webContents) => {
	webContents.on('before-input-event', (beforeInputEvent, input) => {
		const { code, key, alt, control, shift, meta, type, isAutoRepeat } = input;

		const isDevToolsShortcut = (
			shift && control && !alt && !meta && code === 'KeyI'
		) || (
			!shift && !control && !alt && !meta && code === 'F12'
		);
		if (isDev && type === 'keyDown' && !isAutoRepeat && isDevToolsShortcut && !webContents.isDestroyed()) {
			beforeInputEvent.preventDefault();
			webContents.toggleDevTools();
			return;
		}

		if (webContents !== mainWindow?.webContents || type !== 'keyDown') return;

		if (code === 'Escape' && (desiredYouTubePlayerFullscreen || isYouTubePlayerFullscreen)) {
			beforeInputEvent.preventDefault();
			void setYouTubePlayerFullscreen(mainWindow, false);
			return;
		}

		const isArrowSeekHotkey = code === 'ArrowLeft' || code === 'ArrowRight';
		const hasModifier = alt || control || shift || meta;
		const isUnmodifiedPlayerHotkey = !hasModifier && (
			code === 'Space'
			|| code === 'KeyK'
			|| code === 'KeyJ'
			|| code === 'KeyL'
			|| code === 'KeyM'
			|| code === 'KeyF'
			|| code === 'Comma'
			|| code === 'Period'
		);
		const isPlayerHotkey = isArrowSeekHotkey || isUnmodifiedPlayerHotkey;

		const isYouTubePlayerFocused = isYouTubePlayerFrameUrl(webContents.focusedFrame?.url);
		if (isPlayerHotkey && isYouTubePlayerFocused) {
			// The focused cross-origin iframe does not bubble its keyboard event to the
			// renderer. Cancel YouTube's copy and forward exactly one app-owned shortcut.
			beforeInputEvent.preventDefault();
			mainWindow?.webContents.send(IPC_EVENTS.YOUTUBE_PLAYER_HOTKEY_CALLBACK, {
				key,
				code,
				altKey: alt,
				ctrlKey: control,
				metaKey: meta,
				repeat: isAutoRepeat,
				shiftKey: shift,
			});
		}

		// Shortcut: window reload
		// if (shift && control && !alt && !meta && code === "KeyR") {
		//   mainWindow.reload();
		// }
	});

	webContents.on('before-mouse-event', (beforeMouseEvent, mouse) => {
		if (webContents !== mainWindow?.webContents) return;
		if (mouse.type === 'mouseMove') {
			const bounds = youtubePlayerPointerBounds;
			if (!bounds
				|| mouse.x < bounds.left
				|| mouse.x > bounds.right
				|| mouse.y < bounds.top
				|| mouse.y > bounds.bottom) return;
			const now = Date.now();
			if (now - lastYouTubePlayerPointerActivityAt >= 50) {
				lastYouTubePlayerPointerActivityAt = now;
				mainWindow.webContents.send(IPC_EVENTS.YOUTUBE_PLAYER_POINTER_ACTIVITY_CALLBACK);
			}
			return;
		}
		if (mouse.type === 'mouseDown') {
			pendingYouTubePlayerDoubleClick = false;
			if (mouse.button !== 'left' || mouse.clickCount !== 2) return;
			if (!isYouTubePlayerFrameUrl(webContents.focusedFrame?.url)) return;

			// Suppress YouTube's second press, but wait for its matching release before
			// resizing the BrowserWindow. Resizing mid-click can retarget the release to
			// one of the app controls after they move into their fullscreen positions.
			pendingYouTubePlayerDoubleClick = true;
			beforeMouseEvent.preventDefault();
			return;
		}

		if (mouse.type !== 'mouseUp' || !pendingYouTubePlayerDoubleClick) return;
		pendingYouTubePlayerDoubleClick = false;
		if (mouse.button !== 'left') return;

		beforeMouseEvent.preventDefault();
		mainWindow.webContents.send(IPC_EVENTS.YOUTUBE_PLAYER_DOUBLE_CLICK_CALLBACK, {
			clickCount: 2,
		});
	});
});

function sanitizeInput(input: string): string {
	let res = validator.escape(input);
	res = res.trim();
	return res;
}

ipcMain.handle(IPC_EVENTS.UPDATER_GET_WOW_PATH, async () => {
	return await getWoWPath();
});

ipcMain.handle(IPC_EVENTS.LOGIN_CHECK, async () => {
	const token = store.get('authToken');
	log.info('Checking for login:', token ? 'token present' : 'no token');
	if (token) {
		try {
			const decoded = jwtDecode(token) as { username: string; role: string };
			return { username: decoded.username, role: decoded.role };
		} catch (error) {
			console.error('Error decoding token:', error);
			return null;
		}
	}
	return null;
});

ipcMain.handle(IPC_EVENTS.OBS_SETTINGS_GET, async () => {
	return {
		settings: getObsSettingsFromStore(),
		status: obsService.getStatus(),
	};
});

ipcMain.handle(IPC_EVENTS.OBS_SETTINGS_SET, async (event, nextSettings: Partial<ObsServiceSettings>) => {
	const currentSettings = getObsSettingsFromStore();
	const normalizedSettings: ObsServiceSettings = {
		enabled: typeof nextSettings.enabled === 'boolean' ? nextSettings.enabled : currentSettings.enabled,
		port: Number.isFinite(Number(nextSettings.port)) ? Math.max(1, Math.min(65535, Number(nextSettings.port))) : currentSettings.port,
		password: typeof nextSettings.password === 'string' ? nextSettings.password : currentSettings.password,
	};

	store.set('obsEnabled', normalizedSettings.enabled);
	store.set('obsPort', normalizedSettings.port);
	store.set('obsPassword', normalizedSettings.password);

	await obsService.updateSettings(normalizedSettings);

	return {
		success: true,
		settings: normalizedSettings,
		status: obsService.getStatus(),
	};
});

ipcMain.handle(IPC_EVENTS.OBS_RECONNECT, async () => {
	await obsService.reconnectNow();
	return {
		success: true,
		status: obsService.getStatus(),
	};
});

ipcMain.handle(IPC_EVENTS.APP_GET_VERSION, () => {
	return {
		version: app.getVersion(),
		releaseType: app.isPackaged ? 'release' : 'development',
	};
});

ipcMain.handle(IPC_EVENTS.APP_GET_LANGUAGE, async () => {
	const storedLanguage = store.get('locale');
	if (storedLanguage) {
		log.info('Stored language found:', storedLanguage);
		return storedLanguage;
	}

	let language = 'en'
	const availableLocales = ['en', 'ru', 'ko', 'uk'];
	const preferredLanguages: string[] = app.getPreferredSystemLanguages();
	for (const lang of preferredLanguages) {
		const processedLang = lang.split('-')[0];
		if (availableLocales.includes(processedLang)) {
			language = processedLang;
			break;
		}
	}

	log.info(`Most preffered locale: ${language}`)
	return language;
});

ipcMain.on(IPC_EVENTS.WINDOW_MINIMIZE, (event) => {
	BrowserWindow.fromWebContents(event.sender)?.minimize();
});

ipcMain.on(IPC_EVENTS.WINDOW_CLOSE, (event) => {
	const targetWindow = BrowserWindow.fromWebContents(event.sender);
	if (!targetWindow) return;
	if (targetWindow === mainWindow) targetWindow.setSkipTaskbar(true);
	targetWindow.close();
});

ipcMain.on(IPC_EVENTS.WINDOW_MAXIMIZE_TOGGLE, (event) => {
	const targetWindow = BrowserWindow.fromWebContents(event.sender);
	if (!targetWindow) return;

	if (targetWindow.isMaximized()) {
		targetWindow.unmaximize();
	} else {
		targetWindow.maximize();
	}
});

ipcMain.handle(IPC_EVENTS.YOUTUBE_PLAYER_FULLSCREEN_SET, (event, fullscreen: unknown) => {
	const targetWindow = BrowserWindow.fromWebContents(event.sender);
	if (!targetWindow || typeof fullscreen !== 'boolean') return false;
	return setYouTubePlayerFullscreen(targetWindow, fullscreen);
});

ipcMain.handle(IPC_EVENTS.YOUTUBE_PLAYER_FULLSCREEN_STATUS_GET, (event) => {
	return event.sender === mainWindow?.webContents && isYouTubePlayerFullscreen;
});

ipcMain.on(IPC_EVENTS.YOUTUBE_PLAYER_POINTER_BOUNDS_SET, (event, bounds: unknown) => {
	if (event.sender !== mainWindow?.webContents) return;
	if (bounds === null) {
		youtubePlayerPointerBounds = null;
		return;
	}
	if (!bounds || typeof bounds !== 'object') return;

	const candidate = bounds as Record<string, unknown>;
	if (!['left', 'top', 'right', 'bottom'].every(key => typeof candidate[key] === 'number' && Number.isFinite(candidate[key]))) return;
	const left = candidate.left as number;
	const top = candidate.top as number;
	const right = candidate.right as number;
	const bottom = candidate.bottom as number;
	if (right <= left || bottom <= top) return;
	youtubePlayerPointerBounds = { left, top, right, bottom };
});

ipcMain.handle(IPC_EVENTS.UPDATER_INSTALL_BUSY_GET, () => fileManagementService.isBusy);
ipcMain.handle(IPC_EVENTS.UPDATER_SELECT_WOW_PATH, async () => {
	if (fileManagementService.isBusy) return;
	const result = await dialog.showOpenDialog(mainWindow as BrowserWindow, {
		properties: ['openDirectory'],
	});
	if (result.canceled || !result.filePaths.length || fileManagementService.isBusy) return;
	const selected = validateWoWPath(result.filePaths[0]);
	if (!selected) return;
	store.set('updatePath', selected);
	return selected;
});
ipcMain.handle(IPC_EVENTS.PUSHER_SELECT_RELATIVE_PATH, async () => {
	const result = await dialog.showOpenDialog(mainWindow as BrowserWindow, {
		properties: ['openDirectory'],
	});
	if (result.filePaths.length > 0) {
		let pathToWow = validateWoWPath(result.filePaths[0]);
		if (!pathToWow) {
			return null;
		}
		let relativePath = path.relative(pathToWow, result.filePaths[0]);
		log.info('Relative path:', relativePath);
		return relativePath;
	}
});

ipcMain.on(IPC_EVENTS.APP_OPEN_LOGS_FOLDER, async () => {
	log.info('Opening logs folder');
	const logsPath = app.getPath('logs')
	if (logsPath) {
		shell.openPath(logsPath);
	}

});

ipcMain.handle(IPC_EVENTS.LOGIN_SEND_CREDENTIALS, async (event, { username, password }) => {
	try {
		const sanitizedUsername = sanitizeInput(username); // Implement sanitizeInput to sanitize user inputs
		const sanitizedPassword = sanitizeInput(password);

		const response = await net.fetch(SERVER_LOGIN_ENDPOINT, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ username: sanitizedUsername, password: sanitizedPassword }),
		});

		if (!response.ok) {
			return { success: false, error: `Server responded with status ${response.status}: ${await response.text()}` };
		}

		const data = await response.json();
		if (data.token) {
			store.set('authToken', data.token);
			log.info('Login successful');
			return { success: true, error: null };
		} else {
			log.info('Login failed invalid credentials');
			return { success: false, error: 'invalid credentials' };
		}
	} catch (err: any) {
		log.info('Login error:', err);
		mainWindow?.webContents.send(IPC_EVENTS.SOCKET_CONNECT_ERROR_CALLBACK, err);
		return { success: false, error: `error logging in: ${err.code}` };
	}
});

ipcMain.on(IPC_EVENTS.UPDATER_REQUEST_CATALOG, (event, refresh: boolean) => {
	if (refresh) refreshAddonCatalog(true);
	else event.reply(IPC_EVENTS.UPDATER_CATALOG_CHANGED, addonCatalog.files);
});

ipcMain.handle(IPC_EVENTS.UPDATER_SHOULD_DOWNLOAD_FILE, (event, serverFile) => {
	return fileManagementService.readInstallationStatus(() => shouldDownloadFile(serverFile));
});

ipcMain.on(IPC_EVENTS.SOCKET_INITIATE_CONNECT, async () => {
	log.info('Connecting to server');
	const token = store.get('authToken');
	const updaterInfo = store.get('updaterInfo') || { byChar: {} };
	socket.auth = {
		token,
		APP_VERSION: app.getVersion(),
		NICKNAME: updaterInfo.MY_NICKNAME || null,
	};
	socket.connect();
});

ipcMain.on(IPC_EVENTS.UPDATER_DOWNLOAD_FILE, async (event, fileData) => {
	try {
		await fileManagementService.downloadAndInstall(fileData);
	} catch (error) {
		log.error('Download or installation failed:', error);
		if (!event.sender.isDestroyed()) {
			event.reply(IPC_EVENTS.UPDATER_FILE_ERROR_CALLBACK, fileData, error instanceof Error ? error.message : String(error));
		}
	}
});

socket.on(SOCKET_EVENTS.SOCKET_CONNECTED, () => {
	isWclSocketReady = false;
	const connectionID = socket.id;
	refreshAddonCatalog();
	void appUpdateService.checkForUpdates('server connection');
	log.info('Connected to server');
	BrowserWindow.getAllWindows().forEach(window => {
		if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
			window.webContents.send(IPC_EVENTS.SOCKET_CONNECTED_CALLBACK);
		}
	});

	void obsService.updateSettings(getObsSettingsFromStore());

	backupService.InitiateBackup(false);

	const updaterInfo = store.get('updaterInfo');
	// clean old entries
	if (updaterInfo && updaterInfo.byChar) {
		for (const char in updaterInfo.byChar) {
			const charInfo = updaterInfo.byChar[char];
			// .lastUpdate is UNIX time in seconds, delete entries older than 7 days
			if (charInfo.lastUpdate + 7 * 24 * 60 * 60 < Math.floor(Date.now() / 1000)) {
				log.info('Removing old updater entry for character:', char);
				delete updaterInfo.byChar[char];
			}
		}
		store.set('updaterInfo', updaterInfo);
		socket.emit(SOCKET_EVENTS.SV_INFO_UPDATE, updaterInfo)
	}

	const WCL_REFRESH_TOKEN = store.get('WCL_REFRESH_TOKEN');
	if (WCL_REFRESH_TOKEN) {
		void wclRequestTransport.requestTokenRefresh(WCL_REFRESH_TOKEN).then(response => {
			if (response.success === true) {
				log.info('WCL refresh token sent successfully');
				notifyRenderersWclAuthorizationStatus(true, connectionID);
				notifyRenderersWclReady(connectionID);
			} else {
				log.warn('Error sending WCL refresh token:', 'error' in response ? response.error : 'Unknown error');
				// Keep the saved refresh token so a transient server failure can be
				// retried on reconnect, but do not present it as an authenticated WCL
				// session. The authorization flow itself does not require WCL readiness.
				notifyRenderersWclAuthorizationStatus(false, connectionID);
			}
		});
	} else {
		notifyRenderersWclAuthorizationStatus(false, connectionID);
		notifyRenderersWclReady(connectionID);
	}
});

socket.on(SOCKET_EVENTS.SOCKET_DISCONNECTED, () => {
	isWclSocketReady = false;
});

socket.on(SOCKET_EVENTS.SERVER_STATUS, (serverStatus: unknown) => {
	const serverRevision = typeof serverStatus === 'object'
		&& serverStatus !== null
		&& 'serverRevision' in serverStatus
		&& typeof serverStatus.serverRevision === 'string'
		? serverStatus.serverRevision
		: null;
	if (!serverRevision || !/^(?:dev|unknown|[0-9a-f]{7,40})$/i.test(serverRevision)) {
		log.warn('Received invalid server status:', serverStatus);
		return;
	}

	BrowserWindow.getAllWindows().forEach(window => {
		if (!window.isDestroyed() && !window.webContents.isDestroyed()) {
			window.webContents.send(IPC_EVENTS.SOCKET_SERVER_STATUS_CALLBACK, { serverRevision });
		}
	});
});

socket.on('connect_error', async (error: Error) => {
	// change xhr poll error with server is not avaliable
	if (error.message.includes('xhr poll error')) {
		error = new Error('Server is unavailable.');
	}

	mainWindow?.webContents.send(IPC_EVENTS.SOCKET_CONNECT_ERROR_CALLBACK, error);
	log.error('Connection error:', error.message);
});

socket.on(SOCKET_EVENTS.SOCKET_DISCONNECTED, (reason, details) => {
	log.info('Disconnected from server', reason, details);
	mainWindow?.webContents.send(IPC_EVENTS.SOCKET_DISCONNECTED_CALLBACK, details || reason);
});

socket.on(SOCKET_EVENTS.UPDATER_NEW_FILE, (fileData) => {
	log.info('New file:', fileData);
	addonCatalog.publish(fileData);
});

socket.on(SOCKET_EVENTS.UPDATER_FILE_NOT_FOUND, (fileData) => {
	mainWindow?.webContents.send(IPC_EVENTS.UPDATER_FILE_NOT_FOUND_CALLBACK, fileData);
});

socket.on(SOCKET_EVENTS.UPDATER_FILE_DELETED, (fileData) => {
	log.info('File deleted:', fileData);
	addonCatalog.remove(fileData);
});

ipcMain.on(IPC_EVENTS.PUSHER_FILE_DELETE, (event, fileData) => {
	log.info('Deleting file:', fileData);
	socket.emit(SOCKET_EVENTS.UPDATER_DELETE_FILE, fileData);
});

socket.on(SOCKET_EVENTS.NEW_RELEASE, (data) => {
	log.info('New release:', data);
	appUpdateService.startReleaseRechecks(typeof data === 'string' ? data : undefined);
});

socket.on(SOCKET_EVENTS.STATUS_CONNECTED_CLIENTS, (data) => {
	// log.debug('Connected clients:', data);
	mainWindow?.webContents.send(IPC_EVENTS.STATUS_CONNECTED_CLIENTS_CALLBACK, data);
});

ipcMain.on(IPC_EVENTS.STATUS_REQUEST_LOGS, (event, clientId) => {
	log.info('Requesting logs for client:', clientId);
	socket.emit(SOCKET_EVENTS.STATUS_REQUEST_LOGS, { clientId }, async (response: { logData?: {content: string}; error?: string }) => {
		if (response.logData) {
			// save log data to file and open it
			const logFilePath = path.join(TEMP_DIR, `client_${clientId}_logs.txt`);
			await fsp.mkdir(path.dirname(logFilePath), { recursive: true });
			await fsp.writeFile(logFilePath, response.logData.content, 'utf-8');
			log.info('Logs saved to file:', logFilePath);
			shell.openPath(logFilePath);
		} else {
			log.info('Error sending logs request for client:', clientId, response.error);
		}
	});
});

socket.on(SOCKET_EVENTS.GET_LOG, ({requester}) => {
	const logPath = log.transports.file.getFile().path;
	log.info('Received request to send log file:', logPath, 'to requester:', requester);
	fsp.readFile(logPath, 'utf-8')
		.then((data) => {
			socket.emit(SOCKET_EVENTS.SEND_LOG, { content: data });
			log.info('Log file sent:', logPath);
		})
		.catch((error) => {
			log.error('Error reading log file:', error);
		});
});



socket.on(SOCKET_EVENTS.ERROR, (error) => {
	log.error('Socket error:', error);
});

socket.on(SOCKET_EVENTS.NOT_ENOUGH_PERMISSIONS, (data) => {
	log.error('Not enough permissions:', data);
	mainWindow?.webContents.send(IPC_EVENTS.SOCKET_NOT_ENOUGH_PERMISSIONS_CALLBACK, data);
});

socket.on(SOCKET_EVENTS.SERVER_SHUTDOWN, (data) => {
	log.info('Server shutdown:', data);
});

async function shouldDownloadFile(serverFile: FileData): Promise<[boolean, string]> {
	const wowPath = await getWoWPath();
	if (!wowPath) {
		return [false, DOWNLOAD_REASON_NO_PATH_SET];
	}

	const directory = await getInstallDirectory(wowPath, serverFile);
	const localFilePath = path.join(directory, serverFile.fileName);
	log.info(`Checking file: ${localFilePath}`);
	// Check if the file exists
	if (!fs.existsSync(localFilePath)) {
		log.info(`File does not exist: ${localFilePath}, should download`);
		return [true, DOWNLOAD_REASON_INSTALL]; // If the file doesn't exist, return true to download it
	}
	const stats = fs.lstatSync(localFilePath);
	if (stats.isSymbolicLink()) {
		log.info(`Skipping symbolic link: ${localFilePath}`);
		return [false, DOWNLOAD_REASON_SYMLINK];
	}

	const shouldDownload = !await matchesInstallation(wowPath, localFilePath, serverFile);
	if (shouldDownload) {
		return [shouldDownload, DOWNLOAD_REASON_UPDATE];
	} else {
		return [shouldDownload, DOWNLOAD_REASON_UP_TO_DATE];
	}
}

RegisterSVCallback('ExRT_Reminder', 'RGDB', (svPath, RGDB) => {
	log.info('SV callback for ExRT_Reminder');
	// Handle the changed SV file

	const updaterInfo = store.get('updaterInfo') || { byChar: {} };
	updaterInfo.byChar = updaterInfo.byChar || {};

	// RGDB.UpdaterInfo
	if (RGDB && RGDB.UpdaterInfo && RGDB.UpdaterInfo.byChar) {
		for (const charName in RGDB.UpdaterInfo.byChar) {
			if (!RGDB.UpdaterInfo.byChar.hasOwnProperty(charName)) continue;
			const charInfo = RGDB.UpdaterInfo.byChar[charName];

			// Validate charInfo structure
			if (
				!charInfo ||
				typeof charInfo.lastUpdate !== 'number' ||
				typeof charInfo.currencies !== 'object' ||
				typeof charInfo.lastAddonVersion !== 'number'
			) {
				log.info(`Invalid character info for ${charName}:`, charInfo);
				continue;
			}

			const prevInfo = updaterInfo.byChar[charName];
			if (!prevInfo || prevInfo.lastUpdate < charInfo.lastUpdate) {
				updaterInfo.byChar[charName] = charInfo;
			}
		}

		updaterInfo.MY_NICKNAME = RGDB.UpdaterInfo.MY_NICKNAME || updaterInfo.MY_NICKNAME;
		updaterInfo.LAST_RELOAD = RGDB.UpdaterInfo.LAST_RELOAD || updaterInfo.LAST_RELOAD;
		updaterInfo.APP_VERSION = app.getVersion();
	}

	store.set('updaterInfo', updaterInfo)

	if (!socket.connected) {
		log.info('Socket is not connected, skipping SV file change handling');
		return;
	}
	socket.emit('sv-updater-info', updaterInfo);
});

ipcMain.handle(IPC_EVENTS.WCL_REQUEST_AUTH_LINK, async () => {
	const result = await wclRequestTransport.requestAuthLink();
	if (!result.success) return result;
	try {
		await shell.openExternal(result.data);
		return { success: true, data: true };
	} catch (error) {
		return {
			success: false,
			error: error instanceof Error ? error.message : 'Failed to open WCL authorization link',
		};
	}
});

ipcMain.handle(IPC_EVENTS.WCL_AUTH_STATUS_GET, () => {
	return isWclAuthorized;
});

socket.on(SOCKET_EVENTS.WCL_REFRESH_TOKEN_UPDATE, (data) => {
	const refreshToken = typeof data === 'string' ? data.trim() : '';
	if (refreshToken) store.set('WCL_REFRESH_TOKEN', refreshToken);
	else store.delete('WCL_REFRESH_TOKEN');

	const authorized = Boolean(refreshToken);
	notifyRenderersWclAuthorizationStatus(authorized, socket.id);
	if (authorized) notifyRenderersWclReady(socket.id);
	else isWclSocketReady = false;
});

ipcMain.handle(IPC_EVENTS.WCL_REQUEST_REPORTS_LIST, async (_event, payload?: { endTime?: unknown }) => {
	const endTime = payload?.endTime;
	if (endTime !== undefined && (typeof endTime !== 'number' || !Number.isFinite(endTime) || endTime <= 0)) {
		return { success: false, error: 'Invalid reports pagination timestamp' };
	}
	log.info(`Requesting WCL reports list, endTime: ${endTime}`);
	return wclRequestTransport.requestReports(endTime as number | undefined);
});

ipcMain.handle(IPC_EVENTS.WCL_REQUEST_REPORT_DATA, async (_event, payload?: { reportCode?: unknown }) => {
	const reportCode = normalizeWclReportCode(payload?.reportCode);
	if (!reportCode) {
		return { success: false, error: 'Invalid WCL report code' };
	}
	log.info('Requesting WCL fight details for report', reportCode);
	return wclRequestTransport.requestReportData(reportCode);
});

ipcMain.handle(IPC_EVENTS.WCL_REQUEST_FIGHT_EVENTS, async (_event, payload: unknown) => {
	const request = normalizeWclFightRequest(payload, true);
	if (!request) return { success: false, error: 'Invalid report code, fight ID, or encounter ID' };
	return wclRequestTransport.requestFightEvents(
		request.reportCode,
		request.fightID,
		request.encounterID,
	);
});

ipcMain.handle(IPC_EVENTS.WCL_REQUEST_FIGHT_COOLDOWNS, async (_event, payload: unknown) => {
	const request = normalizeWclFightRequest(payload);
	if (!request) return { success: false, error: 'Invalid report code or fight ID' };
	return wclRequestTransport.requestFightCooldowns(request.reportCode, request.fightID);
});

ipcMain.handle(IPC_EVENTS.WCL_REQUEST_FIGHT_REPLAY, async (_event, payload: unknown) => {
	const request = normalizeWclFightRequest(payload);
	if (!request) return { success: false, error: 'Invalid report code or fight ID' };
	const force = Boolean(payload && typeof payload === 'object' && (payload as { force?: unknown }).force === true);
	return wclRequestTransport.requestFightReplay(request.reportCode, request.fightID, force);
});

ipcMain.handle(IPC_EVENTS.WCL_REQUEST_FIGHT_BOSS_CASTS, async (
	_event,
	payload?: { reportCode?: unknown; fightID?: unknown; encounterID?: unknown },
) => {
	const request = normalizeWclFightRequest(payload, true);
	if (!request) return { success: false, error: 'Invalid report code, fight ID, or encounter ID' };
	return wclRequestTransport.requestFightBossCasts(
		request.reportCode,
		request.fightID,
		request.encounterID,
	);
});

ipcMain.on(IPC_EVENTS.WCL_OPEN_FIGHT, async (
	_event,
	payload?: { reportCode?: unknown; fightID?: unknown },
) => {
	const { reportCode, fightID } = payload || {};
	if (
		typeof reportCode !== 'string'
		|| reportCode.length === 0
		|| typeof fightID !== 'number'
		|| !Number.isSafeInteger(fightID)
		|| fightID <= 0
	) {
		log.warn('Refusing to open invalid WCL fight link', { reportCode, fightID });
		return;
	}

	const url = `https://www.warcraftlogs.com/reports/${encodeURIComponent(reportCode)}?fight=${fightID}`;
	log.info('Opening WCL fight link:', url);
	void shell.openExternal(url);
});

ipcMain.on(IPC_EVENTS.WCL_OPEN_DEATH, async (event, { reportCode, fightID, deathID }) => {
	// open in default browser
	// https://www.warcraftlogs.com/reports/xmHw1b8M4aqVtzyv?fight=32&type=deaths&death=1
	const url = `https://www.warcraftlogs.com/reports/${reportCode}?fight=${fightID}&type=deaths&death=${deathID}`;
	log.info('Opening WCL death link:', url);
	void shell.openExternal(url);
});

ipcMain.on(IPC_EVENTS.YOUTUBE_OPEN_LINK, async (event, videoId: unknown, timestampSeconds?: unknown) => {
	if (typeof videoId !== 'string' || !videoId) return;
	const url = new URL('https://www.youtube.com/watch');
	url.searchParams.set('v', videoId);
	if (typeof timestampSeconds === 'number' && Number.isFinite(timestampSeconds) && timestampSeconds > 0) {
		url.searchParams.set('t', `${Math.floor(timestampSeconds)}s`);
	}
	log.info('Opening YouTube link:', url.toString());
	void shell.openExternal(url.toString());
});

socket.on(SOCKET_EVENTS.YOUTUBE_VIDEO_INFO_UPDATED, () => {
	mainWindow?.webContents.send(IPC_EVENTS.YOUTUBE_VIDEO_INFO_UPDATED);
});

ipcMain.handle(IPC_EVENTS.YOUTUBE_VIDEO_INFO_GET, async (event) => {
	return await new Promise((resolve) => {
		socket.emit(SOCKET_EVENTS.YOUTUBE_VIDEO_INFO_GET, null, (response: { youtubeVideoInfo: any; }) => {
			if (response.youtubeVideoInfo) {
				resolve(response.youtubeVideoInfo);
			} else {
				resolve(null);
			}
		});
	});
});

ipcMain.handle(IPC_EVENTS.YOUTUBE_VIDEO_INFO_ADD, async (event, URL) => {
	return new Promise((resolve) => {
		console.log('Requesting YouTube video info for URL:', URL);
		socket.emit(SOCKET_EVENTS.YOUTUBE_VIDEO_INFO_ADD, { URL }, (response: { success: any; error?: string }) => {
			if (response.success) {
				log.info('Youtube video info added for URL:', URL);
			}
			resolve(response);
		});
	});
});


ipcMain.on(IPC_EVENTS.YOUTUBE_VIDEO_REFRESH, async (event, videoId) => {
	refreshYoutubeVideoInfo(videoId);
});

ipcMain.on(IPC_EVENTS.YOUTUBE_VIDEO_DELETE, async (event, videoId) => {
	deleteYoutubeVideoInfo(videoId);
});

function refreshYoutubeVideoInfo(videoId: string) { // todo
	log.info('Refreshing Youtube video info for videoId:', videoId);
	socket.emit(SOCKET_EVENTS.YOUTUBE_VIDEO_REFRESH, { videoId }, (response: { videoInfo: any; error?: string }) => {
		log.info('Youtube video info refresh response for videoId:', videoId, response);
		if (response.videoInfo) {
			log.info('Youtube video info refreshed for videoId:', videoId);
		} else {
			log.error('Error refreshing Youtube video info for videoId:', videoId, response.error);
		}
	});

}

function deleteYoutubeVideoInfo(videoId: string) { // todo
	socket.emit(SOCKET_EVENTS.YOUTUBE_VIDEO_DELETE, { videoId }, (response: { success: any; error?: string }) => {
		if (response.success) {
			log.info('Youtube video info deleted for videoId:', videoId);
		} else {
			log.error('Error deleting Youtube video info for videoId:', videoId, response.error);
		}
	});
}
