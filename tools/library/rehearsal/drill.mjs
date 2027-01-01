// Local synthetic migration, including a complete restore to a separate DB and object store.
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { randomUUID } from "node:crypto"
import { setTimeout as wait } from "node:timers/promises"
import { services } from "./services.mjs"
import { backup, restore, verifyRecovery, sha } from "./backup.mjs"
import { copy } from "../copy.mjs"
import { checkSelection, retainedVersion, selectionVersion, report } from "../inventory.mjs"
import { testTone } from "../hosted.mjs"
import { run } from "../../../supabase/functions/library/actions.mjs"
import { webmSrc } from "../../../src/tests/fixtures/webmSrc.js"

const lab = await services()
const evidence = { started: new Date(), synthetic: true, events: [], complete: false }
function passed(step, details = {}) {
  evidence.events.push({ step, ...details })
  console.log(step, JSON.stringify(details))
}
try {
  const { db, storage, legacy, bucket, admin, context, scan, download } = lab
  const quick = process.argv.includes("--quick")
  const count = quick ? 8 : 512
  const accounts = quick ? 2 : 64
  const users = await db`insert into emails(user_email,settings)
    select 'synthetic-'||i||'@example.test', jsonb_build_object('trimSilence',i%2=0)
    from generate_series(1,${accounts}::int) i returning user_id,user_email`
  const [first, second] = users.map((row) => row.user_id)
  const token = await lab.sign({ email: users[0].user_email })
  const other = await lab.sign({ role: "authenticated", email: users[1].user_email })
  const key = (id, n) => id + "/take-" + n + ".wav"
  const tone = (i) => {
    const bytes = testTone()
    bytes.writeInt16LE(i, 44)
    return bytes
  }
  const write = (who, path, data, method = "POST") =>
    legacy(who, "/object/uploaded_files/" + path, {
      method,
      headers: { "Content-Type": "audio/wav" },
      body: data,
    })
  const erase = (who, path) =>
    legacy(who, "/object/uploaded_files", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prefixes: [path] }),
    })
  const policy = async (name) =>
    db.unsafe(await readFile("tools/library/policies/" + name + ".sql", "utf8"))
  // Exercise signed operations minted before the freeze. The local container uses a short TTL.
  const sign = (operation, path) =>
    legacy(token, "/object/" + operation + "/uploaded_files/" + path, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expiresIn: 5 }),
    })
  const beforeFreeze = key(first, 70000)
  const inFlight = key(first, 70001)
  const unused = key(first, 70002)
  assert.ok((await write(token, beforeFreeze, tone(77))).ok)
  const signedRead = (await (await sign("sign", beforeFreeze)).json()).signedURL
  const signedWrite = (await (await sign("upload/sign", inFlight)).json()).url
  const expires = (await (await sign("upload/sign", unused)).json()).url
  assert.ok([signedRead, signedWrite, expires].every((path) => path.startsWith("/object/")))
  const sendSigned = (path) =>
    legacy(token, path, { method: "PUT", headers: { "Content-Type": "audio/wav" }, body: tone(88) })
  await policy("freeze")
  await policy("retire")
  assert.equal((await sign("upload/sign", key(first, 70003))).ok, false)
  assert.equal((await sign("sign", beforeFreeze)).ok, false)
  const outstandingRead = await legacy(token, signedRead)
  const outstandingWrite = await sendSigned(signedWrite)
  const afterFreeze = await scan()
  assert.equal(afterFreeze.count, 1 + Number(outstandingWrite.ok))
  await wait(6500)
  const expiredRead = await legacy(token, signedRead)
  const expiredWrite = await sendSigned(expires)
  assert.ok(!expiredRead.ok && !expiredWrite.ok, "Outstanding links have not drained")
  assert.equal(selectionVersion((await scan()).items), selectionVersion(afterFreeze.items))
  await policy("reopen")
  for (const row of afterFreeze.items)
    assert.equal((await (await erase(token, row.name)).json()).length, 1)
  passed("Existing links drained before reconciliation", {
    signedRead: outstandingRead.status,
    signedWrite: outstandingWrite.status,
    expiredRead: expiredRead.status,
    expiredWrite: expiredWrite.status,
  })
  const names = Array.from({ length: count }, (_, i) => {
    if (i < 4) return key(first, i)
    if (i === 4) return key(second, 0)
    return key(users[i % accounts].user_id, i)
  })
  for (let n = 0; n < count; n += 6) {
    await Promise.all(
      names.slice(n, n + 6).map(async (path, i) => {
        const result = await write(admin, path, tone(n + i))
        assert.equal(result.status, 200, "Fixture upload failed at " + (n + i))
        await result.arrayBuffer()
      }),
    )
  }
  const heldPath = randomUUID() + "/unmapped.wav"
  const heldBytes = tone(991).subarray(0, 256)
  assert.equal((await write(admin, heldPath, heldBytes)).status, 200)
  const all = await scan()
  assert.deepEqual(all.problems, [heldPath])
  const hold = retainedVersion(all.items.find((row) => row.name === heldPath))
  const snapshot = () => scan(hold)
  const original = await snapshot()
  assert.equal(original.count, count)
  assert.equal(original.retained.bytes, heldBytes.length)
  assert.equal(Object.keys(original.owners).length, accounts)
  passed("Inventory and retained exception", { count, accounts, retained: original.retained.bytes })
  const initialBackup = await backup(
    lab,
    all.items.map((row) => ({
      key: row.name,
      name: row.name,
      owner: row.name === heldPath ? null : row.owner,
      bytes: row.bytes,
    })),
    download,
  )
  const originalRecovery = await restore(lab, initialBackup, "restoresource")
  assert.equal(originalRecovery.audio.length, count + 1)
  await assert.rejects(
    restore(lab, { ...initialBackup, archive: Buffer.from("corrupt") }, "restorebad"),
    /checksum/,
  )
  passed("Independent audio and account backup restored, corrupt archive rejected", {
    files: count + 1,
  })

  let reviewed = selectionVersion(original.items)
  const job = {
    snapshot: async () => checkSelection(await snapshot(), reviewed),
    transaction: context.transaction,
    storage,
    download,
    bucket,
  }
  const pass = async (config) => {
    const log = {}
    await copy({ ...job, ...config, log })
    assert.ok(log.complete)
    assert.deepEqual(log.owners, log.destinationOwners)
    return log
  }
  let transferred = 0
  await assert.rejects(
    pass({
      download: (row) => {
        if (++transferred === 4) throw Error("Synthetic disconnect")
        return download(row)
      },
    }),
    /Synthetic disconnect/,
  )
  assert.equal((await db`select * from files`).length, 0)
  const firstPass = await pass()
  assert.equal(firstPass.verified.length, count)
  const verified = await pass({ verifyOnly: true })
  assert.deepEqual(firstPass.verified, verified.verified)
  passed("Resumed partial transfer and independently verified every imported object", {
    verified: count,
  })

  // Accept late writes only in legacy storage. Even an unchanged count can mask a different selection.
  const late = key(first, 9999)
  const removed = key(first, 1)
  const replaced = key(first, 2)
  const removeSource = async (name) => {
    const res = await erase(token, name)
    assert.equal(res.status, 200)
    assert.equal((await res.json()).length, 1)
  }
  // Race a real, already verified source object against the final snapshot in this pass.
  const interrupted = {}
  await assert.rejects(
    copy({
      ...job,
      log: interrupted,
      download: async (row) => {
        const bytes = await download(row)
        if (row.name === replaced) {
          await removeSource(removed)
          await removeSource(replaced)
          assert.equal((await write(token, replaced, tone(883))).status, 200)
          assert.equal((await write(token, late, tone(884))).status, 200)
        }
        return bytes
      },
    }),
    /reviewed selection/,
  )
  assert.equal(interrupted.phase, "recheck source")
  assert.equal(interrupted.complete, false)
  const changed = await snapshot()
  assert.notEqual(reviewed, selectionVersion(changed.items))
  assert.equal(changed.count, original.count)
  await assert.rejects(pass(), /reviewed selection/)
  // Only this synthetic run approves its simulated edits. Production requires a new owner review.
  reviewed = selectionVersion(changed.items)
  passed("A mid-copy replacement and equal-count changes invalidated the reviewed selection")
  await assert.rejects(pass(), /frozen/)
  const deny = async (who, id) => {
    const before = await snapshot()
    const create = await write(who, key(id, 77777), tone(93))
    const update = await write(who, key(id, 0), tone(94), "PUT")
    const remove = await erase(who, key(id, 0))
    assert.ok(!create.ok && create.status < 500, "Legacy upload was not safely rejected")
    assert.ok(!update.ok && update.status < 500, "Legacy update was not safely rejected")
    assert.ok(!remove.ok || (await remove.json()).length === 0, "Delete reported an affected row")
    assert.equal(selectionVersion((await snapshot()).items), selectionVersion(before.items))
    return { create: create.status, update: update.status, remove: remove.status }
  }
  await policy("freeze")
  passed("Server rejected stale client writes for two roles", {
    legacy: await deny(token, first),
    signedIn: await deny(other, second),
  })
  let provider = "frozen"
  const switchToDestination = async (options) => {
    assert.equal(provider, "frozen")
    await pass({ final: true })
    const result = await pass({ ...options, verifyOnly: true })
    assert.ok(result.complete)
    provider = "r2"
    return result
  }
  let interrupt = true
  await assert.rejects(
    switchToDestination({
      storage: {
        request: (path, init) => {
          if (interrupt) {
            interrupt = false
            return new Response(tone(990), { headers: { "Content-Type": "audio/wav" } })
          }
          return storage.request(path, init)
        },
      },
    }),
    /Destination mismatch/,
  )
  assert.equal(provider, "frozen")
  await policy("reopen")
  provider = "legacy"
  assert.equal((await write(token, key(first, 77777), tone(95))).status, 200)
  await removeSource(key(first, 77777))
  assert.equal(selectionVersion((await snapshot()).items), selectionVersion(changed.items))
  passed("Failed checksum stopped switch and rollback restored legacy writes")
  await policy("freeze")
  provider = "frozen"
  const ready = await switchToDestination()
  assert.equal(ready.verified.length, count)
  assert.equal((await db`select * from files where r2_state='stale'`).length, 2)
  assert.ok(!ready.verified.some((r) => r.filename === "take-1.wav"))
  assert.equal(ready.verified.find((r) => r.filename === "take-2.wav").checksum, sha(tone(883)))
  assert.equal(ready.verified.find((r) => r.filename === "take-9999.wav").checksum, sha(tone(884)))
  await policy("retire")
  const retired = await legacy(token, "/object/authenticated/uploaded_files/" + key(first, 0))
  assert.ok(!retired.ok && retired.status < 500)
  await deny(token, first)
  passed("Verified late upload, delete and replacement, switched and retired legacy access", {
    verified: count,
    stale: 2,
  })

  const action = (owner, input) => {
    assert.equal(provider, "r2")
    return run(context, owner, input)
  }
  const imported = (await action(first, { action: "list" })).items.find(
    (r) => r.name === "take-0.wav",
  )
  assert.ok(imported)
  await assert.rejects(action(second, { action: "read", id: imported.id }), { status: 404 })
  const webm = Buffer.from(webmSrc.split(",")[1], "base64")
  const target = await action(first, {
    action: "reserve",
    requestId: randomUUID(),
    name: "new",
    bytes: webm.length,
    format: "webm",
  })
  const uploaded = await fetch(target.url, {
    method: "PUT",
    body: webm,
    headers: { "Content-Type": "audio/webm", "If-None-Match": "*" },
  })
  assert.ok(uploaded.ok, "Fresh WebM save failed with " + uploaded.status)
  await action(first, { action: "finish", id: target.id })
  await action(first, { action: "delete", id: imported.id })
  provider = "frozen"
  // Stay on the R2-aware path. Replaying the source would undo the user's delete.
  await assert.rejects(pass({ final: true }), /Retired/)
  const total = await verifyRecovery(lab, context, [first, second])
  assert.equal(total, count)
  provider = "r2"
  await assert.rejects(action(first, { action: "read", id: imported.id }), { status: 404 })
  const restoredUrl = (await action(first, { action: "read", id: target.id })).url
  assert.ok(Buffer.from(await (await fetch(restoredUrl)).arrayBuffer()).equals(webm))
  assert.ok((await download({ name: heldPath })).equals(heldBytes))
  assert.equal(selectionVersion((await snapshot()).items), selectionVersion(changed.items))
  passed("Post-write recovery kept the new WebM, deletion and untouched source", {
    ready: total,
    deleted: 1,
  })
  evidence.complete = true
} finally {
  await lab.close()
  if (process.argv.includes("--report"))
    await report("cutover-" + Date.now() + ".private.json", evidence)
}
