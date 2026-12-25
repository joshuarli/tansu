# Roadmap

Tansu is moving from a self-hosted, single-owner Markdown app to a hosted
personal knowledge base. Its promise: collect freely from many sources, then
recover the right item from whatever fragments you remember.

Tansu becomes useful to its owner first, then opens to other people. The rest of
the work runs in this order, which differs from the phase numbers:

1. Phase 5, the sync engine.
2. The parts of phase 7 that serve the owner's own notes: restore drills, and
   search speed at ten times the vault's size.
3. Phase 8, the recall UI, with the owner at a screen.
4. Phase 6 and the rest of phase 7, which open Tansu to other people.

Only phase 8 needs visual review. Bounded follow-ups are in [TODO.md](../TODO.md).
Add a **Status** section here when a phase starts.

Native mobile clients, packaged desktop apps, and voice input are out of scope.
Tansu is a web app.

## Decisions

The owner settled 1 to 9 on 2026-12-14, and 10, 11, and the order above on
2026-12-23. Topic docs and `AGENTS.md` change when the phase that implements each
decision lands, except the single-person rule, which holds now.

1. **One person per tenant, permanently.** Tansu is for personal notes. It has
   no sharing, teams, or multi-member tenants, and no phase adds them. The hosted
   service is open to other individuals, each with a private tenant on its own
   subdomain.
2. **Canonical store.** The per-tenant catalog database is canonical in every
   deployment. Markdown becomes import, export, and later an optional local
   mirror. This retires watcher reconciliation and the "ordinary files in each
   vault" model.
3. **Self-hosting.** Self-hosting stays supported and runs the hosted engine
   with one tenant, so there is one storage path to test.
4. **Sync and conflicts.** A server-sequenced operation log per tenant, with no
   CRDT. Offline resilience comes from a durable client queue, idempotent
   mutation IDs, and base revisions. When two devices edit one note, a three-way
   merge at word and character granularity combines edits to different parts,
   and overlapping edits become a visible conflict draft. A CRDT would merge
   overlapping edits silently and often interleave the text. Its strengths,
   serverless merging and live multiplayer, do not apply to one person.
5. **Item model in phase 1.** The new storage engine is designed with item kinds
   and provenance from the start, because migrating to them later costs more.
   Phase 1 adds the schema and identity only, with no connectors.
6. **Privacy.** The server can read tenant data. Each tenant's data is encrypted
   at rest with keys the service holds, so search and enrichment run on the
   server. Operator access to tenant content is restricted and audited.
7. **AI scope.** Models enrich saved items and interpret queries. Every clue and
   result shows its source material, and no generated text stands alone as an
   answer, so Tansu writes no synthesized answers. Self-hosted small models
   produce embeddings, tags, and extraction. A remote model API interprets
   queries only for tenants that opt in, under zero-retention terms.
8. **Billing.** Real billing is out of scope. Plans and limits run against a
   mock billing provider.
9. **Hosting.** Hosted Tansu runs on the owner's hosts, deployed through `iac`
   as today, adding hosts as needed.
10. **Two products.** Tansu is one web app and one browser extension. The
    extension is `extension-suite` in the `extensions` repository, and it does
    all importing from websites. The server runs no connectors.
11. **Imports are their own notes.** Each imported item becomes one new note. An
    import never edits or merges into an existing note.

## Phase 1: Hosted storage and item model

Build one storage engine that serves many tenants and many kinds of item.

### Status

Landed 2026-12-14 as a hard cutover; pre-Phase-1 state is not read:

- One tenant directory (`tenants/<tenantId>/`) holds per-vault catalogs,
  snapshots, and search indexes under `vaults/<vaultId>/`, shared
  content-addressed `blobs/`, and `auth/`. Self-hosting runs the one tenant;
  per-vault catalog files live inside the directory, and a single tenant
  catalog file arrives with the Phase 6 registry.
- The notes table carries item kind, provenance (source, external ID, capture
  time, original URL), and a distilled-form reference. Kinds beyond `note`
  are schema and identity only in this phase, with no connectors.
- Image bytes live in tenant blobs keyed by BLAKE3 hash; `z-images/` files
  are materialized mirrors.
- There is no watcher. Startup import and per-note boundary checks import
  external files; note reads serve catalog snapshots.
- `tansu transfer canonical-export|canonical-import` writes a deterministic
  manifest plus blobs (items, revisions, conflict drafts, assets, settings);
  `markdown-export|markdown-import` writes Markdown with a sidecar manifest.
  Transfer tests prove byte-identical canonical re-export after restore and
  Markdown round trips preserving identity, tags, wikilinks, and images.

