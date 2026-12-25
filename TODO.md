Prefix: TNS
Next: 172

# Tansu TODO

No open tickets.

### TNS-145 · P1 · Canonical export and every backup fail after a vault has held an invalid UTF-8 file

- **Area:** Backup and transfer
- **Where:** src/transfer.rs:171 (export_canonical reads a snapshot for every revision and current hash); src/reconcile.rs (record_from_bytes and insert_unresolved store content_hash "invalid-utf8:PATH")
- **Problem:** One Latin-1 .md file in one vault makes tansu transfer canonical-export fail for the whole tenant with "invalid snapshot hash", and it still fails after the file is removed (proven with a probe test on 50b80fd). A missing or corrupt snapshot takes the same path by reading. The nightly iac backup accepts a copy only when this export succeeds, so every backup is refused from then on, and a failed run sends no alert.
- **Recommendation:** Export an unresolved note as a record with its reason and no content, and import it the same way. Do not weaken the check for resolved notes.
- **Acceptance:** A transfer test exports a tenant that holds an invalid UTF-8 file, a note with a missing snapshot and a tombstone of each, imports it into an empty tenant and gets an identical second export.
- **Fix with:** durable-state
- **Effort:** M

### TNS-146 · P1 · Starting with an empty or missing vault root deletes every note in the vault

- **Area:** Vault reconciliation
- **Where:** src/config.rs:232 and src/vault.rs:1035 (create_dir_all on the root); src/reconcile.rs (unmatched rows become tombstones)
- **Problem:** When a vault directory is not mounted, was moved or was not restored, startup creates it empty and reads every note as deleted. In a probe test 5 notes became 0, and after the files returned none kept its noteId and each had one revision. Clients receive the deletions and remove their copies. Links from history, provenance and imports to those notes are lost.
- **Recommendation:** Do not create the root of a vault that already has a catalog. Open the vault as degraded when its catalog has live notes and the walk finds no Markdown file, until the owner confirms the deletion.
- **Acceptance:** Vault tests: a missing root and an empty root with live catalog notes open degraded and change no row; the confirmed path tombstones them; a new vault still gets its directory.
- **Fix with:** durable-state
- **Effort:** M
- **Design:** docs/rfc/TNS-146-missing-vault-root.md
- **Blocked by:** owner: choose the guard scope and first way out in the RFC

### TNS-147 · P1 · An expired session cookie makes the app answer 401 JSON instead of the sign-in page

- **Area:** Authentication
- **Where:** src/http.rs:809 (authorize_request rejects any non-API path with a stale cookie); src/auth.rs:330; src/auth.rs:629 (cookie has no Max-Age); src/main.rs:22 (8 hour session); web/ts/shell/shell-cache.ts:89 (only 5xx falls back to the kept page)
- **Problem:** In authenticated mode GET / and every script return 401 {"error":{"code":"auth_required"}} when the browser still holds an expired or revoked session cookie, and the response does not clear it (proven against a running server: / is 200 without a cookie and 401 with a stale one). A browser that restores its session keeps the cookie, so 8 hours after signing in a reload shows JSON until the owner clears cookies. The service worker passes the 401 through too.
- **Recommendation:** Ignore an invalid session on static routes and clear the cookies there. Keep 401 for API and event routes.
- **Acceptance:** An http test: with an expired cookie, GET / and an asset return 200 and expire both cookies, while GET /api/v2/bootstrap returns 401.
- **Fix with:** security
- **Effort:** S

### TNS-148 · P1 · Adding a second passkey from a signed-in session always fails

- **Area:** Authentication
- **Where:** web/ts/app/v2-api.ts:239 (finishEnrollment sends no X-Tansu-CSRF; beginEnrollment at 222 does); src/auth.rs:336; web/ts/view.ts:1029 (Add passkey button)
- **Problem:** The Add passkey button creates the credential on the authenticator, then the server refuses it: options 200, finish 403 csrf_rejected (proven in Chromium with a virtual authenticator). The deployment guide relies on a second passkey as the way back in when an authenticator is lost, and an enrollment capability can add only the first one.
- **Recommendation:** Send the CSRF header from finishEnrollment when a CSRF cookie exists, as beginEnrollment does.
- **Acceptance:** web/ts/e2e/auth.test.ts adds a second passkey from the signed-in settings screen with a second virtual authenticator and signs in with it.
- **Fix with:** none
- **Effort:** S

