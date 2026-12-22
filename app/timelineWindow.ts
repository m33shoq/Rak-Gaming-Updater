export type ReviewTimelineViewMode = 'fight' | 'comparison' | 'replay';

export type ReviewPlayerHotkeyInput = {
	key: string;
	code: string;
	altKey: boolean;
	ctrlKey: boolean;
	metaKey: boolean;
	repeat: boolean;
	shiftKey: boolean;
};

export type ReviewTimelineWindowContext = {
	reportCode: string;
	fightID: number;
	reportDetails: reportDetails;
	dataSnapshot: ReviewTimelineWindowDataSnapshot;
	phases: reviewPhaseMarker[];
	fightStartTime: number;
	fightDuration: number;
	cursorPercent: number;
	playing: boolean;
	hasRecording: boolean;
	viewMode: ReviewTimelineViewMode;
	title: string;
};

export type ReviewTimelineWindowAction =
	| { type: 'seek'; timestampSeconds: number }
	| { type: 'seek-pull'; fightID: number; timestampSeconds: number }
	| { type: 'open-fight'; fightID?: number }
	| { type: 'open-death'; deathID: number }
	| { type: 'open-pull-death'; fightID: number; deathID: number }
	| { type: 'set-playing'; playing: boolean }
	| { type: 'step'; seconds: number }
	| { type: 'player-hotkey'; input: ReviewPlayerHotkeyInput }
	| { type: 'view-mode'; viewMode: ReviewTimelineViewMode };

export type ReviewTimelineWindowFightData = {
	fightID: number;
	fightEvents?: fightEvent[];
	fightEventsCachedAt?: number;
	cooldownData?: reviewFightCooldownData;
	cooldownDataCachedAt?: number;
	bossCastData?: reviewFightBossCastData;
	bossCastDataCachedAt?: number;
};

export type ReviewTimelineWindowDataSnapshot = {
	reportCode: string;
	cooldownDataInvalidatedAt?: number;
	bossCastDataInvalidatedAt?: number;
	fights: ReviewTimelineWindowFightData[];
};

export type ReviewTimelineReattachReason =
	| 'timeline-closed'
	| 'main-hidden'
	| 'main-minimized'
	| 'context-unavailable';

export type ReviewTimelineReattachedPayload = {
	reason: ReviewTimelineReattachReason;
	returnToReviews: boolean;
};

export function shouldExpandTimelineAfterReattach(
	payload?: Partial<ReviewTimelineReattachedPayload>,
): boolean {
	return payload?.reason !== 'timeline-closed' || payload.returnToReviews === true;
}
