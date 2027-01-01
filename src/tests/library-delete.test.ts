import { expect, it, vi } from "vitest"
import { useUtils } from "../composables/useUtils"

const remove = vi.hoisted(() => vi.fn())
vi.mock("../../supabase/client", () => ({
  supabase: { storage: { from: () => ({ remove }) } },
}))

it("removes a legacy item from the UI only after Supabase confirms its exact path", async () => {
  const { deleteFile } = useUtils()
  for (const data of [[], null, [{ name: "someone-else/take.wav" }]]) {
    remove.mockResolvedValueOnce({ data, error: null })
    await expect(deleteFile("take.wav", "owner")).rejects.toThrow()
  }
  remove.mockResolvedValueOnce({ data: [{ name: "owner/take.wav" }], error: null })
  await expect(deleteFile("take.wav", "owner")).resolves.toBeUndefined()
  expect(remove).toHaveBeenLastCalledWith(["owner/take.wav"])
})
