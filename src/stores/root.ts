import { provider, listRecordings } from "../composables/library"
import { defineStore } from "pinia"
import { ref } from "vue"
import { ExtPayUser, File } from "../types/global"
import { supabase } from "../../supabase/client"

export const useRootStore = defineStore("root", () => {
  const user = ref<ExtPayUser>(null)
  const files = ref<File[]>([])
  const isFetchingFiles = ref<boolean>(false)
  const currentOffset = ref<number>(0)
  const pageLimit = ref<number>(50)
  const showLoadMoreBtn = ref<boolean>(true)

  const backend = ref<"legacy" | "r2" | null>(null)
  const libraryError = ref("")
  let cursor: string | undefined
  let generation = 0

  function resetLibrary() {
    generation++
    files.value = []
    backend.value = null
    currentOffset.value = 0
    cursor = undefined
    libraryError.value = ""
    isFetchingFiles.value = false
    showLoadMoreBtn.value = true
  }

  async function fetchUserFiles(userId: string): Promise<File[]> {
    if (!userId || user.value?.id !== userId || isFetchingFiles.value) return []
    const current = generation
    libraryError.value = ""
    isFetchingFiles.value = true
    try {
      const mode = await provider()
      if (current !== generation) return []
      if (backend.value && backend.value !== mode) {
        resetLibrary()
        return fetchUserFiles(userId)
      }
      backend.value = mode
      if (mode === "legacy") return await fetchLegacy(userId, current)
      const page = await listRecordings(userId, cursor)
      if (current !== generation) return []
      const seen = new Set(files.value.map((f) => f.id))
      files.value.push(...page.items.filter((f) => !seen.has(f.id)))
      cursor = page.cursor ?? undefined
      showLoadMoreBtn.value = !!cursor
      return page.items
    } catch {
      if (current === generation) libraryError.value = "Library unavailable. Please retry."
      return []
    } finally {
      if (current === generation) isFetchingFiles.value = false
    }
  }

  async function fetchLegacy(userId: string, current: number): Promise<File[]> {
    let fetchedFiles: File[] = []
    const { data, error } = await supabase.storage.from("uploaded_files").list(userId, {
      limit: pageLimit.value,
      offset: currentOffset.value,
      sortBy: { column: "created_at", order: "desc" },
    })

    if (current !== generation) return []
    if (error) throw error

    if (data.length) {
      // Workaround for placeholder bug - https://github.com/supabase/supabase/issues/9155
      fetchedFiles = data.filter((file) => file.name !== ".emptyFolderPlaceholder")

      const seen = new Set(files.value.map((file) => file.name))
      for (const file of fetchedFiles) {
        if (seen.has(file.name)) continue
        seen.add(file.name)
        files.value.push(file)
      }

      currentOffset.value = currentOffset.value + pageLimit.value
    }

    // Hide load more btn when last file is fetched
    if (data.length < pageLimit.value) {
      showLoadMoreBtn.value = false
    }

    return fetchedFiles
  }

  return {
    user,
    backend,
    libraryError,
    resetLibrary,
    files,
    isFetchingFiles,
    fetchUserFiles,
    showLoadMoreBtn,
  }
})
