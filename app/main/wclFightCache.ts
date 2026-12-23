import type { WclFightResult, WclRequestResult } from '@/wclRequests';

const FIGHT_DATA_TTL_MS = 30 * 60 * 1000;

// One instance per track in Electron. Only completed, usable results get a
// lifetime. Removing a pending request also revokes its right to publish.
export class WclFightCache<T> {
	private readonly complete = new Map<string, { at: number; data: T; resultID: number }>();
	private readonly pending = new Map<string, Promise<WclFightResult<T>>>();
	private nextResultID = 0;

	constructor(
		private readonly isComplete: (data: T) => boolean = () => true,
		private readonly limit = Infinity,
	) {}

	clear() {
		this.complete.clear();
		this.pending.clear();
	}

	read(
		key: string,
		{ force, knownResultID }: { force?: boolean; knownResultID?: number },
		load: () => Promise<WclRequestResult<T>>,
		onFresh?: () => void,
	): Promise<WclFightResult<T>> {
		const pending = this.pending.get(key);
		if (pending) return pending;

		const cached = this.complete.get(key);
		if (!force && cached && Date.now() - cached.at < FIGHT_DATA_TTL_MS) {
			// Only the bounded replay cache needs access ordering.
			if (this.limit !== Infinity) {
				this.complete.delete(key);
				this.complete.set(key, cached);
			}
			return Promise.resolve(knownResultID === cached.resultID
				? { success: true, unchanged: true }
				: { success: true, data: cached.data, resultID: cached.resultID });
		}

		// A failed or partial refresh must never uncover the previous result.
		this.complete.delete(key);
		const request = load().then(result => {
			if (this.pending.get(key) !== request) {
				return { success: false as const, error: 'WCL session changed' };
			}
			if (result.success && this.isComplete(result.data)) {
				const now = Date.now();
				for (const [id, entry] of this.complete) {
					if (now - entry.at >= FIGHT_DATA_TTL_MS) this.complete.delete(id);
					else if (this.limit === Infinity) break;
				}
				const resultID = ++this.nextResultID;
				this.complete.set(key, { at: now, data: result.data, resultID });
				if (this.complete.size > this.limit) {
					this.complete.delete(this.complete.keys().next().value!);
				}
				onFresh?.();
				return { ...result, resultID };
			}
			return result;
		}).finally(() => {
			if (this.pending.get(key) === request) this.pending.delete(key);
		});
		this.pending.set(key, request);
		return request;
	}
}
