// @vitest-environment node
import { describe, expect, it } from "vitest"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { archiveSource, openArchive, stageObjects, importStaged } from "./stage.mjs"
import { fixture } from "./db.mjs"
import { retainedVersion, selectionVersion } from "./inventory.mjs"

async function setup() {
  const base = await mkdtemp(join(tmpdir(), "sw-backup-fixture-"))
  const accounts = Array.from({ length: 2 }, (_, i) => ({
    user_id: randomUUID(),
    user_email: i + "@example.test",
    settings: i ? { trim: true } : null,
  }))
  const rows = accounts.map(({ user_id: owner }, index) => ({
    owner,
    base: "recording " + index,
    name: owner + "/recording " + index + ".wav",
    id: randomUUID(),
    bytes: 44,
    size: "44",
    created_at: "2026-01-01 00:00:00+00",
    updated_at: "2026-01-01 00:00:00+00",
    format: "wav",
  }))
  const retained = { version: "a".repeat(64), bytes: 256 }
  const source = { items: rows, retained, bytes: 88, problems: [] }
  const plan = {
    version: retained.version,
    bytes: retained.bytes,
    count: 2,
    copyBytes: 88,
    selection: selectionVersion(rows),
  }
  const dir = join(base, "private")
  const contents = new Map(rows.map((row, i) => [row.id, Buffer.alloc(44, i + 1)]))
  const inputs = {
    dir,
    plan,
    snapshot: async () => source,
    owners: async () => accounts,
    download: async (row) => contents.get(row.id),
  }
  const cleanup = () => rm(base, { recursive: true, force: true })
  return { inputs, contents, rows, source, cleanup }
}

describe("private staging before the live schema is changed", () => {
  it("restores settings and audio, resumes immutable uploads and verifies against a fresh source", async () => {
    const { inputs, rows, contents, cleanup } = await setup()
    let archive
    try {
      const checksum = await archiveSource(inputs)
      await expect(archiveSource(inputs)).rejects.toMatchObject({ code: "EEXIST" })
      await expect(openArchive({ ...inputs, checksum: "wrong" })).rejects.toThrow(
        "checksum mismatch",
      )
      archive = await openArchive({ ...inputs, checksum })
      const objects = new Map()
      let stop = true
      const storage = {
        request: async (key, init) => {
          if (init.method === "GET")
            return objects.has(key)
              ? new Response(objects.get(key), { headers: { "Content-Type": "audio/wav" } })
              : new Response(null, { status: 404 })
          expect(init.method).toBe("PUT")
          expect(init.headers["If-None-Match"]).toBe("*")
          if (stop && key.startsWith(rows[1].owner + "/")) throw Error("disconnected")
          if (objects.has(key)) throw Error("overwriting a key")
          objects.set(key, Buffer.from(init.body))
          return new Response()
        },
      }
      const config = {
        archive,
        storage,
        bucket: "samplewizard-test",
        snapshot: inputs.snapshot,
        log: {},
      }
      await expect(stageObjects(config)).rejects.toThrow("independent source")
      await expect(stageObjects({ ...config, verifyOnly: false })).rejects.toThrow("disconnected")
      expect(config.log.complete).toBe(false)
      expect(objects.size).toBe(1)
      expect(config.log.unresolved).toHaveLength(1)
      expect(config.log.verified[0].owner).toBe(rows[0].owner)
      stop = false
      await stageObjects({ ...config, verifyOnly: false })
      expect(config.log.complete).toBe(true)
      expect(objects.size).toBe(2)
      const copied = structuredClone(config.log.verified)
      await stageObjects({ ...config, download: inputs.download })
      expect(config.log.verified).toEqual(copied)
      expect(config.log.destinationOwners).toEqual(config.log.owners)
      expect(config.log.scope).toBe("objects-only")
      contents.get(rows[0].id)[3]++
      await expect(stageObjects({ ...config, download: inputs.download })).rejects.toThrow(
        "Source differs",
      )
      expect(config.log.complete).toBe(false)
      expect(objects.size).toBe(2)
      await archive.close()
      archive = null
      const key = join(inputs.dir, retainedVersion(rows[1]) + ".wav")
      const corrupt = await readFile(key)
      corrupt[0]++
      await writeFile(key, corrupt)
      await expect(openArchive({ ...inputs, checksum })).rejects.toThrow("Archive audio mismatch")
    } finally {
      await archive?.close()
      await cleanup()
    }
  }, 30000)

  it("rejects a changed owner or exception and incomplete backups before any remote write", async () => {
    const { inputs, source, rows, cleanup } = await setup()
    try {
      await expect(archiveSource({ ...inputs, owners: async () => [] })).rejects.toThrow(
        "Owner backup",
      )
      source.retained.bytes++
      await expect(archiveSource(inputs)).rejects.toThrow("Retained object")
      source.retained.bytes--
      rows[0].owner = rows[1].owner
      await expect(archiveSource(inputs)).rejects.toThrow("owner")
    } finally {
      await cleanup()
    }
  })
})

