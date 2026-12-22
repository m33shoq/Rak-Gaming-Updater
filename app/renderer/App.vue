<script setup lang="ts">
import log from 'electron-log/renderer'
import { IPC_EVENTS, type AppUpdateDownloadState } from '@/events';
import { ref, watch } from 'vue';

import icon from '@/assets/icon.png';

import ButtonTab from "@/renderer/components/ButtonTab.vue";
import TabLogin from '@/renderer/components/TabLogin.vue';
import TabUpdater from '@/renderer/components/TabUpdater.vue';
import TabPusher from '@/renderer/components/TabPusher.vue';
import TabSettings from '@/renderer/components/TabSettings.vue';
import TabStatus from '@/renderer/components/TabStatus.vue';
import TabBackups from '@/renderer/components/TabBackups.vue';
import TabReviews from '@/renderer/components/TabReviews.vue';
import TabObsIntegration from '@/renderer/components/TabObsIntegration.vue';
import WinButtons from '@/renderer/components/WinButtons.vue';
import ErrorNotification from '@/renderer/components/ErrorNotification.vue';
import AppUpdateProgress from '@/renderer/components/AppUpdateProgress.vue';

import { useLoginStore } from '@/renderer/store/LoginStore';
import { useReviewsStore } from '@/renderer/store/ReviewsStore';
import { useUploadedFilesStore } from '@/renderer/store/UploadedFilesStore';
import { useConnectedClientsStore } from '@/renderer/store/ConnectedClientsStore';
import { useBackupStatusStore } from '@/renderer/store/BackupStatusStore';
import { getElectronStoreRef } from '@/renderer/store/ElectronRefStore';

import { useIpcOn } from '@/renderer/composables/useIpcOn';
import { useReviewTimelinePublisher } from '@/renderer/composables/useReviewTimelineWindowBridge';
import { useAppVersion } from '@/renderer/composables/useAppVersion';

// initialize all stores
const loginStore = useLoginStore();
const reviewsStore = useReviewsStore();
useReviewTimelinePublisher(reviewsStore);
const uploadedFilesStore = useUploadedFilesStore();
const connectedClientsStore = useConnectedClientsStore();
const backupStatusStore = useBackupStatusStore();
const darkMode = getElectronStoreRef('darkMode', true);

watch(darkMode, enabled => {
	document.documentElement.classList.toggle('dark', enabled);
}, { immediate: true });

const { appVersionInfo } = useAppVersion();

const selectedTab = ref('main');
const appUpdateDownloadState = ref<AppUpdateDownloadState | null>(null);

let receivedAppUpdateStateCallback = false;
useIpcOn(IPC_EVENTS.APP_UPDATE_DOWNLOAD_STATE_CALLBACK, (event, state: AppUpdateDownloadState) => {
	receivedAppUpdateStateCallback = true;
	appUpdateDownloadState.value = state;
});

void ipc.invoke(IPC_EVENTS.APP_UPDATE_DOWNLOAD_STATE_GET)
	.then((state: AppUpdateDownloadState | null) => {
		if (!receivedAppUpdateStateCallback) {
			appUpdateDownloadState.value = state;
		}
	})
	.catch((error) => {
		log.warn('Failed to get app update download state', error);
	});

const tabs = [
	{ name: 'main', svg: 'home', component: TabUpdater },
	{ name: 'pusher', svg: 'pusher', adminOnly: true, component: TabPusher },
	{ name: 'settings', svg: 'settings', component: TabSettings },
	{ name: 'status', svg: 'status', adminOnly: true, component: TabStatus },
	{ name: 'backups', label: 'tabname.backups', svg: 'backups', component: TabBackups },
	{ name: 'reviews', label: 'tabname.reviews', svg: 'reviews', component: TabReviews },
	{ name: 'obs-integration', label: 'tabname.obs_integration', svg: 'obs', component: TabObsIntegration }
];

let pendingDeepLink: AbortController | undefined;
function selectTab(tabName: string) {
	pendingDeepLink?.abort();
	selectedTab.value = tabName;
	log.debug(`Selected tab: ${tabName}`);
}

watch(
	[() => reviewsStore.hasPendingTimelineWindowActions, () => loginStore.isConnected],
	([hasPendingActions, isConnected]) => {
		if (hasPendingActions && isConnected && selectedTab.value !== 'reviews') selectTab('reviews');
	},
);

watch(() => reviewsStore.timelineWindowReturnToReviewsRevision, () => {
	if (loginStore.isConnected && selectedTab.value !== 'reviews') selectTab('reviews');
});

const errorMessage = ref<string | null>(null);

let errorResetTimer: NodeJS.Timeout | null = null;
function showError(msg: string) {
	if (errorResetTimer) {
		clearTimeout(errorResetTimer);
	}
	errorMessage.value = msg;
	errorResetTimer = setTimeout(() => {
		errorMessage.value = null;
	}, 3000); // Show for 3 seconds
}

