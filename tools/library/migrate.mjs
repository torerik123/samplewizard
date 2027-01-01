import { downloadSource } from "./source.mjs"
import { connect, report, snapshot } from "./inventory.mjs"
import { copy } from "./copy.mjs"
import { bucket } from "../../supabase/functions/library/r2.mjs"
import { readFile } from "node:fs/promises"
import { cleanup } from "./cleanup.mjs"

const env = process.env
const [file, mode = "dry-run", environment, expectedBucket] = process.argv.slice(2)
if (!["dry-run", "copy", "verify", "frozen-final", "sweep", "sweep-preview"].includes(mode))
  throw Error("Unknown mode")
if (!file?.endsWith(".private.json")) throw Error("Pass an unused .private.json report path")
if (
  mode !== "dry-run" &&
  (!["test", "production"].includes(environment) ||
    env.LIBRARY_ENV !== environment ||
    !expectedBucket ||
    expectedBucket !== env.R2_BUCKET ||
    (environment === "test" && !/^samplewizard-test(?:-[a-z0-9]+)*$/.test(expectedBucket)))
)
  throw Error("Check target environment and bucket")
if (mode === "sweep" && (env.LIBRARY_APPROVED_SWEEP !== expectedBucket ||
    !env.LIBRARY_SWEEP_MANIFEST?.endsWith(".private.json")))
  throw Error("Set LIBRARY_SWEEP_MANIFEST to the reviewed preview and explicitly approve the bucket")
if (environment === "production" && ["copy", "verify", "frozen-final"].includes(mode) &&
    !env.LIBRARY_RETAIN_MANIFEST)
  throw Error("Set LIBRARY_RETAIN_MANIFEST to the reviewed production selection before copying")
const sql = connect()
const bind =
  (tx) =>
  (q, args = []) =>
    tx.unsafe(q, args)
const transaction = (fn) => sql.begin((tx) => fn(bind(tx)))
const log = { mode, environment, expectedBucket, verified: [], stale: [], complete: false }

try {
  if (mode === "dry-run") {
    const data = await snapshot(sql)
    await report(file, data)
    if (data.problems.length) process.exitCode = 2
  } else {
    const storage = bucket(env)
    try {
      if (mode.startsWith("sweep")) {
        const review = mode === "sweep"
          ? JSON.parse(await readFile(env.LIBRARY_SWEEP_MANIFEST, "utf8"))
          : undefined
        await cleanup({query: bind(sql), storage}, {environment, expectedBucket}, review, log)
      } else {
        await copy({
          snapshot: () => snapshot(sql),
          storage,
          download: row => downloadSource(row, env),
          transaction,
          bucket: expectedBucket,
          final: mode === "frozen-final",
          verifyOnly: mode === "verify",
          log,
        })
      }
    } finally {
      await report(file, log)
    }
  }
} finally {
  await sql.end()
}