### TNS-164 · P1 · Typing is lost when a change from another device arrives in the same moment

- **Area:** Web app
- **Where:** web/ts/app.ts:984 (reconcileTab does not capture the editor first); web/ts/app.ts:1159 (150 ms capture timer restarts with each key); web/ts/app.ts:1461 (markSaved); web/ts/app/document-session.ts:433 (clean branch)
- **Problem:** Until the timer fires, the document session still counts as clean while the editor holds new text. If a noteChanged event arrives then, the session takes the remote text, the nested render marks the editor saved, and the editor reloads. In a probe test in app.test.ts the typed text was gone, only the remote text was saved, and no conflict appeared. Steady typing keeps the window open for the whole burst. The editor in that test is the fake one, whose dirty and reload rules match the real adapter.
- **Recommendation:** Call captureActiveEditor before session.reconcile in reconcileTab, so the typing becomes a draft on the old base and the save merges it.
- **Acceptance:** An app test edits, delivers noteChanged before 150 ms pass, and sees the typed text in the editor and saved with the old base revision.
- **Fix with:** none
- **Effort:** S

### TNS-149 · P2 · A conflict found while recovering from a restore creates a draft that the app never shows

- **Area:** Sync engine
- **Where:** web/ts/sync/requests.ts:49 (drops the recover outcome); crates/tansu-api-types/src/epoch.rs:28 (Conflict carries no draft id); src/vault/epoch.rs:177; web/ts/sync/note.ts:264
- **Problem:** After a restore the browser sends back the text the restore lost. When it overlaps a later edit the server keeps it as a conflict draft and answers conflict, but the client treats every answer as recovered. A normal save conflict records its draft id and offers both versions. This one is silent, there is no route that lists drafts, and the note shows only the server text. unproven: read on both sides, not run.
- **Recommendation:** Return the draft metadata with the conflict outcome and turn it into the existing conflicted event.
- **Acceptance:** An engine test answers recover with a conflict and sees the draft id on the note; make test-sync finds every marker through a draft the client knows.
- **Fix with:** reference-parity
- **Effort:** M

### TNS-150 · P2 · Settings accept vault roots that startup refuses, so the server cannot start again

- **Area:** Configuration
- **Where:** src/config.rs:503 (is_nested ignores equal paths and does not check symlinks); src/config.rs:232 (startup checks)
- **Problem:** tansu config init and the settings page accept the same path twice or a symlinked root and exit 0. The next start fails with "duplicate or nested vault roots" or "vault root must be a real directory" (both proven). One bad root stops every vault, and there is no repair command, because config init refuses an initialized store.
- **Recommendation:** Run the startup root checks when settings are saved, and let one bad root degrade its own vault instead of stopping the server.
- **Acceptance:** tests/cli_help.rs and a settings route test reject a duplicate and a symlinked root; a server test starts with one bad root, lists that vault as degraded and serves the other.
- **Fix with:** make-invalid-states-unrepresentable
- **Effort:** S

### TNS-151 · P2 · One settings save or search rebuild stops the whole server from answering

- **Area:** HTTP server
- **Where:** src/http.rs:809 and 1331 (authorization locks the auth database on the executor); src/http.rs:1480 and src/vault.rs:2417 (event stream open locks the vault); src/vault/clues.rs:16 and src/vault.rs:2522 (search holds op_lock while waiting for the search mutex)
- **Problem:** All connections share one executor thread, and some handlers take blocking locks on it. With 8000 notes, opening an event stream while an excluded-folder change was being saved held GET /healthz for 2.4 to 2.6 seconds; without the event stream the worst was 8 ms (debug build, two runs each). Health checks, other vaults and sign-in all wait.
- **Recommendation:** Take vault and auth locks only inside blocking::unblock, as the other vault routes already do, and release op_lock before waiting for the search mutex.
- **Acceptance:** An http test holds a vault op_lock, opens an event stream for that vault, and gets /healthz answered within 100 ms.
- **Fix with:** lifecycle-concurrency
- **Effort:** M

### TNS-152 · P2 · Passkey finish requests are parsed under the auth lock without a tight size limit or rate limit