type AppDeepLinkPayload = {
	tab: 'reviews';
	action: 'open-video';
	videoId: string;
	timestampSeconds: number;
	rawUrl: string;
};

async function handleDeepLink(payload: AppDeepLinkPayload) {
	if (payload.tab !== 'reviews' || payload.action !== 'open-video') {
		showError('Unsupported deep link.');
		return;
	}

	pendingDeepLink?.abort();
	pendingDeepLink = new AbortController();
	const { signal } = pendingDeepLink;
	let timeout = 15000; // 15 seconds
	while (!loginStore.isConnected && timeout > 0) {
		// Wait for login to complete, but timeout after 15 seconds to avoid infinite loop
		await new Promise(resolve => setTimeout(resolve, 500));
		if (signal.aborted) return;
		timeout -= 500;
	}

	if (!loginStore.isConnected) {
		showError('Log in to open review links.');
		return;
	}

	// Resolve the destination before mounting the player so startup cannot
	// play the previous selection while the catalog lookup is in flight.
	const result = await reviewsStore.openVideoFromDeepLink(payload.videoId, payload.timestampSeconds, signal);
	if (!result || signal.aborted) return;
	if (!result.success) {
		log.info('Failed to open review link from deep link', { payload, error: result.error });
		showError(result.error || 'Failed to open review link.');
		return;
	}
	selectTab('reviews');
	log.info('Handled deep link', payload);
}

useIpcOn(IPC_EVENTS.APP_UNCAUGHT_EXCEPTION_CALLBACK, (event, error) => {
	showError(`Uncaught Exception: ${error.message}`);
});

useIpcOn(IPC_EVENTS.APP_UNHANDLED_REJECTION_CALLBACK, (event, error) => {
	showError(`Unhandled Rejection: ${error.message}`);
});

useIpcOn(IPC_EVENTS.SOCKET_NOT_ENOUGH_PERMISSIONS_CALLBACK, (event, error) => {
	showError(`Error: Not enough permissions to perform this action.`);
});

useIpcOn(IPC_EVENTS.APP_DEEP_LINK_CALLBACK, (event, payload: AppDeepLinkPayload) => {
	void handleDeepLink(payload);
});

</script>

<template>
	<div class="m-0 flex h-screen flex-col bg-light1 p-0 font-main text-base text-slate-900 dark:bg-dark1 dark:text-gray-50" :class="{'dark': darkMode}">
		<div data-app-title-bar class="drag m-0 flex w-full items-center justify-between border-b border-slate-700/40 bg-slate-900 p-0 text-gray-50">
			<div class="flex items-center gap-2">
				<img :src="icon" alt="icon" class="h-10 mx-1 vertical-align align-middle" />
				<h1 class="font-bold text-3xl bg-gradient-to-r from-sky-600 via-blue-500 to-blue-600 text-transparent bg-clip-text animate-gradient">RG Updater</h1>
			</div>
			<div v-show="loginStore.isConnected">
				<ButtonTab v-for="tab in tabs"
					:key="tab.name"
					:label="tab.label && $t(tab.label)"
					@click="selectTab(tab.name)"
					v-show="!tab.adminOnly || loginStore.isAdmin"
					:disabled="selectedTab === tab.name"
					:svg="tab.svg"
				/>
			</div>
			<WinButtons class="w-22" />
		</div>
		<AppUpdateProgress v-if="appUpdateDownloadState" :state="appUpdateDownloadState" />
		<div class="flex-grow overflow-hidden">
			<transition name="fade">
				<ErrorNotification v-if="errorMessage" :label="errorMessage" />
			</transition>
			<TabLogin v-if="!loginStore.isConnected" />
			<template v-else v-for="tab in tabs">
				<component :is="tab.component" v-if="selectedTab === tab.name" />
			</template>
		</div>
		<footer
			class="bottom-0 flex w-full justify-between p-1 text-center text-sm font-medium"
			:class="loginStore.isConnected && loginStore.getServerRevision === 'dev'
				? 'bg-amber-100 text-amber-800 dark:bg-amber-950 dark:text-amber-300'
				: 'border-t border-slate-300/70 bg-light1 text-slate-600 dark:border-slate-700/40 dark:bg-dark1 dark:text-neutral-500'"
		>
			<p>
				<template v-if="loginStore.isConnected">
					Logged as: {{ loginStore.getUsername }} {{ loginStore.getRole || '' }}
					<template v-if="loginStore.getServerRevision"> · Server: {{ loginStore.getServerRevision }}</template>
				</template>
			</p>
			<p>Rak Gaming Updater {{ appVersionInfo.version }}-{{ appVersionInfo.releaseType }} by m33shoq</p>
		</footer>
	</div>
</template>

<style>
.fade-enter-active, .fade-leave-active {
  transition: opacity 0.8s;
}
.fade-enter-from, .fade-leave-to {
  opacity: 0;
}
.fade-enter-to, .fade-leave-from {
  opacity: 1;
}
</style>
