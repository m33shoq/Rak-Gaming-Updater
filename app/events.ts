export type BackupProgress = {
	phase: 'cleaning' | 'scanning' | 'checking-space' | 'creating' | 'validating' | 'waiting-for-stable-source' | 'cancelling';
	percent: number | null;
	processedBytes: number;
	totalBytes: number;
	cancellable: boolean;
	diskSpaceWarning?: {
		availableBytes: number;
		recommendedBytes: number;
	};
};

export type BackupStatus = {
	status: string;
	desc?: string;
	progress?: BackupProgress | null;
};

export type AppUpdateDownloadState = {
	status: 'downloading' | 'downloaded' | 'waiting-for-backup' | 'error';
	version: string;
	percent: number;
	bytesPerSecond: number;
	transferred: number;
	total: number;
	error?: string;
	canRetry?: boolean;
	backupProgress?: BackupProgress;
};

export type AddonInstallProgress =
	| { status: 'downloading'; percent: number | null }
	| { status: 'queued' | 'installing' };

export type AddonInstallState =
	| { status: 'checking' | 'nopathset' | 'symlink' | 'uptodate'; canInstall: false }
	| { status: 'install' | 'update'; canInstall: true }
	| (AddonInstallProgress & { canInstall: false })
	| { status: 'downloaderror'; canInstall: boolean; error: string };

export type AddonEntry = { file: FileData; state: AddonInstallState };

export type FileUploadState = {
	id: string;
	displayName: string;
	relativePath: string;
	fileData?: FileData;
	status: 'preparing' | 'compressing' | 'uploading' | 'processing' | 'completed' | 'unconfirmed' | 'error';
	percent: number | null;
	transferred: number;
	total: number;
	error?: string;
};

export type ServerStatus = {
	serverRevision: string;
};

