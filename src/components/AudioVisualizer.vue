<template>
	<!-- Single file  -->
	<div 
		v-if="variant === 'single-file'"
	>
		<v-row 
			dense 
			class="mb-2"
		>
			<v-col>
				<v-sheet
					class="rounded-lg bg-grey-darken-4"
				>
					<div 
						id="waveform" 
						ref="wavesurfer"
						data-test="waveform" 
					/>
				</v-sheet>
			</v-col>
		</v-row>
	
		<!-- Play / Delete 		 -->
		<v-row 
			dense 
		>
			<v-spacer />
			<v-col cols="auto">
				<v-btn
					:append-icon="isPlaying ? 'mdi-pause' : 'mdi-play'"
					class="elevation-0"
					:text="isPlaying ? 'Pause' : 'Play'"
					color="success"
					data-test="playButton"
					@click="togglePlay"
				/>
			</v-col>
			<v-col cols="auto">
				<v-btn
					append-icon="mdi-trash-can"
					class="elevation-0"
					text="Delete"
					data-test="deleteButton"
					@click="$emit('delete')"
				/>
			</v-col>
		</v-row>
	</div>

	<!-- Compact/List view  -->
	 <div v-if="variant === 'list'" data-test="audioVisualizerListView">
		<v-row 
			dense
			align="center"
		>
			<v-col cols="2">
				<v-btn 
					@click="togglePlay"
					:icon="isPlaying ? 'mdi-pause' : 'mdi-play'"
					class="elevation-0"
					data-test="playButtonList"
					size="small" 
					:color="progressColor"
				/>
			</v-col>
			<v-col cols="7">
				<v-card-subtitle 
					data-test="sampleTitle" 
					class="text-truncate"
				>{{ title }}
				</v-card-subtitle>
				<v-sheet>
					<div 
						id="waveform" 
						ref="wavesurfer"
						data-test="waveform" 
					/>
				</v-sheet>
			</v-col>
			<v-col cols="3">
				<v-row dense no-gutters>
					<v-col cols="auto">									
						<v-btn 
							@click="$emit('download')"
							icon="mdi-download" 
							variant="text"
							size="small"
						></v-btn>
					</v-col>
					<v-col cols="auto">
						<v-btn 
							@click="$emit('delete')"
							icon="mdi-trash-can" 
							variant="text"
							size="small"
							color="grey"
							:loading="isDeletingFile"
						></v-btn>
					</v-col>
				</v-row>
			</v-col>
		</v-row>
	 </div>
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount } from 'vue';
import type { Ref } from 'vue';
import WaveSurfer from 'wavesurfer.js'

interface Props {
	src?: string,
	loadAudio?: (signal: AbortSignal) => Promise<Blob>,
	waveColor?: string,
	progressColor?: string,
	variant?: "single-file" | "list"
	title?: string,
	isDeletingFile?: boolean,
}

const props = withDefaults(defineProps<Props>(), {
	waveColor: '#FFF',
	progressColor: '#e255a1',
	variant: "single-file",
	isDeletingFile: false,
})

const emit = defineEmits<{
  (e: "failed"): void
  (e: "played"): void
  (e: 'delete'): void
  (e: 'download'): void
}>()

const wavesurfer: Ref<HTMLElement | null> = ref(null)
const isPlaying = ref(false)
const controller = new AbortController()
let player: WaveSurfer | undefined
let loading = false
let loaded = false

onMounted(() => {
	if (!wavesurfer.value) return
	player = WaveSurfer.create({
		container: wavesurfer.value,
		height: props.variant === "single-file" ? 80 : 20,
		waveColor: props.waveColor,
		progressColor: props.progressColor,
		url: props.loadAudio ? undefined : props.src,
		normalize: true,
	})
	player.on("finish", () => { isPlaying.value = false })
})

onBeforeUnmount(() => {
	controller.abort()
	player?.destroy()
	player = undefined
})

const togglePlay = async () => {
	if (!player || loading) return
	if (isPlaying.value) {
		player.pause()
		isPlaying.value = false
		return
	}
	loading = true
	try {
		if (props.loadAudio && !loaded) {
			const blob = await props.loadAudio(controller.signal)
			controller.signal.throwIfAborted()
			await player.loadBlob(blob)
			loaded = true
		}
		controller.signal.throwIfAborted()
		await player.play()
		controller.signal.throwIfAborted()
		isPlaying.value = true
		emit("played")
	} catch {
		if (!controller.signal.aborted) emit("failed")
	} finally {
		loading = false
	}
}
</script>
