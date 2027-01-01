import { keyFor, removeObject } from "../../supabase/functions/library/actions.mjs"

const eligible = `(
  (r2_state='deleting' and (r2_expires is null or r2_expires<now()))
  or (r2_state='pending' and r2_expires<now()-interval '1 hour')
)`

// A review authorizes specific immutable keys. Newly eligible rows wait for their own review.
export async function cleanup({ query, storage }, target, review, log = {}) {
  const { expectedBucket, environment } = target
  const preview = review === undefined
  Object.assign(log, target, {
    mode: preview ? "sweep-preview" : "sweep",
    complete: false,
    removed: [],
    skipped: [],
  })
  if (!preview && (
    review?.mode !== "sweep-preview" || review.complete !== true ||
    review.expectedBucket !== expectedBucket || review.environment !== environment ||
    !Array.isArray(review.candidates)
  )) throw Error("Expected a complete cleanup review for this environment and bucket")
  const rows = preview ? await query(
    `select file_id::text as id, uploaded_by::text as owner, file_url as uri,
       r2_bytes::text as bytes, r2_state as state
     from public.files where ${eligible} order by file_id`,
  ) : review.candidates
  const keys = rows.map(row => keyFor(row.uri, expectedBucket, row.owner))
  log.candidates = rows
  if (!preview) {
    for (const [i, row] of rows.entries()) {
      const claimed = await query(
        `update public.files set r2_state='deleting'
         where file_id=$1 and uploaded_by=$2 and file_url=$3 and r2_bytes=$4
         and r2_state=$5 and ${eligible} returning file_id`,
        [row.id, row.owner, row.uri, row.bytes, row.state],
      )
      if (!claimed.length) {
        log.skipped.push(row.id)
        continue
      }
      await removeObject(query, storage, keys[i], row.id, row.owner)
      log.removed.push(row.id)
    }
  }
  log.complete = true
  return log
}