it("stages 512 files for 64 owners and verifies every object without writing to the source", async () => {
  const base = await mkdtemp(join(tmpdir(), "sw-stage-full-"))
  const dir = join(base, "recovery")
  const accounts = Array.from({ length: 64 }, (_, i) => ({
    user_id: randomUUID(),
    user_email: "owner-" + i + "@example.test",
    settings: i % 2 ? null : { trim: true },
  }))
  const rows = Array.from({ length: 512 }, (_, i) => {
    const owner = accounts[i % accounts.length].user_id
    const base = "take-" + Math.floor(i / accounts.length)
    return {
      owner,
      base,
      name: owner + "/" + base + ".wav",
      id: randomUUID(),
      format: "wav",
      bytes: 44 + i,
      size: String(44 + i),
      created_at: "2026-01-01 00:00:00.123456+00",
      updated_at: "2026-01-02 00:00:00.123456+00",
    }
  })
  const retained = { version: "b".repeat(64), bytes: 256 }
  const source = {
    items: rows,
    problems: [],
    bytes: rows.reduce((total, r) => total + r.bytes, 0),
    retained,
  }
  const plan = {
    ...retained,
    count: rows.length,
    copyBytes: source.bytes,
    selection: selectionVersion(rows),
  }
  const snapshot = async () => source
  const download = async (row) => Buffer.alloc(row.bytes, row.bytes % 256)
  const objects = new Map()
  let active = 0,
    peak = 0,
    puts = 0
  const storage = {
    request: async (key, init) => {
      active++
      peak = Math.max(peak, active)
      try {
        await Promise.resolve()
        if (init.method === "GET")
          return objects.has(key)
            ? new Response(objects.get(key), { headers: { "Content-Type": "audio/wav" } })
            : new Response(null, { status: 404 })
        expect(init.method).toBe("PUT")
        expect(init.headers["If-None-Match"]).toBe("*")
        expect(objects.has(key)).toBe(false)
        objects.set(key, init.body)
        puts++
        return new Response()
      } finally {
        active--
      }
    },
  }
  let archive
  try {
    const checksum = await archiveSource({
      dir,
      plan,
      snapshot,
      owners: async () => accounts,
      download,
    })
    archive = await openArchive({ dir, plan, checksum })
    const config = { bucket: "samplewizard-test", archive, storage, snapshot, download }
    for (const verifyOnly of [false, true]) {
      const log = {}
      await stageObjects({ ...config, log, verifyOnly })
      expect(log.complete).toBe(true)
      expect(log.unresolved).toEqual([])
      expect(log.verified.map((item) => item.owner)).toEqual(rows.map((item) => item.owner))
      expect(Object.keys(log.destinationOwners)).toHaveLength(accounts.length)
      expect(log.destinationOwners).toEqual(log.owners)
      expect(objects.size).toBe(rows.length)
      expect(puts).toBe(rows.length)
    }
    expect(peak).toBeLessThanOrEqual(3)
  } finally {
    await archive?.close()
    await rm(base, { recursive: true, force: true })
  }
}, 30000)

it("only imports verified mappings, rechecks every byte and never writes to R2", async () => {
  const { inputs, cleanup, rows } = await setup()
  const ctx = await fixture()
  let archive
  try {
    const checksum = await archiveSource(inputs)
    archive = await openArchive({ ...inputs, checksum })
    for (const { user_id, user_email } of await inputs.owners())
      await ctx.query("insert into emails(user_id,user_email) values ($1,$2)", [user_id, user_email])
    await ctx.db.exec(await readFile("tools/library/policies/import.sql", "utf8"))
    await ctx.db.exec("set role library_import")
    const objects = new Map()
    const storage = {
      request: async (key, init) => {
        if (init.method === "PUT") {
          objects.set(key, Buffer.from(init.body))
          return new Response()
        }
        return objects.has(key)
          ? new Response(objects.get(key), { headers: { "Content-Type": "audio/wav" } })
          : new Response(null, { status: 404 })
      },
    }
    const config = { ...inputs, archive, storage, bucket: ctx.bucket }
    await stageObjects({ ...config, log: {}, verifyOnly: false })
    const proof = {}
    await stageObjects({ ...config, log: proof })
    const operations = []
    const execute = (extra) =>
      importStaged({
        ...config,
        proof,
        transaction: ctx.transaction,
        storage: {
          request(key, init) {
            operations.push(init.method)
            return storage.request(key, init)
          },
        },
        log: {},
        ...extra,
      })
    const write = { verifyOnly: false }
    await expect(execute()).rejects.toThrow("Missing mapping")
    await expect(execute({ ...write, bucket: "other" })).rejects.toThrow("independent")
    const changed = JSON.parse(JSON.stringify(proof))
    changed.verified[1].owner = rows[0].owner
    await expect(execute({ ...write, proof: changed })).rejects.toThrow("manifest changed")
    const [key, bytes] = objects.entries().next().value
    objects.delete(key)
    await expect(execute(write)).rejects.toThrow("Missing staged object")
    objects.set(key, Buffer.alloc(bytes.length))
    await expect(execute(write)).rejects.toThrow("Destination mismatch")
    objects.set(key, bytes)
    expect(await ctx.query("select * from files")).toHaveLength(0)
    await execute(write)
    await execute(write)
    const log = {}
    await execute({ log })
    expect(log.complete).toBe(true)
    expect(log.verified).toEqual(proof.verified)
    expect(new Set(operations)).toEqual(new Set(["GET"]))
    expect(await ctx.query("select * from files")).toHaveLength(2)
    await expect(ctx.query("update files set filename='wrong'")).rejects.toMatchObject({ code: "42501" })
    await expect(ctx.query("delete from files")).rejects.toMatchObject({ code: "42501" })
    await ctx.query("update files set r2_state='stale'")
    await expect(execute(write)).rejects.toThrow("Retired recording")
  } finally {
    await archive?.close()
    await ctx.db.close()
    await cleanup()
  }
}, 30000)