// IPC Events
export const IPC_EVENTS = {
	APP_GET_LANGUAGE: 'get-language',
	APP_I18N_READY_CALLBACK: 'i18n',
	APP_GET_VERSION: 'get-app-version',
	APP_DEEP_LINK_CALLBACK: 'app-deep-link',
	APP_UNCAUGHT_EXCEPTION_CALLBACK: 'uncaught-exception',
	APP_UNHANDLED_REJECTION_CALLBACK: 'unhandled-rejection',
	APP_OPEN_LOGS_FOLDER: 'open-logs-folder',
	APP_UPDATE_DOWNLOAD_STATE_GET: 'app-update-download-state-get',
	APP_UPDATE_DOWNLOAD_STATE_CALLBACK: 'app-update-download-state',
	APP_UPDATE_RETRY: 'app-update-retry',


	LOGIN_SEND_CREDENTIALS: 'login',
	LOGIN_CHECK: 'check-for-login',

	SOCKET_INITIATE_CONNECT: 'connect',
	SOCKET_CONNECTED_CALLBACK: 'connected',
	SOCKET_WCL_READY_CALLBACK: 'socket-wcl-ready',
	SOCKET_SERVER_STATUS_CALLBACK: 'server-status',
	SOCKET_CONNECT_ERROR_CALLBACK: 'connect-error',
	SOCKET_DISCONNECTED_CALLBACK: 'disconnect',
	SOCKET_NOT_ENOUGH_PERMISSIONS_CALLBACK: 'not-enough-permissions',

	UPDATER_DOWNLOAD_FILE: 'request-file',
	UPDATER_REQUEST_CATALOG: 'request-catalog',
	UPDATER_GET_WOW_PATH: 'get-wow-path',
	UPDATER_INSTALL_BUSY_GET: 'get-install-busy',
	UPDATER_INSTALL_BUSY_CHANGED: 'install-busy-changed',
	UPDATER_INSTALL_CHANGED: 'addon-install-changed',
	UPDATER_CATALOG_CHANGED: 'catalog-changed',
	UPDATER_SELECT_WOW_PATH: 'select-update-path',

	PUSHER_OPEN_FILE_DIALOG: 'open-file-dialog-file',
	PUSHER_OPEN_FOLDER_DIALOG: 'open-file-dialog-folder',
	PUSHER_SELECT_RELATIVE_PATH: 'select-relative-path',
	PUSHER_FILE_DELETE: 'delete-file',
	PUSHER_UPLOADS_STATE_GET: 'pusher-uploads-state-get',
	PUSHER_UPLOAD_STATE_CALLBACK: 'pusher-upload-state',


	BACKUPS_SELECT_BACKUP_FOLDER: 'select-backups-path',
	BACKUPS_GET_BACKUPS_SIZE: 'get-size-of-backups-folder',
	BACKUPS_OPEN_BACKUPS_FOLDER: 'open-backups-folder',
	BACKUPS_CREATED_CALLBACK: 'backup-created',
	BACKUPS_INITIATE: 'initiate-backup',
	BACKUPS_ABORT: 'abort-backup',
	BACKUPS_STATUS_GET: 'backup-status-get',
	BACKUPS_STATUS_CALLBACK: 'backup-status',


	STATUS_CONNECTED_CLIENTS_CALLBACK: 'connected-clients',
	STATUS_REQUEST_LOGS: 'request-client-log',

	WINDOW_CLOSE: 'window-close',
	WINDOW_MINIMIZE: 'window-minimize',
	WINDOW_MAXIMIZE_TOGGLE: 'window-maximize-toggle',
	WINDOW_MAXIMIZE_TOGGLE_CALLBACK: 'maximize-app-changed',
	TIMELINE_WINDOW_OPEN: 'timeline-window-open',
	TIMELINE_WINDOW_STATUS_GET: 'timeline-window-status-get',
	TIMELINE_WINDOW_CONTEXT_GET: 'timeline-window-context-get',
	TIMELINE_WINDOW_CONTEXT_SET: 'timeline-window-context-set',
	TIMELINE_WINDOW_CONTEXT_READY: 'timeline-window-context-ready',
	TIMELINE_WINDOW_CONTEXT_UPDATED: 'timeline-window-context-updated',
	TIMELINE_WINDOW_CURSOR_SET: 'timeline-window-cursor-set',
	TIMELINE_WINDOW_CURSOR_UPDATED: 'timeline-window-cursor-updated',
	TIMELINE_WINDOW_PLAYBACK_SET: 'timeline-window-playback-set',
	TIMELINE_WINDOW_PLAYBACK_UPDATED: 'timeline-window-playback-updated',
	TIMELINE_WINDOW_DATA_SET: 'timeline-window-data-set',
	TIMELINE_WINDOW_DATA_UPDATED: 'timeline-window-data-updated',
	TIMELINE_WINDOW_ACTION: 'timeline-window-action',
	TIMELINE_WINDOW_REATTACH: 'timeline-window-reattach',
	TIMELINE_WINDOW_REATTACHED: 'timeline-window-reattached',
	YOUTUBE_PLAYER_HOTKEY_CALLBACK: 'youtube-player-hotkey',
	YOUTUBE_PLAYER_DOUBLE_CLICK_CALLBACK: 'youtube-player-double-click',
	YOUTUBE_PLAYER_POINTER_BOUNDS_SET: 'youtube-player-pointer-bounds-set',
	YOUTUBE_PLAYER_POINTER_ACTIVITY_CALLBACK: 'youtube-player-pointer-activity',
	YOUTUBE_PLAYER_FULLSCREEN_SET: 'youtube-player-fullscreen-set',
	YOUTUBE_PLAYER_FULLSCREEN_STATUS_GET: 'youtube-player-fullscreen-status-get',
	YOUTUBE_PLAYER_FULLSCREEN_CHANGED: 'youtube-player-fullscreen-changed',
	REVIEW_SYNC_CAPTURE_VIDEO_FRAME: 'review-sync-capture-video-frame',
	REVIEW_SYNC_OVERLAY_REVEAL: 'review-sync-overlay-reveal',
	REVIEW_SYNC_OVERLAY_INSTALL: 'review-sync-overlay-install',




	YOUTUBE_VIDEO_INFO_UPDATED: 'youtube-video-info-updated',
	YOUTUBE_VIDEO_INFO_REQUEST: 'request-youtube-video-info',
	YOUTUBE_VIDEO_INFO_GET: 'youtube-video-info-get',
	YOUTUBE_VIDEO_INFO_ADD: 'youtube-video-info-add',
	YOUTUBE_OPEN_LINK: 'youtube-open-link',
	YOUTUBE_VIDEO_REFRESH: 'youtube-video-refresh',
	YOUTUBE_VIDEO_DELETE: 'youtube-video-delete',

	OBS_SETTINGS_GET: 'obs-settings-get',
	OBS_SETTINGS_SET: 'obs-settings-set',
	OBS_RECONNECT: 'obs-reconnect',
	OBS_STATUS_UPDATED: 'obs-status-updated',

	WCL_AUTH_STATUS_GET: 'wcl-auth-status-get',
	WCL_AUTH_STATUS_UPDATED: 'wcl-auth-status-updated',
	WCL_REQUEST_AUTH_LINK: 'wcl-request-auth-link',
	WCL_REQUEST_REPORTS_LIST: 'wcl-request-reports',
	WCL_REQUEST_REPORT_DATA: 'wcl-request-report-data',
	WCL_REQUEST_FIGHT_EVENTS: 'wcl-request-fight-events',
	WCL_REQUEST_FIGHT_COOLDOWNS: 'wcl-request-fight-cooldowns',
	WCL_REQUEST_FIGHT_BOSS_CASTS: 'wcl-request-fight-boss-casts',
	WCL_REQUEST_FIGHT_REPLAY: 'wcl-request-fight-replay',
	WCL_OPEN_FIGHT: 'open-wcl-fight',
	WCL_OPEN_DEATH: 'open-wcl-death',
};