- **Area:** Authentication
- **Where:** crates/tansu-webauthn/src/lib.rs:10 and 604; src/auth.rs:529; src/http.rs:1115 (only login/options is rate limited)
- **Problem:** Parsing cost grows faster than the input size, and it runs before sign-in while holding the auth database lock that other requests wait for. The cost was measured in a release build; the lock path is by reading. Only tailnet devices reach the deployed server, so this is not P1.
- **Recommendation:** Cap authenticator data at a few KiB and extension entries at a small count, and rate limit the finish routes like options.
- **Acceptance:** A webauthn test rejects oversized extension data in under 10 ms; an http test gets 429 from repeated login/finish.
- **Fix with:** security
- **Effort:** S

### TNS-153 · P2 · One unreadable note stops search from indexing every later outside edit

- **Area:** Search
- **Where:** src/search.rs:88 and 329; crates/tansu-search/src/service.rs:337; src/vault.rs:929 and 1048 (retry each second)
- **Problem:** A rebuild fails as a whole when one note cannot be read. In a probe test, one chmod 000 note plus another note edited while the server was stopped left the edited note missing from search and the status dirty and degraded. Notes saved in Tansu still reach the index. The worker repeats the full rebuild every second without backing off.
- **Recommendation:** Skip and record an unreadable note as oversize notes already are, and back off between failed rebuilds.
- **Acceptance:** A vault test with one unreadable note finds the other externally edited note and reports the skipped one.
- **Fix with:** error-model
- **Effort:** S

### TNS-165 · P2 · Deleting a note can remove a change from another device that the tab never showed

- **Area:** Sync engine
- **Where:** web/ts/sync/local-vault.ts:109 and 118 (renameNote and deleteNote ignore request.precondition); web/ts/sync/engine.ts:137 (remove reports nothing when it declines); web/ts/app.ts:2473
- **Problem:** A tab with unsaved text keeps its old base when another device saves the note. Delete from that tab carries revision 1, but the local copy sends revision 2 and the server accepts it (proven with a probe test in local-vault.test.ts). docs/architecture.md promises that a delete applies only to the text that was shown. In the opposite case, when the engine declines because another tab changed the text, the app is still told accepted and closes the tab. That case and rename are by reading.
- **Recommendation:** Compare the caller precondition with the text the engine shows, and return whether the engine applied the change.
- **Acceptance:** local-vault tests: a delete with an older base leaves the note and is not reported as accepted; a delete with the current base removes it.
- **Fix with:** root-cause
- **Effort:** M

### TNS-154 · P3 · Canonical import writes outside the vault when an export file holds ../ paths

- **Area:** Backup and transfer
- **Where:** src/transfer.rs:294 (vaultId joined to the vault directory), 338 and 428 (visible_path without a check); src/paths.rs:58
- **Problem:** import_canonical joins vaultId, item paths and asset names from manifest.json without validation, so an edited export can write any file the owner can write. By reading, not run. Only the owner starts an import, and exports normally come from Tansu.
- **Recommendation:** Use checked_visible_path and the asset name rule, and accept only the vault ID format Tansu generates.
- **Acceptance:** Transfer tests reject ../ in each of the three fields and write nothing.
- **Fix with:** os-boundaries
- **Effort:** S

### TNS-155 · P3 · An import batch fails for good once 1000 notes share its title

- **Area:** Client imports
- **Where:** src/vault.rs:1917 (free_path and MAX_NAME_ATTEMPTS); src/vault/ingest.rs (ingest_item); src/api/client.rs (collect into one Result)
- **Problem:** The 1001st item titled "New chat" returns path_collision for the whole request (proven), so the source stops there on every retry. docs/api.md says one rejected item does not stop the others. ChatGPT conversations and saved posts often share titles.
- **Recommendation:** Fall back to a suffix from the external ID when the numbered names run out, and report a name failure on its own item.
- **Acceptance:** An ingest test imports item 1001 with a shared title, and a batch with one failing item stores the rest.
- **Fix with:** error-model
- **Effort:** S

### TNS-156 · P3 · Canonical export keeps every blob of the tenant in memory

- **Area:** Backup and transfer
- **Where:** src/transfer.rs:171 (one map holds all notes, history and images before writing)
- **Problem:** Memory grows with all history and images of all vaults, and the nightly backup runs the export twice under a time limit set in iac. Photo imports make this grow quickly. By reading; peak memory was not measured.
- **Recommendation:** Write each blob as it is read and keep only its hash.
- **Acceptance:** Peak memory of an export stays flat when the fixture gains 500 MB of images.
- **Fix with:** make-it-fast
- **Effort:** M

