// @vitest-environment node
import { it, expect } from "vitest"
import { mkdtemp, unlink, rmdir } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  inventory,
  retainedVersion,
  selectionVersion,
  reviewedInventory,
  report,
} from "./inventory.mjs"
import { budget } from "./budget.mjs"
import { bucket } from "../../supabase/functions/library/r2.mjs"

it("pages a read-only inventory and identifies ambiguous recordings", async () => {
  const rows = [
    "a/.emptyFolderPlaceholder",
    "a/riff.wav",
    "a/riff.webm",
    "b/riff.wav",
    "c/x.wav",
  ].map((name) => ({
    name,
    matches: name.startsWith("c") ? 0 : 1,
    size: name.includes("Placeholder") ? 0 : 100,
    created_at: 1,
    updated_at: 1,
  }))
  const result = await inventory(async (sql, [after, limit]) => {
    expect(sql).toMatch(/^select/)
    return limit ? rows.filter((r) => r.name > after).slice(0, limit) : [{ bytes: "123" }]
  }, 2)
  expect(result).toMatchObject({
    markers: 1,
    count: 4,
    bytes: 400,
    largest: 100,
    databaseBytes: 123,
    formats: { wav: { count: 3, bytes: 300 }, webm: { count: 1, bytes: 100 } },
    problems: ["a/riff.webm", "c/x.wav"],
    owners: { a: { count: 2, bytes: 200 }, b: { count: 1, bytes: 100 }, unknown: { count: 1 } },
  })
  expect(result.items.map(({ name }) => name)).toEqual(rows.slice(1).map(({ name }) => name))
  expect(result.items.every((item) => item.updated_at === 1)).toBe(true)
})
it("retains legacy display names while rejecting path separators and absent owners", async () => {
  const names = [
    "a/Old sample (take 2, raw).wav",
    "a/nested/recording.wav",
    "a/unsafe\\recording.wav",
    "unknown/missing.wav",
  ]
  const rows = names.map((name) => ({
    name,
    size: 844,
    matches: name.startsWith("a/") ? 1 : 0,
    created_at: 1,
    updated_at: 1,
  }))
  const result = await inventory(async (_, params) => (params.length ? rows : [{ bytes: 1 }]))
  expect(result.problems).toEqual(names.slice(1))
  expect(result.items[0].base).toBe("Old sample (take 2, raw)")
})
it("signs an immutable object with exact size and format", async () => {
  const r2 = bucket({
    R2_ACCOUNT_ID: "0".repeat(32),
    R2_BUCKET: "test",
    R2_ACCESS_KEY_ID: "fake",
    R2_SECRET_ACCESS_KEY: "fake",
  })
  const link = new URL(await r2.sign("owner/123", { bytes: 844, format: "wav" }))
  expect(link.searchParams.get("X-Amz-SignedHeaders")).toBe(
    "content-length;content-type;host;if-none-match",
  )
  expect(link.searchParams.get("X-Amz-Expires")).toBe("60")
  expect(link.pathname).toBe("/test/owner/123")
})

it("keeps only the reviewed unmapped file in Supabase and counts it in the budget", async () => {
  const held = {
    id: "source-id",
    name: "unknown/recording.wav",
    matches: 0,
    size: "256",
    created_at: "2026-01-01T10:00:00Z",
    updated_at: "2026-01-01T10:00:00Z",
  }
  const matched = { ...held, id: "other-id", name: "owner/capture.wav", matches: 1 }
  const rows = [matched, held]
  const query = async (_, params) =>
    params.length ? rows : [{ bytes: 1, bucket_id: "uploaded_files" }]
  const version = retainedVersion(held)
  const result = await inventory(query, 500, version)
  expect(result.items.map((item) => item.id)).toEqual(["other-id"])
  expect(result.retained).toEqual({ version, bytes: 256 })
  expect(result.problems).toEqual([])
  expect(result.bytes).toBe(256)
  expect(budget(result, zeroUsage).checks.remainingStorage.estimated).toBe(256)
  rows.push({ ...held, id: "new-id", name: "unknown/another.wav" })
  expect((await inventory(query, 500, version)).problems).toEqual(["unknown/another.wav"])
  held.matches = 1
  await expect(inventory(query, 500, version)).rejects.toThrow("retained")
  held.matches = 0
  held.updated_at = "2026-01-01T10:00:01Z"
  await expect(inventory(query, 500, version)).rejects.toThrow("retained")
})

it("stops before copying when the reviewed set of matched files changes", async () => {
  const matched = {
    id: "1",
    name: "a/riff.wav",
    matches: 1,
    size: 844,
    created_at: 1,
    updated_at: 1,
  }
  const held = { ...matched, id: "2", name: "b/held.wav", matches: 0 }
  const query = async (_, params) => (params.length ? [matched, held] : [{ bytes: 1 }])
  const record = { version: retainedVersion(held), selection: selectionVersion([matched]) }
  const dir = await mkdtemp(join(tmpdir(), "samplewizard-fixture-"))
  const path = join(dir, "test.private.json")
  await report(path, record)
  try {
    const plan = await reviewedInventory(query, path)
    expect(plan.items.map((item) => item.id)).toEqual(["1"])
    matched.updated_at++
    await expect(reviewedInventory(query, path)).rejects.toThrow("reviewed selection")
  } finally {
    await unlink(path)
    await rmdir(dir)
  }
})

const zeroUsage = {
  otherDatabaseBytes: 0,
  otherProjectStorageBytes: 0,
  egressBytes: 0,
  proOtherEgressBytes: 0,
  cachedEgressBytes: 0,
  functionInvocations: 0,
  otherR2Bytes: 0,
  growthAndStagingBytes: 0,
  otherA: 0,
  otherB: 0,
  copyPasses: 3,
}
it("keeps migration egress separate and rejects missing inputs or exhausted budgets", () => {
  const usage = zeroUsage
  const data = {
    problems: [],
    bytes: 3e9,
    buckets: [{ bucket_id: "uploaded_files", bytes: 3e9 }],
    databaseBytes: 1e6,
    estimatedMetadataBytes: 4000,
    initialCopy: { classA: 1, classB: 2 },
  }
  expect(budget(data, usage)).toMatchObject({ preDowngradeEgressBytes: 9e9, withinMargin: true })
  const atMargin = budget(data, { ...usage, proOtherEgressBytes: 191e9 })
  expect(atMargin.alerts).toEqual([{ metric: "proEgress", status: "action" }])
  expect(budget(data, { ...usage, otherB: 7e6 }).alerts).toEqual([
    { metric: "r2ClassB", status: "warning" },
  ])
  expect(atMargin.checks.proEgress).toEqual({
    estimated: 200e9, allowance: 250e9, withinMargin: true,
  })
  const over = budget(data, { ...usage, proOtherEgressBytes: 191e9 + 1 })
  expect(over.withinMargin).toBe(false)
  expect(over.checks.egress.estimated).toBe(0)
  expect(() => budget(data, { ...usage, proOtherEgressBytes: undefined })).toThrow("proOtherEgressBytes")
  expect(budget(data, { ...usage, otherR2Bytes: 6e9 }).withinMargin).toBe(false)
  expect(() => budget(data, {})).toThrow()
})
