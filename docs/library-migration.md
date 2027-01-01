# Moving the SampleWizard Library to R2

The default build still uses Supabase Storage. No production command runs on install or build. This runbook covers [the migration](https://github.com/torerik123/samplewizard/issues/1). Keep production migration, publishing, data deletion and billing changes separate. Obtain the owner's approval for each.

See the [rehearsal results and release checklist](library-rehearsal.md) for the current hold decision, versioned test package, operator responsibilities, evidence and rollback conditions.

## Data and access

Supabase retains users and settings. Each recording keeps its existing owner in `public.files.uploaded_by`. The stable `file_url` is an internal `r2://bucket/owner/object` reference. The UI receives a file ID and an export name. The backend creates a 60-second URL for a specific operation on a single object. A URL can be reused until it expires. Do not log it. The audio moves directly between Chrome and R2.

The extension passes its existing Library token to the Edge Function. PostgREST validates the token and the backend maps the email claim to exactly one existing owner. This preserves the current trust model. Login, proof of email ownership and server-side subscription verification are outside the storage change. The premium UI remains in place. Follow [#16](https://github.com/torerik123/samplewizard/issues/16) and [#2](https://github.com/torerik123/samplewizard/issues/2) separately. Review this limitation before any live rollout.

Pending uploads reserve bytes and a name before a conditional PUT. Confirmation checks the size, MIME and audio header. WebM stays compressed until WAV export. Trimmed WAV and imported WAV stay unchanged. Deleted rows persist as tombstones. A recent upload may wait for its upload window to expire before physical cleanup. Active, pending, deleting and stale rows count against the byte budget.

## Local checks

Use Node 20+ and Deno 2. Run from the repo root.

```sh
npm ci
npm test -- --run
npm run build
npx deno check --config supabase/functions/library/deno.json supabase/functions/library/index.ts
npx deno test --config supabase/functions/library/deno.json tools/library/edge.deno.ts
npx playwright-core install chromium
node tools/library/rehearse.mjs
```

The rehearsal builds a disposable extension in `dist-ssr`, runs an isolated Chromium profile and intercepts network requests. It uses PostgreSQL via PGlite and simulated object storage. It exercises the real Vue popup, including retry after a lost response. Never publish that test build.

For an integration test with a local Docker engine, run `node tools/library/rehearse.mjs --postgres --idle`. This uses a temporary PostgreSQL 15 database in memory, PostgREST 12, the existing Library token format with a temporary signing key and two synthetic accounts. It checks the migration SQL, the private file policy, backend access under a restricted role and the popup after a 61-second idle period. Docker maps the test services only to loopback. The test stops its two containers on exit. Object storage and the hosted gateway are still simulated.

## Isolated live test

For the hosted pooler, set `LIBRARY_DATABASE_CA` to the PEM contents of the [Supabase server root certificate](https://supabase.com/docs/guides/database/connecting-to-postgres) from Database Settings. Supply it to the Library function and the operator tools. Literal newlines and escaped `\n` are accepted. Without a custom CA the driver uses the system trust store. Keep hostname and certificate verification enabled.

1. Use a separate Supabase project with synthetic users, compatible `emails` and `files` tables and an `uploaded_files` bucket. Inspect RLS and any pre-existing file rows, triggers and unique constraints. The SQL migration enables RLS on files and adds a restrictive policy for R2 rows. Confirm legacy behavior before using it. Apply the additive migration in the isolated project only.
2. Use a private R2 Standard bucket named `samplewizard-test` or `samplewizard-test-<suffix>` for the full migration rehearsal. Use lowercase alphanumeric suffixes with single hyphens between words. The standalone browser test also accepts an existing isolated bucket with a separate `test` segment in its name. Leave public access and custom domains off. Scope object read/write credentials to that bucket. Use separate credentials per environment and for copying. Rotate by replacing the backend secrets, checking access and revoking the old credentials after signed links expire.
3. In the operator shell set `R2_ACCOUNT_ID`, `R2_BUCKET`, `R2_ACCESS_KEY_ID` and `R2_SECRET_ACCESS_KEY`. Never set Vite-prefixed storage credentials. Run `node tools/library/smoke.mjs --origin`. Allow exactly that origin in [R2 CORS](https://developers.cloudflare.com/r2/buckets/cors/), methods GET, HEAD and PUT, headers Content-Type, If-None-Match and Range. Expose Content-Range and ETag. Use the separately verified store origin at release. No new extension permissions are requested.
4. Run `node tools/library/smoke.mjs`. Check original bytes, WAV decode, range reads, duplicate PUT rejection, unsigned access and expiry. Each run can leave one synthetic object, even when the browser cannot read the response. For approved cleanup, verify the exact logged key and test bytes first, then confirm a signed read returns `NoSuchKey`. Check that Public Development URL and custom domains are disabled separately.
5. Use dedicated secrets for the Edge Function. Set `LIBRARY_R2_ACCOUNT_ID`, `LIBRARY_R2_BUCKET`, `LIBRARY_R2_ACCESS_KEY_ID`, `LIBRARY_R2_SECRET_ACCESS_KEY`, `LIBRARY_ORIGIN` and a TLS-verified transaction pooler URL in `LIBRARY_DATABASE_URL`. Operator scripts still take the shorter `R2_*` names. The backend requires all four dedicated fields in R2 mode. Configure them before updating an older test deployment. Use a dedicated database role and keep credentials out of the browser. Keep Supabase gateway token verification enabled. Test the existing token against the target project.
6. Set `LIBRARY_MODE` to `legacy`, `frozen` or `r2` on the backend. Refresh the function deployment after changes. The client checks on popup load and again before saves and deletions. Set `LIBRARY_SAVES=on` and positive integers for `LIBRARY_FILE_BYTES`, `LIBRARY_USER_BYTES`, `LIBRARY_TOTAL_BYTES` only after reviewing the budget. Default saves are off. `LIBRARY_REQUESTS` defaults to 60 operations per owner per minute. Setting saves off stops new reservations while existing reservations can finish.
7. Build with `VITE_LIBRARY_URL` set to the project's library function URL and `VITE_SUPABASE_ANON_KEY` to the public project key. Set `VITE_SUPABASE_URL` to the same isolated project for Auth and settings. Do not mix projects. With no Library URL the build does not contact R2. Verify free and paid behavior, account switching, two devices, idle playback, settings, original WAV bytes, trimmed audio, 51+ recordings and unauthorized access against isolated resources. Confirm the built extension contains no privileged credentials.

The hosted Chromium fixture in `tools/library/hosted.mjs` expects an isolated project named `samplewizard-library-test`, two short-lived synthetic Supabase Auth sessions with `@example.test` addresses and an R2 test bucket. Call `hosted({project: {name, ref}, anon, sessions: [{email, token}, {email, token}], origin, bucket, name})` from a private operator process. Choose a unique `tone-` name with a lowercase alphanumeric suffix and reuse it on retries. The fixture builds into `dist` to preserve the allowed extension origin and restores the default build afterward. It retains the generated tone and checks the exported bytes in memory. This exercises the hosted session and storage paths independently of email-based token issuance.

For the multi-stage rehearsal use `syntheticWebM()` and `hostedPopup(target, { mode, user, files, webm, name, save })` in `tools/library/rehearsal/hosted-popup.mjs`. Supply the same test project, public key, extension origin, bucket and two test sessions as the hosted WAV fixture. Pass a zero-based account index, each expected file as `{ name, bytes }`, and a generated `drill-` name with twelve random lowercase hex characters. Keep the generated bytes in memory for the entire run. Only enable `save` on the R2 path. Use a separate Chromium profile on every call and keep the configured mode in sync with the hosted backend. Always test a cold reopen after changing providers. See the [hosted procedure](library-rehearsal.md#hosted-rehearsal) for the order of operations.

The isolated deployment used Supabase CLI 3.8.0. This version rejects the repository's older `inbucket` setting. In a separate working directory, copy only `supabase/functions/library` to the same relative path. Give the test workspace its own `supabase/config.toml` with the test project ID and `verify_jwt = true` under `[functions.library]`. Verify the Free organization and target ref, then deploy only `library` using the explicit test ref and `--use-api`. Check the function's reported JWT setting, allowed origin and mode before the first upload. Keep the existing token issuer out of this deployment.

## Read-only preflight

Use a private working directory for reports. Configure `LIBRARY_DATABASE_URL` with read access to storage metadata and the owner mapping. The inventory uses a consistent database snapshot with keyset pagination. It reads no audio. Exit 2 flags conflicts or insufficient margin.

### Retaining a reviewed file

For the current migration, set `LIBRARY_RETAIN_MANIFEST` to the absolute path of the private, Git-ignored `library-retain.private.json` on the operator machine. Use the same manifest for the inventory, initial copy, verification and final reconciliation. The manifest holds metadata fingerprints for one unmapped source object and the reviewed set of matched files. No credentials or names are required in it. The unmapped object stays in Supabase, outside the transfer and cleanup lists. Its bytes still count against Supabase storage.

The importer stops if the retained object changes, disappears, gains an owner, or the reviewed selection changes. In that case, run a separate read-only inventory without the manifest and review the differences before authorizing a revised selection. Without a manifest, all unmapped objects block copying. Never remove the whole source bucket while it contains a retained file.

```sh
node tools/library/inventory.mjs /private/path/source.private.json
node tools/library/budget.mjs /private/path/source.private.json /private/path/forecast.private.json /private/path/cost.private.json
```

Compare successive private snapshots by object ID, path, size and timestamps. Check added and removed IDs, changes to owner mapping, counts and bytes per owner and format, and all reported problems. Require a fresh review on any change. The two-row page fixture in `tools/library/inventory.test.mjs` returns four recordings across three pages. It skips a folder marker, accepts matching names under two different owners, flags a same-owner export collision and reports an unmatched owner.

Supply these nonnegative integers in the forecast, using actual organization-wide usage from a representative full cycle. The sample below is a template. Replace every estimate.

```json
{
  "otherDatabaseBytes": 0, "otherProjectStorageBytes": 0,
  "proOtherEgressBytes": 0,
  "egressBytes": 0, "cachedEgressBytes": 0, "functionInvocations": 0,
  "otherR2Bytes": 0, "growthAndStagingBytes": 0,
  "otherA": 0, "otherB": 0, "copyPasses": 6
}
```

Use `proOtherEgressBytes` for projected Pro traffic excluding reads of the source audio. Count every source read in `copyPasses`, including backup, copy, verification, frozen reconciliation, final verification and retries. The script checks this total against Pro before transfer. Use `egressBytes` for a normal month after the switch. Include the new function calls and metadata responses on top of historical usage.

Include retry traffic, old copies, other buckets, new writes, regular playback, repeat reads and usage of other projects. Compare actual database usage with the estimate of 2 KiB per metadata row. Check [Supabase limits](https://supabase.com/pricing) and [R2 Standard pricing](https://developers.cloudflare.com/r2/pricing/) before use. The script uses 20% headroom. It does not guarantee a zero invoice. Review [active project eligibility](https://supabase.com/docs/guides/platform/billing-on-supabase), add-ons and other organization limits manually. Name an operator for alerts and [pause recovery](https://supabase.com/docs/guides/platform/free-project-pausing). Record a private decision and thresholds. Alert at 70%, investigate at 80% and disable new saves as needed. Signed URL reuse and untracked objects can exceed estimates.

## File-only copy

Use [stage.mjs](../tools/library/stage.mjs) when the owner authorizes a private copy while the live database and client stay unchanged. The operator supplies a read-only inventory, the approved retention record, owner lookup, source downloader and bucket-scoped adapter. The [fixture](../tools/library/stage.test.mjs) demonstrates each call. Keep every report, key and backup out of the repository.

1. Recheck the exact reviewed versions, owners, excluded object, byte totals, budget and destination privacy. Confirm the bucket is empty on the first run. Stop on an unexpected object or a changed selection.
2. Call `archiveSource` in a new private directory on encrypted storage. It reads back each WAV and records its SHA-256 alongside owner mappings, settings and original metadata in a private manifest. Keep the returned manifest checksum separately. Record who can access the archive and when to review retention.
3. Call `openArchive` with the reviewed plan and checksum. This restores accounts and settings into an offline PostgreSQL database and checks every file. Leave the live schema and source data untouched.
4. Call `stageObjects` with `verifyOnly: false`. It works in batches of up to three, creates missing objects with `If-None-Match: *`, reads each back and records file references in the offline database. Save a private report even on failure. To resume, reopen the same archive and rerun this step after checking the inventory and any existing objects. A different digest or content type stops the pass.
5. Use the same open archive for a second call with `verifyOnly: true`, a fresh source download for each recording and read-only destination access. Compare both reports and the complete bucket listing. Require matching keys, digests, sizes, per-owner totals and zero unresolved files. Close the archive. File references remain private until the separately approved database import.

Before importing metadata, review any intervening uploads, changes and deletions. Never expose the contents of a stale backup as a live Library.

## Importing a verified copy

1. Confirm approval and refresh the private inventory, ownership map, bucket listing, usage estimates and recovery checksum. Review all existing functions that can sign links, including those outside this checkout. Check their target, access policy and credentials. A private bucket can still be reached through a signer. Resolve competing access before enabling the new Library. Allow for the lifetime of any links already issued.
2. Inspect the target schema, policies, publications, indexes, existing rows, triggers and dependencies. Apply the [migration](../supabase/migrations/202612310001_library.sql) and the [backend](../tools/library/policies/backend.sql) and [import](../tools/library/policies/import.sql) role definitions in one reviewed transaction. All three scripts are one-time changes. The migration supplies the outer transaction. Insert the role definitions before its commit. Verify the role grants and isolation. Both roles start with login disabled.
3. Configure the backend role with a generated password over a verified connection. Keep credentials in the project secret store. Deploy only `library` with JWT verification, `LIBRARY_MODE=legacy`, and `LIBRARY_SAVES=off`. Test the actual store origin, no bearer, an invalid origin and every R2 operation. Only the mode request should succeed. Check R2 preflight for GET, HEAD and PUT. The test origin may differ from the store origin.
4. Enable the import role for a limited interval. Supply the source inventory through a separate read-only connection. Use `openArchive` with the original checksum. Pass the independently verified receipt as `proof` to `importStaged` with a read-only object adapter, fresh snapshot callback and import transaction. Confirm both report digests before using them. The default is verification. Set `verifyOnly: false` for the approved insert. Every staged object is read back before inserting. Any missing or different object, changed selection or mismatched manifest stops the import. Never use a backup to replace a missing live object automatically.
5. Close the import connection, disable that login and invalidate its temporary password, including on failure. Inspect the live rows against the verified manifest, including creation times, filenames, R2 paths and owner totals. Compare timestamps inside PostgreSQL. A JavaScript Date loses sub-millisecond precision. Verify that regular clients cannot read the rows. Check every page through the dedicated backend role. Keep the extension on Supabase until the separate release, final reconciliation and cutover.

### Usage checks

When saves are enabled, a new reservation crossing 70% or 80% of the configured total emits a warning or action message in the function logs. These messages omit identities, object names and links. Run the budget check with a fresh usage forecast to print warnings at 70% and exit with status 2 at 80%. For a direct reconciliation, pass the catalog rows, complete bucket listing as `{ key, size }` records, bucket name and configured byte limit to [reconcileUsage](../tools/library/usage.mjs). It includes outstanding reservations, excess bytes and orphaned objects. An unexpected object, missing ready file or size mismatch requires investigation. No cleanup runs as part of this check.

Collect actual operation counts from the providers, including retries and repeated signed reads. Check both dashboards for account-wide totals before switching, during observation and before billing review. Check existing provider alert settings and recipients separately. This project installs no additional monitoring. [Cloudflare's default alert for eligible accounts](https://developers.cloudflare.com/changelog/post/2026-06-15-budget-alerts-default-on/) uses a $10 threshold with daily processing. [Budget alerts](https://developers.cloudflare.com/billing/manage/budget-alerts/) do not cap spending. The staged limits and backend logs remain in place.

## Copy and verification

Set `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, the database URL for the same project, matching R2 secrets and `LIBRARY_ENV=test`. Review the environment and report destination before running. All reports are private and require fresh filenames. Commands below are for synthetic data.

```sh
node tools/library/migrate.mjs /private/path/plan.private.json
node tools/library/migrate.mjs /private/path/pass1.private.json copy test "$R2_BUCKET"
node tools/library/migrate.mjs /private/path/check.private.json verify test "$R2_BUCKET"
node tools/library/migrate.mjs /private/path/final.private.json frozen-final test "$R2_BUCKET"
node tools/library/migrate.mjs /private/path/check2.private.json verify test "$R2_BUCKET"
node tools/library/migrate.mjs /private/path/cleanup.private.json sweep-preview test "$R2_BUCKET"
```

The database importer runs serially. The operator requests a new download name on every source read to avoid reusing a cached response. This query parameter only changes the suggested HTTP filename. The original name, catalog, object and audio remain unchanged. The hosted test returned cache hits with a new `cacheNonce` alone. The importer now sets both parameters and rejects responses marked `HIT`, `STALE` or `UPDATING`. Count full source egress on every pass and retry.

Rerun with a fresh report to resume after interruption. Existing object versions are verified by SHA-256 before metadata is committed. The importer compares per-owner counts and bytes against the imported rows in the transaction and rolls back metadata on any discrepancy. Check `complete`, `phase`, `problems`, `unresolved` and any `currentMapping` in the private report. A successful object transfer can still leave an unresolved metadata transaction. Prefer new snapshots after any change. Final mode requires an externally enforced write freeze. It marks vanished imports stale and keeps the objects. Never replay a source snapshot after R2 accepts writes. Resolve stale objects or orphaned copies privately after reviewing the manifests. No source deletion is implemented.

For abandoned reservations or pending deletes, review `sweep-preview` and obtain deletion approval for the exact candidate list. Set `LIBRARY_SWEEP_MANIFEST` to that private preview and `LIBRARY_APPROVED_SWEEP` to the exact bucket. The `sweep` mode rechecks the reviewed IDs, owners, object keys, sizes, states and expiry. It skips changed rows and ignores newly eligible objects. Repeat the preview afterward and investigate any skipped rows. Compare bucket usage with the database and the private manifests. Account for orphaned objects from interrupted imports separately.

## Operator sequence and recovery

Follow the [operator checklist](library-rehearsal.md#operator-checklist) for the initial copy, release, freeze, verification and recovery. The old client can hide a rejected delete. Resolve old installs and drain outstanding signed links before switching. The manual policy scripts were exercised in disposable local storage and the isolated hosted project. Verify the actual deployment roles before use.

- **Retire** — After a clean observation window, verify backups including post-cutover changes. Confirm legacy reads and writes are still disabled and test again. Obtain explicit approval for a version-specific source manifest. Remove only verified superseded objects with the Storage API. Never directly delete storage metadata in SQL. Recheck current usage, retire obsolete credentials and retain backups under an agreed retention schedule.
- **Billing** — Confirm organization limits, project count, pause recovery and backup arrangements. Obtain billing approval, change the organization plan, repeat smoke tests and verify the next complete billing period for both providers. Keep tickets open until evidence is available.


## Verification record for the handoff

Rehearsal checks use synthetic audio, including a direct Chromium test against a private R2 test bucket. Live users continue to access Supabase Storage during the metadata import. Keep production counts, object names, backup locations, credentials and reports private.

| Issue | Evidence | Still open |
| --- | --- | --- |
| #2 and #16 | Existing session passed through, invalid responses rejected and local owner isolation tested | Account ownership and server-side subscription checks deferred |
| #3 | Chromium upload to R2, CORS, conditional PUT, byte comparison, WAV decoding, range verification, unsigned and expired read denial, approved test cleanup and verified removal. Owner confirmed public development access disabled and no active custom domains. | Complete for the isolated test bucket. Use the store origin and production-only credentials at rollout. |
| #4 | Read-only inventory, reviewed selection, retention, multi-page fixtures, full-cycle organization usage, project eligibility, recovery owner and private capacity check including retries and growth | Passed for rehearsal. Recheck usage and the reviewed file set before production. |
| #5 | Packaged Chromium, two hosted test sessions through the Supabase gateway and R2, private file policy, 51-item paging and refresh, no eager audio reads, idle playback, expired-link retry, interrupted fetch, seeking, account switch, audio cleanup and legacy mode | Hosted sessions used Supabase Auth. Current production token issuance remains a separate trust limitation. |
| #6 | Hosted WAV save, playback and byte-exact export in two independent Chromium profiles. Local tests cover original WebM, free download, WAV duration and channels, conditional upload retries, restart before confirmation, duplicate names and lost responses. | A generated WebM also passed hosted save, playback, exact source comparison and WAV export. A separate physical device is still open. |
| #7 | Failed delete retry, tombstones, owner isolation and same-name replacement. With approval, the hosted test hid the generated WAV, refused new links, rejected the expired link, removed only that object after the upload window, returned NoSuchKey and accepted a repeated delete. | An approved imported test WAV also stayed hidden across recovery in independent profiles. Confirm on separate devices and review the session limitation. |
| #8 | Byte limits including imports and abandoned reservations, request limits, disabled saves, error handling and cleanup limited to reviewed, still-eligible keys. Hosted test totals matched metadata after recovery. Test save suspension and re-enablement passed. | Limits staged with production R2 saves off. Review actual usage and the cleanup schedule. |
| #9 | Interrupted copy, digest mismatch, per-owner totals and rollback on mismatch, final reconciliation, replacement, deletion replay and separate downloads of identically named imports in two accounts | The hosted CLI dry run, repeated copy, late save, final reconciliation and independent verification also passed. Pending dependencies and production checks remain separate. |
| #10 | Archived 2.1.2 upgrade to 2.2.0, server freeze and link expiry, blocked switch, independent restore, recovery after new writes, second profile, test package and permissions review. The hosted test stopped serving the three warmed requests after test token expiry. | Verify how cached reads expire for the live issuer, address outdated builds, verify a store-installed upgrade and separate devices, review disclosures and approve thresholds |
| #11 | Restored the independent backup and verified the private R2 copy. The imported references matched the manifest, source timestamps and owner totals. The restricted backend account verified pagination, signed downloads, seeking and expiry. The [isolated popup](library-rehearsal.md#controlled-reads-from-production-r2) played and exported the controlled account's live R2 copies using local handlers. The production function remains in legacy mode with R2 saves off. | Verify provider alert delivery separately. Reconcile later source changes before switching. Test a live session through the deployed function during the approved switch. |
| #12 | [Controlled upgrade and fresh install](library-rehearsal.md#controlled-account-on-the-live-supabase-path) passed in isolated Chromium. The driver supplied the paid flag. Verified session continuity, original WAVs, settings, playback after idle, save, download and removal of only the approved synthetic tone. [Verified the release ZIP](library-rehearsal.md#verify-the-release-zip) and retained recovery copies. | Review [the release checklist](library-release.md), store delivery, separate devices and rollout readiness. Publishing requires separate approval. |
| #13–#15 | No provider switch, source cleanup or billing change | Separate approvals, production work and subsequent billing verification |
