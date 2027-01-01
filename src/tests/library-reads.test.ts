import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { createPinia, setActivePinia } from "pinia"
import { useRootStore } from "../stores/root"
import { readRecording } from "../composables/library"

const list = vi.hoisted(() => vi.fn())
const createSignedUrls = vi.hoisted(() => vi.fn())
vi.mock("../../supabase/client", () => ({
  supabase: { storage: { from: () => ({ list, createSignedUrls }) } },
}))

const file = { name: " Old take.wav", id: "item", created_at: "2026-01-01" }
const signed = (url: string) => ({ data: [{ signedUrl: url, error: null }], error: null })
const fetchAudio = vi.fn()

beforeEach(() => {
  vi.resetAllMocks()
  vi.stubGlobal("fetch", fetchAudio)
  setActivePinia(createPinia())
  useRootStore().user = { id: "owner", email: "owner@example.test", paid: true }
})
afterEach(() => vi.unstubAllGlobals())

it("opens a legacy Library without signing or downloading audio, then signs just the requested name", async () => {
  list.mockResolvedValue({ data: [file, { name: ".emptyFolderPlaceholder" }], error: null })
  const store = useRootStore()
  await store.fetchUserFiles("owner")
  expect(createSignedUrls).not.toHaveBeenCalled()
  expect(fetchAudio).not.toHaveBeenCalled()
  expect(store.files).toEqual([file])
  createSignedUrls.mockResolvedValueOnce(signed("https://fixture.test/first"))
    .mockResolvedValueOnce(signed("https://fixture.test/next"))
  fetchAudio.mockImplementation(async () => new Response("original"))
  for (const action of ["play", "download"]) {
    const audio = await readRecording("owner", store.files[0])
    expect(await audio.text(), action).toBe("original")
  }
  expect(createSignedUrls).toHaveBeenCalledTimes(2)
  expect(createSignedUrls).toHaveBeenLastCalledWith(["owner/ Old take.wav"], 60)
  expect(fetchAudio.mock.calls.map(([url]) => url)).toEqual(["https://fixture.test/first", "https://fixture.test/next"])
})

it("retries an expired Supabase link once and stops on persistent failure", async () => {
  createSignedUrls.mockResolvedValue(signed("https://fixture.test/object"))
  fetchAudio.mockResolvedValueOnce(new Response(null, { status: 400 }))
    .mockResolvedValueOnce(new Response("recovered"))
    .mockImplementation(async () => new Response(null, { status: 400 }))
  expect(await (await readRecording("owner", file)).text()).toBe("recovered")
  await expect(readRecording("owner", file)).rejects.toThrow()
  expect(createSignedUrls).toHaveBeenCalledTimes(4)
})

it("rejects missing signatures and stops an in-flight read when the owner changes", async () => {
  createSignedUrls.mockResolvedValueOnce({ data: [{ error: "missing" }], error: null })
  await expect(readRecording("owner", file)).rejects.toThrow()
  createSignedUrls.mockImplementationOnce(async () => {
    useRootStore().user.id = "another"
    return signed("https://fixture.test/old")
  })
  await expect(readRecording("owner", file)).rejects.toThrow()
  expect(fetchAudio).not.toHaveBeenCalled()
})
