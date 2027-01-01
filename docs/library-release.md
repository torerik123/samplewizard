# SampleWizard 2.2.0 release checklist

Keep Supabase Storage active through the extension rollout. Publishing the extension, switching storage, removing source files and changing billing each require separate approval. Keep proposed public copy, reports and deployment details outside the repository.

## Checks before publishing

- Review the [current listing](https://chromewebstore.google.com/detail/samplewizard/keipgjjippmankncmhaenioaacgfdpfp?hl=en) and replace any unlimited storage claim with the approved file, account and shared limits. Confirm the values against the backend. Limits apply to stored bytes. A WAV exported from WebM can be larger.
- Review the [privacy policy](https://www.freeprivacypolicy.com/live/98d95597-cb85-497f-ba37-3325abcda428), including existing commitments on advance notice. Check how it describes captured audio, tab titles, local storage, cloud transfers, providers, deletion and retention. Verify the support address and effective date.
- Check the [Chrome Web Store privacy disclosures](https://developer.chrome.com/docs/webstore/cws-dashboard-privacy) and [user data FAQ](https://developer.chrome.com/docs/webstore/program-policies/user-data-faq) before any submission.
- Review the existing session limitations tracked in [#16](https://github.com/torerik123/samplewizard/issues/16). The storage change preserves the existing sign-in flow.
- Compare the package with the [tested release ZIP](library-rehearsal.md#verify-the-release-zip). Repeat verification if it changes. Obtain approval for the exact package and public wording before uploading or submitting anything.

## Proposed timing

The release and the storage switch are separate events. Choose the maintenance date after review and adoption. No date is booked.

| When | Operator action | Reason to wait |
| --- | --- | --- |
| Before store review | Review the public disclosures, retention and support route. Check the package hash against the private test report. Obtain approval for the exact submission. | The existing policy commitment needs review before policy changes take effect. |
| At approved submission | Use [deferred publishing](https://developer.chrome.com/docs/webstore/publish). Keep the current Library active. Record the review outcome and the deadline shown in the dashboard. | [Chrome review times](https://developer.chrome.com/docs/webstore/review-process) vary. A deferred approval has a limited publishing window. |
| When approved for public release | Release the reviewed package. Check the public version, listing and privacy link. Keep Supabase active. | Store approval alone cannot establish that users have the new version. |
| First seven qualifying days | Review adoption and failures daily, starting with the first complete reporting day after availability. Test the upgrade and clean install on separate devices. | Hold for unknown data, adoption below 99%, unexpected failures at or above 1%, or any unresolved access or data incident. |
| Before the proposed switch | Resolve remaining active older clients, check existing sessions and confirm when outstanding access expires. Agree on a staffed maintenance window and obtain separate switch approval. | Do not freeze on a calendar deadline. An old popup can hide a rejected deletion. |
| After an approved switch | Observe for seven clean days and verify a fresh recovery copy. | Obtain approval for exact source cleanup separately. Only consider the plan change after storage and organization usage qualify and the owner approves billing. |

If a release slips, leave the Library on Supabase and reassess the maintenance window. Keep credentials and customer details out of public release notes.

## Evidence after an approved release

Record when users can actually install 2.2.0. Keep the server in `legacy` mode. For each complete day, use the [Chrome Web Store version breakdown](https://developer.chrome.com/docs/webstore/metrics/) under **Analytics → Users → Daily users by item version**. Divide installations on reviewed compatible versions by all installations reported that day. Record unknown versions separately and include them in the denominator. The weekly count cannot show daily adoption.

On one device, upgrade a store installation in place. On another, install the released version cleanly. Verify the existing session and settings, a new sign-in, Library names, playback after an idle minute and downloads on both. Use a designated test account for a synthetic cloud save and verify it appears on the other device. Obtain separate approval for deletion of that exact recording and verify the result on both devices. Check the free WebM download separately.

Record unexpected failed Library operations and total attempts over the same days. Check Storage requests as well as Library function requests while older clients remain active. A successful mode check cannot confirm an audio transfer. Without reliable totals, mark the day unverified. Apply the [rollout thresholds and older-client checks](library-rehearsal.md#operator-checklist) before considering a separately approved switch.