### TNS-157 · P3 · The sync model checks a server that behaves differently from the real one

- **Area:** Sync engine
- **Where:** web/ts/sync/model-server.ts:64 and 127; src/vault.rs:1705 and 1852; src/vault/epoch.rs:95
- **Problem:** The model accepts a save whose text equals the current text before it checks the base, answers every recover with recovered, and does not store recover outcomes. The real server does none of these, so a clean model run does not cover them, and the unseen recovery conflict passed it.
- **Recommendation:** Follow the real rule order in the model, return the real recover outcomes, and state each remaining difference in the file.
- **Acceptance:** Cases recorded from src/vault.rs and src/vault/epoch.rs tests give the same outcomes in model-server.ts.
- **Fix with:** reference-parity
- **Effort:** M

### TNS-158 · P3 · Limits, hash prefixes and title rules are copied between Rust and TypeScript with no check

- **Area:** API contract
- **Where:** src/vault/hunts.rs:4 and web/ts/app/search-hunt.ts:3; src/vault/clues.rs:8 and web/ts/app/recall-hunt.ts:3; crates/tansu-note-core/src/hash.rs:3 and web/ts/source-hash.ts:6; src/tags.rs:20 and web/ts/sync/local-vault.ts:695; web/ts/setup.ts:6 and web/ts/app/v2-api.ts:805
- **Problem:** A change to one side is found only at run time. A lower clue limit turns every recall request into a 400, and a new hash version makes stored workspaces unreadable. The settings ranges already have a test that reads the Rust source.
- **Recommendation:** Extend the settings-policy.test.ts pattern to these limits and prefixes, share fixtures for title and tag parsing, and give the CSRF cookie name one owner.
- **Acceptance:** Changing any listed Rust constant alone fails pnpm run test.
- **Fix with:** single-source-of-truth
- **Effort:** M

### TNS-159 · P3 · Clients are never told that search is behind or has caught up

- **Area:** Search
- **Where:** src/vault.rs:1365 (the only SearchChanged event, sent on settings save with the status from before the rebuild)
- **Problem:** The search status event is sent only when settings are saved. A rebuild that fails, or finishes later, sends nothing, so an open app cannot say that results are incomplete.
- **Recommendation:** Send SearchChanged from the search worker when dirty or degraded changes.
- **Acceptance:** A vault test sees one event when a rebuild degrades and one when it recovers.
- **Fix with:** error-model
- **Effort:** S

### TNS-160 · P3 · Some failures reach clients with the wrong status or as plain text

- **Area:** HTTP server
- **Where:** src/http.rs:1783 (app settings answers text and maps storage errors to 400); src/http.rs:918 with src/api/client.rs:30 (a degraded vault gives 500 internal)
- **Problem:** The extension and agents see internal for a vault that is only unavailable, so they cannot tell a retryable state from a bug. The settings page shows a disk failure as a bad request.
- **Recommendation:** Map both through V2ApiErrorKind, with vault_unavailable for a degraded vault.
- **Acceptance:** Route tests get 503 vault_unavailable from a client route on a degraded vault, and a typed 500 from app settings when the store fails.
- **Fix with:** error-model
- **Effort:** S

### TNS-161 · P3 · One failed accept stops the server

- **Area:** HTTP server
- **Where:** src/http.rs:488 (ListenerWake::Accepted(Err) returns from the server loop)
- **Problem:** A brief error such as too many open files, or a connection reset before accept, ends the process and all open event streams. The host supervisor restarts it. A local run just stops. By reading, not run.
- **Recommendation:** Log and retry after a short delay for connection and resource errors, and return only for a broken listener.
- **Acceptance:** A server test injects one failed accept and then serves a request.
- **Fix with:** lifecycle-concurrency
- **Effort:** S

### TNS-166 · P3 · A failed start after signing in leaves the app on Loading with no error

- **Area:** Web app
- **Where:** web/ts/app.ts:3294 (authRequired is cleared before boot); web/ts/app.ts:1043; web/ts/view.ts:41
- **Problem:** If the vault cannot be read right after a passkey sign-in, the error is stored for a sign-in screen that is no longer shown, and nothing retries. The owner sees only Loading until they reload. By reading, not run.
- **Recommendation:** Show the start screen with its retry when boot fails after sign-in.
- **Acceptance:** An app test rejects the first bootstrap after sign-in, sees the error and Retry, and starts on the next try.
- **Fix with:** error-model
- **Effort:** S

