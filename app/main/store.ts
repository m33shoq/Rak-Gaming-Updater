import Store from "electron-store";

// A null child is a file. Folders list only the entries installed from the ZIP.
export type CompanionTree = [string, CompanionTree | null][];

export interface StoreSchema {
  authToken: string | null;
  updatePath: string | null;
  installedPackages?: Record<string, string | { packageHash: string; companions: CompanionTree }>;
  relativePath: string | null;
  autoupdate: boolean;
  startWithWindows: boolean;
  startMinimized: boolean;
  quitOnClose: boolean;
  maxBackupsFolderSize: number;
  backupsEnabled: boolean;
  backupsFolderPath: string | null;
  backupsPath: string | null;
  lastBackupTime: number | null;
  darkMode?: boolean;
  updaterInfo?: any;
  WCL_REFRESH_TOKEN?: string | null;
  obsEnabled: boolean;
  obsPort: number;
  obsPassword: string;
  windowSettings: {
	width: number;
	height: number;
	maximized: boolean;
	x?: number;
	y?: number;
  };
  timelineWindowBounds?: {
	width: number;
	height: number;
	x: number;
	y: number;
  };
  reviewVideoManualSyncOffsets?: Record<string, number>;
}

const store = new Store<StoreSchema>({
  defaults: {
    authToken: null,
    updatePath: null,
    relativePath: null,
    autoupdate: false,
    startWithWindows: true,
    startMinimized: true,
    quitOnClose: false,
    maxBackupsFolderSize: 524,
    backupsEnabled: false,
    backupsFolderPath: null,
	backupsPath: null,
	lastBackupTime: null,
	darkMode: true,
  obsEnabled: false,
  obsPort: 4455,
  obsPassword: '',
	windowSettings: {
		width: 900,
		height: 600,
		maximized: false,
	},
  },
});

export default store;