- Give each tenant one directory with its own SQLite catalog, snapshots,
  history, auth state, and search index. The directory is the unit of isolation
  and backup.
- Make a note one item kind among several: clipped article, saved post,
  conversation, transcript, and image. Every item has a durable ID, provenance
  (source, external ID, capture time, original URL), and raw content stored apart
  from any distilled form.
- Move assets from vault-local `z-images/` to tenant-scoped, content-addressed
  blobs.
- Import existing vaults and export a tenant to Markdown.
- Define a canonical state export for a tenant: items, history, assets, and
  settings in one deterministic form. Backups and restore drills compare these
  exports.

Exit: the owner's vault imports with identity, tags, wikilinks, and images
intact. Export followed by import is lossless. Exporting, restoring into an
empty tenant, and exporting again produce identical canonical exports. The
write, snapshot, and conflict contracts in [API](api.md) hold, with tests.

## Phase 2: Ingestion, end to end

Prove the whole import path with one source, YouTube.

### Status

In progress since 2026-12-23. The server side works: catalog migrations, scoped
client tokens, safe repeated imports, the pending-import queue, tag suggestions,
and the MCP server. [API](api.md#client-api) describes the contract. The extension
saves the current page or link and imports YouTube videos in the background. A live
run against the development server made one note with the whole transcript under the
video's nine chapters in 29 seconds, and an agent saved a link and found a note over
MCP. Links to ordinary pages are imported too, once the extension may read every
site.

### How an import works

1. You save a link from the extension, the web app, or an agent.
2. The server records a pending import.
3. The extension claims it, fetches the page with your browser session, and
   uploads the content with its provenance and a dedup key.
4. The server creates one note.

The extension also starts imports itself, from the page you are on or on a
schedule. The ingest API is the only way in, and each source is a module inside
the extension. That module boundary is the plugin architecture. Third-party
plugins are not planned.

Importing runs only while a desktop browser is open. A link saved on a phone
waits as a pending import until then. The server never stores source session
cookies.

### Work items

- Add forward-only catalog schema migrations with checksums, applied explicitly
  and never on first request, before this phase changes the schema.
- Build the ingest API. One call creates or updates many items. Tokens are
  scoped to each client and can be revoked.
- Keep repeated imports safe. Importing an item again creates no duplicate,
  never overwrites your edits, and never brings back a note you deleted.
- Add a queue with leases for pending imports, so a second runner is safe and a
  runner that dies loses its job to another.
- Connect `extension-suite` to the ingest API and import YouTube videos with the
  existing `youtube-transcript-core`.
- Store the transcript word for word, organized by the video's own chapters with
  links to their timestamps. No generated summary is added.
- Suggest tags for an imported note. You confirm them.
- Build an MCP server over the ingest and search APIs for ChatGPT and other
  agents. Reuse the remote MCP and credential design from `discover`.
- Move Loupe's page capture into `extension-suite` and retire its same-tab
  `postMessage` import. Done.

Exit: with a desktop browser open, saving
`https://www.youtube.com/watch?v=brIFaXcyhSk` creates one note with the full
transcript, chapter links to their timestamps, and provenance, with no further
action. Saving it again changes nothing. An automated test covers the path with
recorded responses, and a live run confirms it. An agent can save the link and
find the note over MCP.

## Phase 3: Vague search

Find the right note from a natural question or a half-remembered fragment.

Direct search already handles simple queries. On 2026-12-23, over a copy of the
owner's vault, `butter` ranked `Cultured Butter` first. `which salmon to buy`
missed `Broiled Fish`, which holds the salmon sourcing notes, because every word
must match.

- Record the search journal: query, candidates shown, item opened, and time to
  open, per tenant and opt-in. Start here, because later ranking work and phase 8
  need months of real records.
- Build the evaluation harness. Replay real hunts from the journal, and generate
  simulated hunts by having a model blur a random item into a vague, partly wrong
  memory. Real hunts are the primary measure, because simulated memories do not
  fail the way human ones do.
- Let a strong note match when some query words are missing or wrong.
- Run enrichment as derived state on a queue with leases, like the phase 2 imports: entities, distinctive
  phrases, image captions and OCR text, embeddings, and an authored-or-clipped
  label from edit history, paste origin, and source. A failed enrichment never
  rejects a write.
- Add vector recall beside the lexical engine. Rank with authored weight, recency
  as gradual decay, and demotion of hub notes that link everything. Add open
  frequency only if the journal shows it helps.
- Build the clue engine as an API. It takes fragments, returns candidate faces,
  accepts "close, but not this", and returns better candidates. Feedback lasts
  for one hunt. Phase 8 describes the screen.

Status: the search journal and evaluation harness are built. The journal is off
until the owner runs `tansu search-journal on`. A query no longer needs every
word to match. On 31 simulated hunts held back from tuning, over a copy of the
owner's vault, MRR rose from 0.34 to 0.72, and the wanted note was in the first
10 results for all 31, up from 11.

The clue engine is built as `POST .../search/clues`. It picks distinctive sentences,
images, and sources when asked, with nothing stored, so no write depends on it.
Simulated hunts started from the commoner half of each query's words, usually two
vague words, with five notes a round:

| Within 3 rounds | Tuning (33) | Held back (31) |
| --- | --- | --- |
| Paging through search | 42% | 65% |
| Clues, refusing notes | 45% | 68% |
| Clues, marking one as close | 45% | 71% |

These gains are one or two hunts, too few to call an improvement. One more
remembered word helps far more: the full queries put the note in the first five 94%
of the time. Phase 8 should make adding a word as easy as reacting to a note.

Not adopted, because each changed MRR by less than one hunt's worth:

- Vector recall. Two static embedding models added 0.03 to 0.04 at best, at weights
  that disagreed between models, for a 30 to 120 MB model and a second index.
- Demoting hub notes and boosting linked notes in ordinary search. The clue engine
  does demote hubs. Demoting long notes made results worse.

Entities and an authored-or-clipped label are not built, because nothing reads them
yet. Try vector recall and hub demotion again when the journal holds a few hundred real hunts. Image captions and
text recognition wait for the owner to decide where images may be processed.
`which salmon to buy` finds the imported salmon video on the development server.

Exit: the harness reports a baseline and an improvement over it. `butter` still
ranks `Cultured Butter` first, and `which salmon to buy` finds both
`Broiled Fish` and the imported video. The clue engine completes simulated hunts
through the API, and no write path depends on enrichment.

## Phase 4: More sources

### Status

The importers for Apple Notes, X bookmarks, and ChatGPT conversations are built and
tested against recorded data. None has run on the owner's accounts yet. The owner
starts each one: Apple Notes needs a macOS permission prompt, and the extension
imports X and ChatGPT only after they are turned on.

### Sources

Bring the rest of the owner's material in, in this order:

1. **Apple Notes**, once. It is not a website, so `pnpm dl apple-notes` in the
   `extensions` repository copies it from the Notes app on a Mac.
2. **X bookmarks**, on a schedule.
3. **ChatGPT conversations**, on a schedule.
4. **Photos**, compressed on import. The web app compresses each image you add to a
   note, and the Sources screen adds many photos at once, each as its own note.

X and ChatGPT run in the extension's worker with the parsers from the `extensions`
repository. `x-archive-cli` and the bctl appliance stay as the owner's backfill path.

### Scheduling

1. For each tenant and source, the server stores a cursor, the last success
   time, a health status, and the next due time.
2. The extension wakes on `chrome.alarms`, every minute.
   It asks the server which sources are due, fetches with your session, and
   uploads items in small batches.
3. A routine poll stops at the first page that is already archived, so it
   costs one or two requests.
4. A backfill uploads in chunks against the server cursor and resumes after a
   browser restart.
5. The extension fetches public media, compresses it, and uploads it. The server
   fetches nothing, so an imported link can never make it reach a private address.

The API reports each source's last sync, the device that ran it, and its health.
Every failure names one action you can take, such as "Sign in to X in your
browser." A source that stops syncing never goes quiet: the search screen says so in its
corner, and the Sources screen shows the action.

On iPhone, an iOS Shortcut posts shared links to the ingest API.

X and ChatGPT imports call private site APIs, so they stay personal. Offering
them to other tenants needs a terms-of-service and legal review first.

Exit: the Apple Notes archive is in Tansu with its images and dates. X bookmarks
arrive while a desktop browser is open, without duplicates, and resume after a
restart. A ChatGPT archive imports. A link shared from an iPhone becomes a note
the next time the desktop browser opens.

## Phase 5: Sync engine

Make offline use and multi-device edits trustworthy.

### Status

Landed 2026-12-23. The [sync engine](architecture.md#sync-engine) keeps every note in the
browser, queues changes, and merges edits to different text. The page
[loads offline](architecture.md#loading-the-page-offline). CI checks the merge proof
and runs the simulation seeds, and a real-browser test edits and reloads with the server
stopped. After a restore, the web app sends back the writes it still holds. The app shows
when it is offline and how many notes have changes that the server does not have.

- Treat each tenant as a single writer that assigns each operation a server
  sequence number. This keeps per-vault mutations serialized. Keep mutation IDs
  as the idempotency key.
- Queue create, save, rename, and delete in IndexedDB while offline, cache all
  note content, and replay on reconnect.
- Merge concurrent edits to one note three ways at word and character
  granularity. Overlapping edits produce a conflict draft.
- Model the protocol (client queue, server log, merge, crash recovery) and
  check its invariants: no accepted write is lost, replicas converge once
  traffic stops, and every accepted write has a recoverable snapshot. Use a model
  checker for the protocol, and prove the merge function's properties in Lean:
  it never drops either side's non-overlapping edits, and it reports every
  overlap as a conflict.
- Start a new epoch when a tenant is restored from backup. A client that sees
  a new epoch uploads its accepted writes newer than the restored log instead of
  discarding them, so devices act as a recovery source. Build on the existing
  `serverInstanceId` and `resyncRequired` events.
- Add seeded deterministic simulation tests with partitions, crashes at the
  existing failure points (`src/failure_point.rs`), and clock skew.

Exit: the model checks clean, and the simulation seed corpus passes in CI. Two
devices that edit offline and reconnect converge without losing an accepted
write. After a restore, writes held only by a client return to the server.

## Phase 6: Tenants, accounts, and identity

Serve many users safely.

- Keep tenants in a registry database, because signup creates them at run
  time. Tenant creation rejects a duplicate host and a storage path that
  resolves to another tenant's directory, including through symlinks and hard
  links. Storage paths never come from request data.
- Run each tenant as its own application object that holds only its own
  store, sessions, search index, and cache view. Handlers never receive the
  registry, a raw database handle, or a tenant ID taken from the request. Shared
  caches key every entry by tenant.
- Route tenants by subdomain under a wildcard certificate. Match `Host`
  exactly, answer `421` for an unknown host, and never fall back to a default
  tenant. Extend the `Origin` checks to each tenant's origin.
- Identify every actor as an issuer and subject, with grants such as owner or
  agent kept separate. A tenant has exactly one owner. Its passkeys and MCP agent
  tokens act for that owner with narrower grants. Operators use a separate API
  with service tokens, never user sessions, and every operator read of tenant
  content is audited.
- Bind passkeys to the parent domain as RP ID, so one passkey works across
  tenant subdomains and survives a tenant rename.
- Add signup, multiple passkeys per account, and recovery codes, because a lost
  passkey otherwise locks the account.
- Encrypt each tenant's data at rest with service-held keys.
- Keep ignoring `Forwarded` and `X-Forwarded-*` for routing and origin checks.
  The TLS terminator must pass the original `Host` through. Only the rate limiter
  reads a client address from a configured trusted proxy, so it can separate
  clients again.
- Give each tenant its own request and compute admission slots, so one tenant
  cannot starve the others. The server has only a global 64-connection cap
  today.
- Enforce quotas for storage, item count, and ingest rate. Model plans and
  their limits against a mock billing provider. Support account export and
  account deletion.
- Review tenant isolation and privacy before anyone but the owner joins. The
  service holds the encryption keys, so an operator could read a tenant's notes.
  The review decides what users are told about that.

Exit: handlers cannot reach another tenant, by construction. A conformance
test runs two tenants that reuse the same note IDs and paths, and neither sees
the other's data.

## Phase 7: Operations

Run it as a service. Restore drills and the larger search gate come before phase 8.
The rest waits until other people join.

Status: restore drills landed 2026-12-23. Every nightly backup of the owner's server is
restored and its canonical export compared before it is accepted, as
[Deployment](deployment.md#back-up-with-iac) describes. The backups share a disk with the
live state, so the owner still has to choose where a copy off the host goes.

History pruning was measured on 2026-12-23 and moved after phase 8. One hour of
continuous typing, saved every six seconds, adds 2.5 MB of snapshots to a note of
median size and 5 MB to one at the 90th percentile, so an hour every day stays under
2 GB a year. Packing the same versions of a note together takes less than 1% of that
and deletes nothing. Build it when a vault's history passes 1 GB or tenants get quotas.

- Run on the owner's hosts through `iac`, adding hosts as tenants grow.
- Back up each tenant with point-in-time restore, and run a restore drill on a
  schedule.
- Pack old versions of a note together so tenants stay within storage quotas, with
  every accepted version still recoverable.
- Extend the phase 2 migrations to many tenants. A server whose tenant database
  does not match its migrations refuses to serve that tenant, which stays
  degraded while the others serve. Migrating all tenants reports a result for
  each, with no transaction across databases. A rollback today keeps the newer
  data schema, as [Deployment](deployment.md) notes.
- Report service-level objectives for availability, write durability, and
  search latency through Stats.
- Pass the 100 ms search-to-painted gate in [Performance](performance.md) on an
  idle host. `make bench-full` checks it in Chromium and WebKit, on the small
  fixture and on a vault ten times the size of the owner's. Runs on a busy host
  gave similar medians for both sizes.
- Write a multi-tenant threat model and review it.
- Carry one trace ID from each user action through client and server log
  events. Log completion durations for note opens, saves, and ingest jobs,
  normalized error fields, and dropped-event counts.

Exit: a restore drill produces a canonical export identical to the backed-up
tenant's, and the objectives are reported.

## Phase 8: Recall UI

You open Tansu on a phone, remember fragments, and recognize the item within a
few taps. Tansu helps you remember instead of asking you to recall.

The clue engine from phase 3 supplies the candidates. This phase needs the owner
at a screen to review it. It also covers the Sources screen, animation, and visual
design.

The owner chose these states from a walkable prototype. Their rule is one line, only when it
needs you.

- The corner of the search screen says "Sources", or names the one thing that needs the owner,
  or counts several. A single need leads straight to its fix.
- The Sources screen says when each source was last read, what stopped, and what to do.
- "Add photos" makes each chosen photo a note of its own. The photos fill in as they are
  saved, and the rest go on after the screen or the browser was closed.
- Search that is behind says so next to its results. An unreadable file is named with its
  error.
- When two edits of a note disagree, the note shows both versions of just those lines, in
  place. One tap keeps either or both, and the server keeps the other.
- Text typed while another device deleted the note goes on in a new note, which says so once.
- When the server is unreachable and this browser has no copy, the app says so and keeps trying.

### Principles

- Show material to recognize, not categories to choose. Every element on screen
  is real saved material you can open.
- Never invent a detail. Models select and connect evidence only.
- Scope feedback to one hunt. Leaving or rejecting an item teaches nothing
  permanent.
- Keep the fast path. A strong memory opens its item directly, with the route
  back intact.
- Tolerate wrong details. "coffee brazil" still surfaces a strong match about
  Colombia, with the difference marked.

### Status

The search screen is built, and is the same on phones and desktops. The owner chose its
design from walkable prototypes over a copy of their notes.

- It opens with one question in a field at the top, and shows no notes until two
  characters are typed. The field never moves.
- Then it shows a wall of scraps, each a picture or a sentence from a note, mixed with
  words that would narrow the hunt. Up to three of the likeliest notes grow larger as
  words and reactions add up.
- Swiping a scrap right asks for more like it. Swiping left drops it for this hunt. Chips
  undo either one.
- Tapping a scrap expands it into the whole note at that sentence or picture. Swiping
  either way returns to the wall and judges nothing. Touching the text accepts the note
  and starts editing.
- With a keyboard, Enter opens the likeliest note for editing, and arrow keys move
  between scraps.
- When the collection probably lacks the item, it says so.

Without the server, the screen searches this browser's offline copy and says that it matches only
exact words. There it shows no pictures, suggests no words and cannot find "more like this".

Known limits: it does not search unsaved drafts, and "more like this" compares only words and
links.

Not built:

- Faces for people and dates.

### What the owner's vault implies

The owner's vault has about 2,100 notes in one flat folder. Every note is
tagged, most use wikilinks, and many are index hubs. Roughly one in five embeds
an image, and clipped articles, transcripts, and pasted conversations sit beside
handwritten notes.

- Tags and hubs give context for candidates. Hubs rank below their members as
  results.
- Clippings dominate term statistics, so the authored-or-clipped label carries
  weight in ranking and in face choice.
- Most notes have no image and need phrase faces.

### Validation

The search journal records each hunt on this screen.

Open question: which clue types matter most, out of people, images, time, and source.
Real hunts settle it.

Exit: the chosen design beats the ranked list it replaced on the search journal's success
rate and time to recognition.