### TNS-162 · P4 · A corrupt snapshot can make the server request 4 GiB of memory

- **Area:** Vault history
- **Where:** src/history.rs:121 and 185 (decompress_size_prepended trusts the stored length)
- **Problem:** The length in the first four bytes of a damaged file is allocated before the data is checked. By reading, not run.
- **Recommendation:** Reject a stored length above the note size limit before decompressing.
- **Acceptance:** A history test with a length of 0xFFFFFFFF returns Corrupt without a large allocation.
- **Fix with:** durable-state
- **Effort:** S

### TNS-163 · P4 · deploy/openrc and deploy/tansu-services are unused copies of files that iac owns

- **Area:** Deployment
- **Where:** deploy/openrc/tansu; deploy/openrc/tansu-http-redirect; deploy/tansu-services; Makefile:172 (packages only tansu and http-redirect.py)
- **Problem:** The service files that run are in the iac workload record. Nothing in this repository reads these copies, so an edit here changes nothing on the host.
- **Recommendation:** Delete them.
- **Acceptance:** make release still packages both workloads and no reference to the files remains.
- **Fix with:** delete
- **Effort:** S

### TNS-167 · P4 · An unknown saved theme stops the app from starting

- **Area:** Web app
- **Where:** web/ts/app.ts:100 (savedTheme); web/ts/state.ts:102 (parseTheme throws)
- **Problem:** A theme name that this build does not know, such as one left by a newer release after a rollback, throws in the app constructor and leaves an empty page. By reading, not run.
- **Recommendation:** Use the default theme when the stored value is not known.
- **Acceptance:** An app test with an unknown stored theme starts with the default.
- **Fix with:** none
- **Effort:** S

### TNS-168 · P4 · A picture that fails to load once stays missing on the search screen

- **Area:** Web app
- **Where:** web/ts/app/recall.ts:378 (pictureUrls keeps the rejected promise)
- **Problem:** The failed request is cached until the screen closes, so later searches never ask again and report the failure each time. By reading, not run.
- **Recommendation:** Drop the entry when its request fails.
- **Acceptance:** A recall test fails the first load, searches again and shows the picture.
- **Fix with:** none
- **Effort:** S

### TNS-169 · P4 · deny.toml is never run and would reject the private registry

- **Area:** Dependencies
- **Where:** deny.toml:26; Cargo.lock:643, 1094 and 1805 (packages from crates.17166969.xyz)
- **Problem:** Nothing calls cargo-deny, so the advisory, license and source rules are not enforced, although the file suggests they are. Its source rule allows only crates.io, so a run would fail on three locked packages. By reading, cargo-deny was not run.
- **Recommendation:** Delete the file, or allow the private registry and run cargo-deny from make lint.
- **Acceptance:** cargo deny check passes from an existing make target, or deny.toml is gone.
- **Fix with:** single-source-of-truth
- **Effort:** S

### TNS-170 · P4 · A Loupe build can use an unrecorded defuddle-rs revision without saying so

- **Area:** Loupe
- **Where:** scripts/build-defuddle-wasm.mjs:92 (the pinned commit is checked only for the managed clone)
- **Problem:** With a sibling ../defuddle-rs checkout or DEFUDDLE_RS_DIR set, the build compiles whatever is checked out there, so two builds of one Tansu commit can differ. This is documented for development, but the output does not show it.
- **Recommendation:** Print the revision used and warn when it is not the pinned one.
- **Acceptance:** A build against another revision prints both commits.
- **Fix with:** none
- **Effort:** S

### TNS-171 · P4 · Dropped telemetry events are counted but never reported

- **Area:** Operability
- **Where:** src/telemetry.rs:47 and 91 (dropped and last_error have no caller outside tests/telemetry_degraded.rs)
- **Problem:** When Stats is slow or refuses the token, events disappear and nothing on the host says so.
- **Recommendation:** Write one server log line when the first event is dropped and one with the count at shutdown.
- **Acceptance:** tests/telemetry_degraded.rs sees the count in the server output.
- **Fix with:** error-model
- **Effort:** S

