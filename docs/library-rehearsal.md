# Library rehearsal and release decision

Supabase Storage remains the default. Verify store delivery, separate devices and rollout adoption before considering a switch. Keep all account details, checksums and reports private.

## Repeat the rehearsal

Start with the [local checks](library-migration.md#local-checks). Use local Docker through a Unix socket, Chromium from Playwright, Node 20+, zip and unzip. Run each command from the repo root. These tests use generated audio, disposable accounts and temporary storage. They require no hosted credentials.

```sh
node tools/library/rehearse.mjs --postgres --idle
node tools/library/rehearsal/drill.mjs --report
node tools/library/rehearsal/upgrade.mjs --report
```

The first command exercises the packaged popup with PostgreSQL, PostgREST and simulated object storage. The next two start private, loopback-only PostgreSQL 15, Supabase Storage API and RustFS containers. RustFS implements the S3 operations locally. The separate hosted rehearsal used two synthetic accounts and a small set of audio files. The local rehearsal tests file counts and behavior, without measuring multi-gigabyte transfer time or production load. Use `--quick` on the drill for eight items. Running without `--report` skips the private evidence files and ZIP.

Check the exit status and `complete` in both fresh reports. The upgrade report includes the SHA-256 of the candidate. Reports and the ZIP are ignored by Git. Never submit `release-candidate.local/samplewizard-2.2.0-rc.1-test.zip` to the store. It points to `fixture.test` and relies on an intercepted test session.

## Build and test record

The clean install and default build succeeded. Vite warned about a JavaScript chunk over 500 kB. All 58 Vitest tests and four Deno tests passed, along with the Deno type check. One earlier Vitest worker timed out after its assertions passed. Earlier Chromium runs also hit timing failures. The final upgrade check waits for the server's save response and verifies the saved bytes. Both the fixture build and the release build passed, including the fresh profile.

### Verify the release ZIP

Use the same public `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` as the candidate. The rehearsal derives the Library endpoint from that project and rejects a conflicting `VITE_LIBRARY_URL`. Run after `npm ci` with the local Docker engine running.

```sh
node tools/library/rehearsal/upgrade.mjs --release release-candidate.local/samplewizard-2.2.0-rc.2-legacy.zip --report
```

This mode checks the ZIP against a fresh build before running the upgrade with synthetic accounts and isolated services. It does not rebuild the ZIP or contact the live project. Check `complete` and compare `release.sha256` with both private account test receipts before using the package. A different hash requires review and a repeat of the affected checks.

All 18 packaged files matched the clean build. The local Library function files matched the deployed inputs. A separate live mode check returned `legacy` for the store origin with caching disabled. The private recovery directory holds the verified candidate and backend source archives with checksums. The backend archive excludes configuration and secrets.

## Controlled account on the live Supabase path

A controlled upgrade from the unpacked 2.1.2 store package to the 2.2.0 candidate passed in a disposable Chromium profile. The test driver supplied the paid flag. Store delivery and independent subscription verification remain separate checks.

- Preserve the extension ID, session, settings, unsaved audio and original Library entries across the upgrade.
- Wait longer than a signed link's lifetime before playing or downloading. Check that listing fetches no audio, playback and pause work, and exports preserve filenames and bytes.
- With separate approval, save a synthetic WAV and check it in a fresh profile. Compare the download with the original by SHA-256. Only remove the specific approved test file after verifying its identity. Check both profiles again.
- Compare the manifest with the previous release. The candidate kept required permissions, host access and match patterns unchanged.

## Controlled reads from production R2

An isolated popup passed a read-only check with a controlled account. The test used local Library handlers, a supplied session and a temporary database with verified mappings. The deployed function stayed in legacy mode.

Check the store origin, CORS response, WAV type, playback and pause. Verify filenames, byte counts and SHA-256 for each export in memory. Verify the deployed function with a live user session during the separately approved switch.

## Evidence from synthetic data

- The drill restored all 513 generated WAVs, users and settings from an independent in-memory archive into a separate database and bucket. A damaged archive failed verification. The 256-byte unmatched fixture remained outside the transfer.
- The file-only rehearsal restored 512 WAVs for 64 owners from disk and checked the mappings in an offline database. Smaller cases covered interrupted writes, changed source bytes, a corrupt backup and a changed owner. A separate read-only rehearsal compared the two surviving hosted test WAVs with restored fixtures.
- The interrupted copy resumed and verified SHA-256, content type, count and bytes for 512 recordings across 64 owners. A same-name replacement, a deletion and a late upload during a pass invalidated the reviewed selection even with an unchanged file count. After review, the final pass retained two obsolete copies as hidden rows.
- A bad destination checksum prevented the switch. Reopening the old path restored writes. After a successful switch a new WebM and the deletion of an import survived another backup and restore. Replaying the old selection failed. The source remained intact.
- Supabase Storage rejected direct uploads and overwrites from both client roles under the freeze. A denied delete returned HTTP 200 with an empty array. Pre-issued read and upload URLs still worked under the new policies until expiry. The local five-second lifetime is only a fixture setting.
- The archived 2.1.2 popup hid a recording after that denied delete even though the server still held it. It displayed an upload error for a blocked save. The 2.2.0 candidate kept the failed deletion visible, allowed a retry and blocked a stale popup from deleting across providers. Local downloads still worked during the freeze.
- The upgrade retained the session, extension ID and unsaved recording in the same Chromium profile. The candidate recovered from a simulated outage, saved on the legacy path, exported the imported WAV byte for byte after switching, and stored the original WebM. A fresh profile played the new recording and saw the deletion. A separate popup test covered two owners, free WebM download, WAV passthrough, 51-item paging, seek, expiry, failed saves and quota limits.

## Hosted rehearsal

The isolated run used a private Supabase test project and the existing private R2 test bucket. Two synthetic Supabase Auth sessions supplied the identities. The popup received the paid state from the test driver. This does not verify the existing email issuer, subscription status or an upgrade delivered through the store. Every file was generated for the test.

1. **Prepare** — Verify project identity, empty source, original mode and two test users before changing anything. Check owner isolation and the configured size limit. Create a private test source and allow each synthetic owner only their own prefix. Grant the importer short-lived database access, with no access to delete source data. Put the test function in legacy mode.
2. **Back up and verify** — Create two distinct WAVs using the same display name under different accounts. Check each profile can play and export the right bytes. Export owner mappings, settings, file records and the original objects into a separate in-memory archive. Restore into a fresh local database and compare bytes and metadata. No real recording, user data or production backup is required here.
3. **Copy twice and add a late file** — Run the [CLI commands](library-migration.md#copy-and-verification) with the isolated credentials and unique report paths. Two copy runs and a verification run matched the original two WAVs. A third WAV added after the initial pass was included by the frozen reconciliation.
4. **Fail safely** — Freeze the test Library, apply the write restrictions and check direct uploads, overwrites and new upload links fail. In the verification client, change a byte in one downloaded response in memory. The mismatch stopped the switch. Reopen the old path and verify all three files. Freeze again, confirm local WebM and WAV downloads and deny legacy access. Test previously warmed URLs separately as described below.
5. **Switch the isolated test only** — Repeat the final pass and verify independently. The fresh sessions could no longer read the source. An older owner session retained cached access. Continue the synthetic R2 checks in isolation while keeping production blocked. The test function initially signed links with a previous key and received HTTP 403. Setting the current test credentials restored playback. Verify a real download with the deployed signer before any production decision.
6. **Recover** — Check both profiles, save a generated WebM, compare its compressed bytes, play and export WAV, and restore the hosted data into a separate local database. With specific owner approval, remove the R2 copy of the late synthetic WAV only. Verify the old link fails, signing fails, the object is missing and the database keeps a deletion record. Restore again and restart the R2 path through frozen mode. Use new profiles to check both accounts. No code downgrade was performed.
7. **Reconcile** — The source kept three WAVs, the destination kept two WAVs and one WebM. The R2 object list and database agreed on 55,568 bytes with zero missing or extra objects. With saves paused the existing WebM remained available. Restoring saves re-enabled the configured file limit. The importer login was disabled. Keep the remaining synthetic data and deletion records until separate cleanup approval.

The test project remains in R2 mode with legacy access restricted. Before repeating, verify the test keys are still valid, review any existing fixtures and use new names. Never empty a bucket as a setup step.

## Hosted read checks

The hosted test found that the original account could still fetch its own previously cached WAV after the restrictive SELECT policy took effect. New sessions, the other owner, listing and signing failed to retrieve it. Test the exact previously warmed path and credential as well as a fresh request. Record only status and cache disposition. Keep all URLs and authorization headers out of logs.

All three warmed requests continued to work on the last check before the test tokens expired. At the follow-up 30 seconds after the last token expired, each returned HTTP 400 without a cache hit. This confirms the end of access for those three test requests. Repeat the check with the live issuer before retiring access.

A production switch requires evidence that the paths due for retirement have stopped serving data. [Supabase documents separate lifetimes for signed links, authenticated requests and caches](https://supabase.com/docs/guides/storage/cdn/smart-cdn). Check the actual token and cache lifetimes. The current email-based issuer does not set an expiration claim, so a one-minute wait is insufficient evidence. Check for outstanding direct reads separately. Review [per-object cache invalidation](https://supabase.com/docs/guides/storage/cdn/purge-cdn-cache) with the owner if necessary. Never delete a source object just to invalidate a cached read.

## Release review

The test package uses [Chrome manifest version](https://developer.chrome.com/docs/extensions/reference/manifest/version) `2.2.0`. The automated comparison with archived 2.1.2 found unchanged required and optional permissions, host access, commands, content script matches and web-accessible resource matches. The previous source manifest was 2.1.3. The [public listing](https://chromewebstore.google.com/detail/samplewizard/keipgjjippmankncmhaenioaacgfdpfp?hl=en) showed 2.1.2 at review. The archived directory matched the repository ZIP except for whitespace in the offscreen script. Exercise the upgrade on a store-installed copy before publishing. Retain the tested, R2-capable backend and package for recovery.

Follow the [release checklist](library-release.md) before submitting the package. Confirm the approved limits, public disclosures and rollout timing. Session verification remains a separate follow-up in [#16](https://github.com/torerik123/samplewizard/issues/16).

## Operator checklist

The project owner authorizes each live stage and names a rollback operator. The operator keeps the exact target, timestamps, approvals, versions, report paths, access list and recovery points private. The following thresholds are proposed for owner review. Stop on any unexplained mismatch, ownership leak, false success or loss of a supported download.

1. **Before production copy (#11)** — Resolve open rehearsal checks. Confirm the actual store upgrade, test two devices, validate a controlled session and exercise usage limits, alerts and recovery. Recheck the reviewed inventory, all budget assumptions and operator access. Obtain production approval before provisioning, deploying, backing up or copying. Use a separate private R2 Standard bucket with restricted credentials and the verified store origin. Keep the function in `legacy` mode. Store an access-controlled backup of audio, ownership, metadata and settings separately, record expiry and test a sample restore.
2. **Initial copy (#11)** — Review the [dry run and target](library-migration.md#copy-and-verification). Copy and independently verify the selection. Require complete reports, matching per-owner totals, zero unresolved entries and working downloads from a controlled test account. Investigate any changes. Leave the live client on Supabase.
3. **Publish and observe (#12)** — Rebuild using the approved project URL, public key and Library function URL. Inspect the package and compare permissions, build inputs and versions. Verify the actual upgrade and a clean install on the legacy path. Obtain separate publishing approval. Record when the version becomes available. Require seven consecutive days with at least 99% adoption among active installs, fewer than 1% unexpected operation failures and zero unresolved data or access incidents. Review every failure in a small cohort. If adoption or failure data is missing, hold the switch.
4. **Resolve old clients (#13)** — Account for every remaining active old client before freezing. Require upgrades and closure of old popups where the rejected-delete behavior is possible. The adoption threshold alone cannot establish this. Check access from a client that calls Storage directly. Identify every writer, privileged service, scheduled job and alternate session route. Verify the actual role grants and [Storage policies](https://supabase.com/docs/guides/storage/security/access-control) first. The policy scripts are manual templates tested on the fixture. They only target `anon` and `authenticated` on `uploaded_files`. Privileged writers need separate controls.
5. **Freeze and drain (#13)** — With cutover approval, record the recovery point and current policies. Set `LIBRARY_MODE=frozen`, refresh the function and verify the mode. Apply the reviewed [write restrictions](../tools/library/policies/freeze.sql). Confirm denial of creates, overwrites, new upload links and deletes by checking stored bytes and affected rows. Block further legacy access with the reviewed [read restriction](../tools/library/policies/retire.sql) after old clients have drained. Stop any other issuers. Wait for in-flight requests and the longest outstanding upload and read link lifetime including clock skew. Verify old links fail. If a lifetime cannot be established, hold the switch. Confirm local downloads throughout.
6. **Reconcile and switch (#13)** — Compare two independent inventories after the drain. Require stable object versions, ownership and byte totals. If the reviewed selection changed, obtain a new review before continuing. Preserve the exact unmatched file. Run frozen final reconciliation and independent verification. Require matching checksums, correct hidden rows, zero unresolved differences and an unchanged source. Switch to `r2` only after those checks. Verify the provider and approved save limits. Keep legacy access denied. Repeat paid and free smoke tests on two devices, covering settings, old and new audio, trim, export, isolation and approved synthetic deletions.
7. **Observe and recover (#13)** — Monitor source changes, errors, object usage and operation counts. Require seven clean days, zero unexplained source writes or integrity incidents and fewer than 1% unexpected failures before considering cleanup. Any integrity incident stops rollout immediately. At 70% of an allowance investigate trends. At 80% pause new saves if needed and reconcile actual usage. The saves switch alone still allows previously reserved uploads to finish.
8. **Clean up and review billing (#14–15)** — Verify a fresh independent restore including new recordings and deletion records. Obtain separate approval for the exact deletion manifest. Keep the unmatched object and every unrelated file. Follow the [retirement and billing steps](library-migration.md#operator-sequence-and-recovery) only after the observation window and a separate billing decision.

### If verification or rollout fails

- **Before any R2 user mutation**, stay frozen while investigating. Verify that no R2 reservation, pending upload, save or delete occurred, check source integrity, restore only the reviewed [prior access](../tools/library/policies/reopen.sql), then return the function to `legacy`. Confirm the previous path with a controlled account.
- **After a mutation or if uncertain**, freeze both paths, drain outstanding links and capture the latest metadata and R2 objects including pending operations, hidden rows and deletion records. Keep R2 authoritative. Recover using a tested R2-aware version and verify all changes before reopening R2. If no compatible version is available, remain frozen. Never reopen legacy writes or replay a source manifest. The local drill recovered data and restarted the R2 path. A production fallback deployment still needs verification.
