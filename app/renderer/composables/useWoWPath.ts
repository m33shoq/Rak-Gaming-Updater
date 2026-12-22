import { onScopeDispose, ref } from 'vue';
import { IPC_EVENTS } from '@/events';

export function useWoWPath() {
	const wowPath = ref('');
	const installBusy = ref(true);
	let receivedUpdate = false;
	const subscription = ipc.on(IPC_EVENTS.UPDATER_INSTALL_BUSY_CHANGED, (_event, busy: boolean) => {
		receivedUpdate = true;
		installBusy.value = busy;
	});
	onScopeDispose(() => ipc.off(subscription));

	void ipc.invoke(IPC_EVENTS.UPDATER_INSTALL_BUSY_GET).then((busy: boolean) => {
		if (!receivedUpdate) installBusy.value = busy;
	});
	void ipc.invoke(IPC_EVENTS.UPDATER_GET_WOW_PATH).then((path: string | null) => {
		if (!wowPath.value) wowPath.value = path || '';
	});

	async function selectPath() {
		if (installBusy.value) return;
		const path = await ipc.invoke(IPC_EVENTS.UPDATER_SELECT_WOW_PATH);
		if (path) wowPath.value = path;
	}

	return { wowPath, selectPath, installBusy };
}
