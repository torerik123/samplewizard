<template>
	<div v-if="user?.paid">
		<v-alert v-if="libraryError || actionError" type="error" density="compact">
			{{ libraryError || actionError }}
			<v-btn v-if="libraryError && user.id" @click="fetchUserFiles(user.id)">Retry</v-btn>
		</v-alert>
		<v-sheet color="transparent" v-if="user.id && !libraryError && !isFetchingFiles && !sortedFiles.length">
			<v-card text="You have no saved files." />
		</v-sheet>

		<v-sheet color="transparent" v-else-if="user.id">

			<v-row
				v-for="file in sortedFiles" 
				:key="file.id || file.name"
				dense
				no-gutters
				align="center"
				class="mb-1"
			>
				<v-col>
					<AudioVisualizer 
						:loadAudio="signal => readRecording(user.id, file, signal)"
						@failed="actionError = playbackError"
						@played="clearPlaybackError"
						variant="list"
						:title="file.name"
						@delete="deleteFromLibrary(file)"
						@download="downloadLibraryFile(file)"
						:isDeletingFile="showDeleteSpinner(file.name)"
					/>
				</v-col>
			</v-row>

			<!-- Load more  -->
			<v-row>
				<v-col>
					<v-btn 
						v-if="showLoadMoreBtn && !libraryError"
						@click="fetchUserFiles(user.id)"
						text="Load more..."
						block 
						:loading="isFetchingFiles"
						data-test="loadMoreBtn"
					/>
				</v-col>
			</v-row>
		</v-sheet>
	</div>

	<div v-else>
		<LoginOrSignupBtn message="The library feature is only available to premium users."/>
	</div>
</template>

<script setup lang="ts">
import { provider, readRecording, removeRecording } from "../composables/library"
import { ref, computed, onBeforeUnmount, watch } from "vue"
import LoginOrSignupBtn from "../components/LoginOrSignupBtn.vue"

// Components
import AudioVisualizer from '../components/AudioVisualizer.vue'
import { useUtils } from "../composables/useUtils"

import { useRootStore } from "../stores/root"
import { storeToRefs } from "pinia"

// Types 
import type { File, SortOptions } from "../types/global"

const { 
	user, libraryError,
	files,
	isFetchingFiles,
	showLoadMoreBtn, 
} = storeToRefs(useRootStore())

const { fetchUserFiles } = useRootStore() 

const {
	deleteFile, createWAVBlob,
} = useUtils()

// Files
const deletingFiles = ref<string[]>([])

const showDeleteSpinner = (filename) => {
	return deletingFiles.value.length ? deletingFiles.value.includes(filename) : false
}

const selectedSortOption = ref<SortOptions>("desc_date")

const sortedFiles = computed(() => {
	return sortFiles([...files.value], selectedSortOption.value)
})

const sortFiles = (files: File[], order: SortOptions = "desc_date"): File[] => {
	switch (order.toLowerCase()) {
		case "desc_date":
			// Sort by date descending
			return files.sort((a, b) => new Date(b.created_at).getTime() - new Date(a.created_at).getTime())
		case "asc_date":
			// Sort by date ascending
			return files.sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime())
		case "asc_name":
			// Sort alphabetically ascending
			return files.sort((a, b) => a.name.localeCompare(b.name))
		case "desc_name":
			// Sort alphabetically descending
			return files.sort((a, b) => b.name.localeCompare(a.name))
		default:
			return files
	}
}

const actionError = ref("")
const playbackError = "Playback failed. Please retry."
const clearPlaybackError = () => {
	if (actionError.value === playbackError) actionError.value = ""
}
let controller = new AbortController()
const clear = () => {
	controller.abort()
	controller = new AbortController()
	actionError.value = ""
	deletingFiles.value = []
}
watch(() => user.value?.id, clear)
onBeforeUnmount(clear)

const downloadLibraryFile = async (file: File) => {
	const { signal } = controller
	actionError.value = ""
	try {
		let blob = await readRecording(user.value.id, file, signal)
		if (file.format === "webm") {
			const context = new AudioContext()
			try {
				blob = createWAVBlob(await context.decodeAudioData(await blob.arrayBuffer()))
			} finally {
				await context.close()
			}
		}
		signal.throwIfAborted()
		const url = URL.createObjectURL(blob)
		try {
			await chrome.downloads.download({ url, filename: file.name })
		} finally {
			setTimeout(() => URL.revokeObjectURL(url), 60000)
		}
	} catch {
		if (!signal.aborted) actionError.value = "Download failed. Please retry."
	}
}

const deleteFromLibrary = async (file: File) => {
	const { signal } = controller
	if (deletingFiles.value.includes(file.name)) return
	deletingFiles.value.push(file.name)
	actionError.value = ""
	try {
		if (import.meta.env.VITE_LIBRARY_URL && await provider() !== (file.format ? "r2" : "legacy")) {
			throw new Error("Library changed")
		}
		signal.throwIfAborted()
		if (file.format) await removeRecording(user.value.id, file.id)
		else await deleteFile(file.name, user.value.id)
		if (!signal.aborted) files.value = files.value.filter(item => item !== file)
	} catch {
		if (!signal.aborted) actionError.value = "Could not confirm deletion. Please retry."
	} finally {
		if (!signal.aborted) deletingFiles.value = deletingFiles.value.filter(name => name !== file.name)
	}
}
</script>
