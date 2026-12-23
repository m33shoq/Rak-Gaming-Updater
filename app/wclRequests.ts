export type WclRequestResult<T> =
	| { success: true; data: T }
	| { success: false; error: string };

// Electron can acknowledge an unchanged result without cloning the data
// across IPC. Only complete responses have an ID the renderer can reuse.
export type WclFightResult<T> =
	| { success: true; data: T; resultID?: number }
	| { success: true; unchanged: true }
	| { success: false; error: string };

export type WclTimelineTrackUpdate = {
	reportCode: string;
	fightID: number;
	encounterID?: number;
	track: 'events' | 'cooldowns';
};

export function isBossCastDataComplete(data: reviewFightBossCastData) {
	return data.interruptsComplete !== false && data.targetDetailsComplete !== false;
}
