import { useRootStore } from "../stores/root"
import type { File as Recording } from "../types/global"
import { supabase } from "../../supabase/client"

const endpoint = import.meta.env.VITE_LIBRARY_URL
const unavailable = "Library unavailable. Your recording is still available locally."

async function call(action: string, owner?: string, params: Record<string, unknown> = {}) {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    apikey: import.meta.env.VITE_SUPABASE_ANON_KEY,
  }
  headers.Authorization = "Bearer " + headers.apikey
  if (owner) {
    const user = useRootStore().user
    if (!user?.paid || !user.token || user.id !== owner)
      throw new Error("Library session required.")
    headers.Authorization = "Bearer " + user.token
  }
  const response = await fetch(endpoint, {
    method: "POST",
    headers,
    body: JSON.stringify({ action, owner, ...params }),
    signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) {
    const data = await response.json().catch(() => ({}))
    throw new Error(data.error || unavailable)
  }
  return response.json()
}

export async function provider() {
  if (!endpoint) return "legacy"
  const { mode } = await call("mode")
  if (mode !== "r2" && mode !== "legacy") throw new Error(unavailable)
  return mode as "legacy" | "r2"
}

export const listRecordings = (
  owner: string,
  cursor?: string,
): Promise<{ items: Recording[]; cursor: string | null }> => call("list", owner, { cursor })
export async function removeRecording(owner: string, id: string) {
  const result = await call("delete", owner, { id })
  if (result?.deleted !== true) throw new Error("Storage did not confirm deletion")
}

async function legacyUrl(owner: string, name: string): Promise<string> {
  const { data, error } = await supabase.storage
    .from("uploaded_files")
    .createSignedUrls([`${owner}/${name}`], 60)
  if (error || data?.[0]?.error || !data?.[0]?.signedUrl)
    throw new Error("Unable to open recording")
  return data[0].signedUrl
}

export async function readRecording(
  owner: string,
  file: Recording,
  signal?: AbortSignal,
): Promise<Blob> {
  const store = useRootStore()
  const assertCurrent = () => {
    signal?.throwIfAborted()
    if (!owner || !store.user?.paid || store.user.id !== owner)
      throw new Error("Library session required.")
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    assertCurrent()
    const url = file.format
      ? (await call("read", owner, { id: file.id })).url
      : await legacyUrl(owner, file.name)
    assertCurrent()
    const response = await fetch(url, { signal })
    if (response.ok) {
      const blob = await response.blob()
      assertCurrent()
      return blob
    }
    // Supabase also returns 400 for expired signed links.
    if (![401, 403].includes(response.status) && (file.format || response.status !== 400)) break
  }
  throw new Error("Cannot load recording. Try again.")
}

export async function saveRecording(
  owner: string,
  name: string,
  source: string,
): Promise<Recording> {
  const sourceResponse = await fetch(source)
  if (!sourceResponse.ok) throw new Error("Recording unavailable.")
  const data = await sourceResponse.blob()
  const header = new Uint8Array(await data.slice(0, 12).arrayBuffer())
  const wav =
    String.fromCharCode(...header.slice(0, 4)) === "RIFF" &&
    String.fromCharCode(...header.slice(8)) === "WAVE"
  const format = wav ? "wav" : "webm"
  // Keep only a fingerprint and a random request ID across popup restarts.
  const fingerprint = Array.from(
    new Uint8Array(await crypto.subtle.digest("SHA-256", await data.arrayBuffer())),
  ).join("-")
  const key = JSON.stringify([owner, name, fingerprint])
  const { libraryRetry } = await chrome.storage.local.get("libraryRetry")
  const requestId =
    libraryRetry?.key === key && libraryRetry.until > Date.now()
      ? libraryRetry.id
      : crypto.randomUUID()
  await chrome.storage.local.set({
    libraryRetry: { key, id: requestId, until: Date.now() + 10 * 60_000 },
  })
  const params = { name, format, requestId, bytes: data.size }
  const done = async (saved: Recording) => {
    if ((await chrome.storage.local.get("libraryRetry")).libraryRetry?.id === requestId)
      await chrome.storage.local.remove("libraryRetry")
    return saved
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    const { url, id, item } = await call("reserve", owner, params)
    if (item) return done(item)
    const response = await fetch(url, {
      method: "PUT",
      headers: { "Content-Type": "audio/" + format, "If-None-Match": "*" },
      body: data,
    })
    if (response.status === 403) continue
    // A lost success response can leave the conditional PUT already committed.
    if (!response.ok && response.status !== 412) break
    return done((await call("finish", owner, { id })).item)
  }
  throw new Error("Save failed. Retry or download locally.")
}