// Socket Events
export const SOCKET_EVENTS = {
	NEW_RELEASE: 'new-release',
	ERROR: 'error',
	NOT_ENOUGH_PERMISSIONS: 'not-enough-permissions',
	SERVER_SHUTDOWN: 'server-shutdown',
	SERVER_STATUS: 'server-status',

	STATUS_CONNECTED_CLIENTS: 'connected-clients',
	STATUS_REQUEST_LOGS: 'request-client-log',
	GET_LOG: 'get-client-log',
	SEND_LOG: 'send-client-log',

	SOCKET_CONNECTED: 'connect',
	SOCKET_DISCONNECTED: 'disconnect',

	SV_INFO_UPDATE: 'sv-updater-info',

	UPDATER_NEW_FILE: 'new-file',
	UPDATER_FILE_NOT_FOUND: 'file-not-found',
	UPDATER_FILE_DELETED: 'file-deleted',
	UPDATER_DELETE_FILE: 'delete-file',

	YOUTUBE_VIDEO_INFO_UPDATED: 'youtube-video-info-updated',
	YOUTUBE_VIDEO_INFO_GET: 'youtube-video-info-get',
	YOUTUBE_VIDEO_INFO_ADD: 'youtube-video-info-add',
	YOUTUBE_VIDEO_DELETE: 'youtube-video-delete',
	YOUTUBE_VIDEO_REFRESH: 'youtube-video-refresh',

	WCL_REQUEST_AUTH_LINK: 'wcl-auth-link',
	WCL_REFRESH_TOKEN_UPDATE: 'wcl-refresh-token-update',
	WCL_REQUEST_TOKEN_REFRESH: 'wcl-refresh-token',
	WCL_REQUEST_REPORTS_LIST: 'wcl-reports-list',
	WCL_REQUEST_REPORT_DATA: 'wcl-report-data',
	WCL_REQUEST_FIGHT_EVENTS: 'wcl-fight-events',
	WCL_REQUEST_FIGHT_COOLDOWNS: 'wcl-fight-cooldowns',
	WCL_REQUEST_FIGHT_BOSS_CASTS: 'wcl-fight-boss-casts',
	WCL_REQUEST_FIGHT_REPLAY: 'wcl-fight-replay',
	WCL_DEV_QUERY: 'wcl-dev-query',

	UPDATER_DOWNLOAD_REQUEST: 'updater-download-request',
	UPDATER_DOWNLOAD_ABORT: 'updater-download-abort',
	UPDATER_DOWNLOAD_CHUNK: 'updater-download-chunk',
	UPDATER_DOWNLOAD_COMPLETE: 'updater-download-complete',
	UPDATER_DOWNLOAD_ERROR: 'updater-download-error',

};
