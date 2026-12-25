# API

Rust DTOs in `crates/tansu-api-types/src/lib.rs` are the source of truth. Generate TypeScript with
`make types`; never edit `web/ts/types.generated.ts` by hand.
The transport accepts HTTP/1 and cleartext HTTP/2 prior knowledge; it
does not support h2c upgrades.

Tools other than the web app, including the browser extension that saves pages and
videos, use the [client API](#client-api).

## Service health

`GET /healthz` provides the public Stats health contract. It validates Host and
Origin like the v2 health route and ignores sessions. It returns JSON with
`status`, `service`, and `checks` for setup and vault root access, plus `release` when
`TANSU_RELEASE` is set.
Status is `ok`, `degraded`, or `down`; down returns HTTP 503, and the others
return HTTP 200. Responses are `no-store`, and checks are cached for one second.
Vault details contain only accessible and configured counts. Setup mode is down.

## Version 2

Version 2 identifies a server installation and each configured vault with stable
opaque IDs. `vaultId` survives configuration reorder and vault rename;
`serverInstanceId` survives restart. `noteId` is durable note identity and paths
are mutable metadata. None of these IDs are stored in Markdown.

A `503` sent because the server has too many connections has no body and only generic
headers. Every other `/api/v2` response and SSE stream includes `X-Tansu-Api-Version: 2` and
`X-Tansu-Build-Id: <build-id>`. `GET /api/v2/bootstrap` is the entry point and
returns `serverInstanceId` and the configured `vaultId` values. Every later v2
vault request sends `X-Tansu-Server-Instance: <serverInstanceId>`; a mismatch
fails before a vault lookup or mutation. Health and authentication routes can
run before bootstrap and do not require that header. A client keys notes by
`(serverInstanceId, vaultId, noteId)` and private browser state by that tuple
plus its workspace ID.

The vault bootstrap also returns the vault's `epoch`, an opaque value that changes
when the server starts on a restored catalog. Revisions and event versions compare
only within one epoch. A client that keeps notes between sessions sends
`X-Tansu-Vault-Epoch: <epoch>` with vault requests and the event stream. If the
epoch has changed, the server answers `409 epoch_changed` with the current one
before it reads or writes anything. The bootstrap and recover routes ignore the
header, and a request without it is not checked. The client then
[recovers its notes](#recovery-after-a-restore).

All vault routes use `/api/v2/vaults/:vaultId`. There is no active-vault index
header. Authenticated deployments require a session for bootstrap and vault
routes. `GET /api/v2/health` is public. In authenticated mode it still validates
`Host` and rejects a supplied `Origin` that differs from the configured origin.

App settings use a separate SQLite database from each vault's catalog settings.
The first-run server serves setup until app settings are saved.
`PUT /api/v2/app/settings` responds with `restartRequired: true`; restart the
server to apply changed vaults or auth policy. In authenticated mode, the write
requires a session and CSRF token. Settings that cannot be used return `400 bad_request`
with the reason, and a settings store that fails returns `500 internal`.

Vault routes are matched in [API dispatch](../src/api.rs), client routes in
[client dispatch](../src/api/client.rs), and the rest in [HTTP dispatch](../src/http.rs). Request
and response DTOs are in [API types](../crates/tansu-api-types/src/lib.rs).

Tag suggestions use the existing vault-scoped search route and canonical note
metadata. Choosing a suggestion edits tags frontmatter in the browser; the
normal note save carries that change. There is no separate metadata write.
`GET .../notes/:noteId/tag-suggestions` returns up to five tags the vault already
uses that the note mentions but does not have, as `{ tags }`. Title mentions rank
before body mentions. The server computes the list for each request and never
applies a tag.

Bootstrap includes each vault's name and nullable `error`. A vault that failed
to open remains listed with its error; its routes return `503 vault_unavailable`.
Other opened vaults remain usable. Workspace sessions, pins, and recents are
stored in the browser's private workspace.

Legacy `/api/` routes return `api_version_unsupported` before dispatch. They do
not interpret `X-Tansu-Vault` or mutate a default vault.

### Source and hashes

Editor source is the complete Markdown file, including frontmatter, represented
with LF line endings. It is distinct from exact disk bytes and parsed display
data. Reading and saving never trim, append a final newline, reorder frontmatter,
or serialize parsed data back over authored source. A leading UTF-8 BOM is part
of editor source. A line-ending-only external edit changes `diskHash` even when
it leaves `sourceHash` unchanged.

`sourceHash` is `blake3-v3:<64 lowercase hex characters>` over the UTF-8 editor
source with CRLF and CR normalized to LF. Its `sourceHashFormatVersion` is `3`.
`diskHash` is `blake3-v2:<64 lowercase hex characters>` over the exact visible
file bytes. Its `diskHashFormatVersion` is `2`. The server and client workspace
journals use only these formats. Tansu does not migrate earlier catalog or
journal hashes.

Existing-note mutations send `precondition` with the base revision,
`baseSourceHash`, and `baseDiskHash`. Full and delta saves include the candidate
`sourceHash`; the server verifies it before accepting. Delta ranges are
zero-based line and UTF-16 character offsets in the exact LF source named by
the precondition. A delta carries at most 10,000 edits; more is a `bad_request`.
Edits must be sorted, non-overlapping, and may not split a
surrogate pair. The server reconstructs the full candidate from that revision
before using the full-save path.

Every server mutation carries a unique opaque `mutationId` of at most 128 UTF-8
bytes, including note, settings, and image mutations. Raw WebP upload carries it
in `X-Tansu-Mutation-Id`. Idempotency is scoped to a vault and retained for the
life of that vault's durable state: the same ID, method, path, and decoded
request payload returns the original outcome; reuse with a different method,
path, or payload returns `mutation_id_reuse`. Image retries compare exact WebP
bytes. Mutation records hash the request payload with BLAKE3.

An accepted content change has a complete recoverable snapshot before its
revision commits. `accepted` means both catalog and visible-file steps finished.
`pendingMaterialization` identifies a durable accepted operation whose visible
file step still needs completion; clients must show it as pending. Any later
read or write of that note first retries the visible step. If it still fails,
the request returns `409 pending_materialization` with the note and operation
IDs, and the note is left unchanged. `conflict`
preserves the submitted draft and canonical content. Before accepting a write,
the server rechecks the visible file against `baseDiskHash`; an external change
creates a conflict draft instead of being overwritten. These checks do not
provide compare-and-swap against a non-cooperating writer between the final
check and replace.
The server serializes mutations within each vault. It does not coordinate with
other processes that write the same files.

Example full save:

```http
PUT /api/v2/vaults/vault-id/notes/note-id
X-Tansu-Server-Instance: server-id
Content-Type: application/json

{
  "mutationId": "01J...",
  "precondition": {
    "baseRevision": 3,
    "baseSourceHash": "blake3-v3:...",
    "baseDiskHash": "blake3-v2:..."
  },
  "content": "# Title\n\nbody\n",
  "sourceHash": "blake3-v3:..."
}
```

A create request may name the new note's ID in `noteId`, as 32 lowercase hexadecimal
digits, so that a client can create a note while it is offline and refer to it at once.
An ID that any note has or had fails with `409 note_id_taken`.

`POST .../notes/contents` with `{ "noteIds": [...] }` returns up to 100 notes as
`{ documents, unavailable }`. It stops adding documents once they hold 8 MiB of text, so
ask again for the notes in neither list. A note in `unavailable` cannot be read; open it
alone to get the reason.

A save or delta save may send `"merge": true`. When its precondition is stale,
the server then merges the submitted text with the current note, using the
snapshot named by `baseSourceHash` as the common base. Edits that do not touch
the same or adjoining text are combined and the outcome is `accepted`. The
returned `sourceHash` then differs from the submitted one, and the client reads
the note to get the merged text. The server also keeps a snapshot of the
submitted text, so the client can use that hash as `baseSourceHash` for its next
save. Edits that clash, or a base the server does not hold, give `conflict` as
without the flag. So does a base equal to the submitted text: a client that no
longer knows its base sends that, and its edit must not count as unchanged.

Note create, save, delta, rename, delete, and restore responses use
`V2MutationResponse`. Its `outcome` is a discriminated union:
`accepted` includes the resulting note metadata when applicable;
`pendingMaterialization` includes an operation ID; `conflict` includes the
canonical document and the preserved draft metadata.
Settings writes return `V2SettingsResponse`. Invalid values fail with
`400 bad_request` before persistence or mutation ID consumption. See
[Configuration](configuration.md#settings) for validation ownership.
Image uploads send raw WebP bytes
with `Content-Type: image/webp` and `X-Tansu-Mutation-Id`. The server stores the
bytes in the tenant content-addressed blob store, records the name-to-blob
mapping in the vault catalog, and materializes the `z-images/` mirror file;
`V2ImageUploadResponse` returns its vault-relative name and wiki-image
Markdown after the asset write completes. Asset reads pass that name as the
`name` query parameter and resolve it through the catalog to blob bytes (a
mirror-only file is read through and registered on first access).

### Recovery after a restore

A restored catalog no longer has the writes accepted after the backup, but a client
may still hold them. When a client finds that the epoch changed, it fetches the
bootstrap and sends each note that differs to
`POST .../notes/:noteId/recover`:

```json
{
  "epoch": "<the epoch the client read the note in>",
  "revision": 12,
  "state": {
    "kind": "live",
    "path": "note.md",
    "content": "# Title\n\nbody\n",
    "sourceHash": "blake3-v3:..."
  }
}
```

`revision` is the last one the client read. For a note that was deleted, send
`{ "kind": "deleted" }` with the last revision read before the deletion. Clients can
recover the same notes in any order and repeat a request safely. The response is
`{ "outcome": ... }`:

- `superseded`: the server already has this text or a later one, so nothing changed.
- `recovered`: the text is in the vault again. If the note was also edited after the
  restore, the two edits were merged. A note the backup does not have returns with
  its own ID. A note deleted after the restore returns as a new note.
- `conflict`: the edits clash, so the note is unchanged and the client's text is a
  conflict draft. The response also holds the canonical document as `current` and the
  `draft` metadata, as a save conflict does. A repeated request returns the same draft.
- `deleted`: the note is deleted. A note edited after the restore is kept, with the
  outcome `superseded`.

A lost rename is repeated only if the note still has the path it had in the backup
and the new path is free. The server remembers the last eight epochs of a vault. For
an epoch it does not know, revisions cannot be compared, so text that is not in the
note's history always becomes a conflict draft, and nothing is deleted. A request for
the current epoch fails with `400 bad_request`.

### Previews

`GET .../notes/:noteId/preview` returns `{ noteId, preview }`: the note body
with frontmatter stripped and whitespace collapsed, truncated to 280 characters.

Previews are read-only derived state computed from each note's canonical
snapshot, not its current file. An unknown,
deleted, or unresolved `noteId` returns `note_not_found`.

### Search

`POST .../search/hunts` records one finished search in the opt-in search journal.
The body is `{ startedAtMs, queries, looked, opened }`. A query is
`{ query, atMs, shown, close, dropped, offline }`: `shown` lists note ids in the order
shown, `close` and `dropped` the notes that were kept and refused, and `offline` says
that the browser searched its own copy. `looked` lists `{ noteId, atMs }` for notes that
were looked at and left, and `opened` is one of those or null. A hunt has 1 to 64 queries,
each at most 1,024 bytes with at most 20 shown, 64 close and 64 dropped notes, and at most
64 looks. Sending an identical hunt again stores it once. The response is
`{ recorded }`. It is false, and nothing is stored, unless the vault's
`searchJournal` setting is on.

`POST .../search/clues` helps find a note from half-remembered fragments. The body
is `{ fragments, close, dropped, limit }`. `close` lists up to 8 notes that
resemble the wanted one ("close, but not this"), and `dropped` lists up to 512
notes already refused. Neither list's notes are offered again. The server keeps no
state between requests, so the client sends the whole hunt each time. `limit` is 1
to 10.

The response is `{ candidates, words, probablyAbsent }`. Candidates are chosen to
differ from each other. Each has its title, path, update time, revision, and what
makes it recognizable, or null:

- `image` is the first image the note embeds, as the note names it.
- `phrase` is the note's most distinctive sentence. A sentence with words of the
  fragments comes before one without. It is plain text, with markup removed and long
  sentences cut with an ellipsis.
- `source` is where the note was imported from.

`image` and `phrase` are `{ text, sourceRange }`. The range is where the content of
that `revision` has them, in UTF-16 units. Both come from the note's first 64 KiB.

`missing` lists distinctive query words the note does not contain. The last word counts
as still being typed, so the start of a longer word matches it. `words` has up to 6
words that some of the matching notes contain and others do not. Adding one to the
fragments narrows the hunt. `probablyAbsent` is true when `close` is empty and no
candidate holds most of what the fragments describe.

Search is `POST` so dirty source stays out of URLs. A request has a query, mode
(`default` or `typo_only`), result limit, and optional overlay snapshots.
Request bounds and matching are enforced in `crates/tansu-search/`. Each
saved-note overlay carries note identity, base revision and source hash, local
revision, title, path, and whole-file source. A new-note overlay carries a
client-local ID and the same local fields without a canonical base. The server
considers overlays in request order and includes a prefix of whole notes. If
the limits exclude overlays, it reports
`overlayCoverage: { "status": "partial", "skippedNoteCount": n }`; canonical
search still runs. Overlay source is request-scoped and is never written to an
index, log, or URL. A saved-note overlay that the limits include suppresses the
canonical hit for that note even when the overlay itself does not match.

A query with several words returns notes that match any of them. Notes that
match more words, rarer words, or more heavily weighted fields rank higher. A
word also matches at reduced weight by its stem. A word that no note contains
matches likely spellings of it. The excerpt and its highlights use the rarer
words of the query. Quoted multiword phrases are required: they match ordered
adjacency, keep repeated words, and are not fuzzy. For a single word, exact and
prefix matches rank ahead of fuzzy matches. `typo_only` returns fuzzy matches
only. Terms can match titles, paths, headings, tags, or content. Configured
field weights are read at query time, so settings changes apply without
reindexing. Recency only reorders hits already selected by field score. Search
matching and scoring are implemented in `src/search.rs` and
`crates/tansu-search/`.
Notes whose file is larger than 8 MiB (`MAX_INDEXED_NOTE_BYTES`) are not
indexed: they stay listed and open normally, search never returns them, and the
rest of the vault is indexed as usual. The vault `open` log event and the
bootstrap `searchStatus.unindexedOversizeNotes` report their count; the search
overlay shows it as "N notes are too large to search." The count is read when
the client loads the bootstrap. Files the reconcile walk cannot open are
likewise reported: the bootstrap `skippedEntries` list carries each path with
its error, refreshed on every reconcile pass. The web app names them in the corner
of its search screen.
Search results do not include note bodies. Each hit includes identity,
revision/hash, title, path, score, an excerpt, excerpt-local half-open UTF-16
highlight ranges, and an optional half-open UTF-16 source range into the
declared revision. Filename-only matches have no source range. These ranges are
distinct types and coordinate spaces.

Hits carry no tags, and the client does not display tag metadata from hits or
notes.

### Events

SSE IDs are monotonically increasing `eventVersion` values scoped to a vault
and do not decrease across restarts within one vault epoch. Reconnect
with `after` set to the last event ID. The URL's `after` value takes precedence
over `Last-Event-ID`. The server replays retained events or sends
`resyncRequired: true`; clients then fetch the vault bootstrap
and notes again. The bootstrap's `eventVersion` is the last event that its note
list includes, so a client that starts from the bootstrap reads events after it.
Each event also has a typed update. Resync status is derived from the update
variant, so a normal event cannot serialize with `resyncRequired: true`.
`vaultChanged` carries metadata only for notes added or changed by import
reconciliation; removed notes arrive as `noteDeleted`. Clients merge the
changed metadata and remove only the IDs named by `noteDeleted`. If an event
cannot fit the bounded stream payload, the server sends `resyncRequired`.
`searchChanged` is sent when the state of the search index changes, and once after a
settings write.

### Browser measurements

`POST /api/v2/telemetry` takes what a browser measured:
`{ release, browser, lost, events }` with at most 64 events of
`{ id, ageMs, operation, outcome, code, durationMs, work, trace }`. Every name comes from a
closed list, and an unknown name or field refuses the whole report. `lost` is
`{ id, count }` for measurements that the browser had to discard, or null. Sending an event
or a loss again under the same ID does not count it twice. The response is `{ accepted }`, which is
false when the server does not report to Stats. A server whose queue is full answers
`rate_limited` and keeps none of the report.

An API request may carry a `traceparent` header. The server's own event for the request
then joins that trace.

### Authentication

In authenticated mode, Host is required for every request and any supplied
Origin must exactly match the configured HTTPS origin. [Client API](#client-api) routes
check Host and ignore Origin. State-changing requests
also require that Origin. Bootstrap, note, settings, search, asset, and event
routes require a session. `GET /api/v2/health` is public. Login
ceremonies and ticket-bound finishes are available before a session; initial
enrollment also requires its one-time capability.

Enrollment after the first credential requires a recently verified owner
session and its CSRF token. A store holds at most 32 credentials; finishing a
registration that would add a 33rd returns `bad_request` and consumes the
ceremony. State-changing requests send `X-Tansu-CSRF` with the
value readable from the session-bound `__Host-tansu_csrf` cookie. The cookie is
Secure, SameSite=Strict, and scoped to `/`; logout clears it with the HttpOnly
session cookie.

`GET /api/v2/auth/session` returns `authenticated`, `verifiedAt`, and
`expiresAt` for the current session. It is available before bootstrap so the
app can determine whether to show login.

### Client API

The client API lives under `/api/v2/client`. The browser extension uses it to
import, and agents use it to save links and search. A client sends
`Authorization: Bearer TOKEN`. The token names its vault, so client routes take no
`vaultId` and no `X-Tansu-Server-Instance`. They ignore cookies, and no other route
accepts a bearer token. A missing, wrong, or revoked token gets `auth_required`.
A token without the route's scope gets `forbidden`. A token whose vault failed to open
gets `503 vault_unavailable`. A [tool](#mcp) outside the token's
scopes is answered as an unknown tool.
[Deployment](deployment.md#connect-an-extension-or-an-agent) shows how to create
one.

| Route | Scope | Purpose |
| --- | --- | --- |
| `GET /client` | any | Name, scopes, and vault of this token |
| `POST /client/items` | `import` | Import 1 to 100 items |
| `POST /client/items/known` | `import` | Say which of 1 to 100 items were imported before |
| `POST /client/images` | `import` | Store one WebP image for a later item |
| `POST /client/imports` | `save` | Save a link to import later |
| `POST /client/imports/claim` | `import` | Take the next pending link for the given hosts |
| `POST /client/imports/:id/complete` | `import` | Upload the item for a claimed link |
| `POST /client/imports/:id/fail` | `import` | Report that a claimed link could not be fetched |
| `GET /client/sources` | `import` | Health of every scheduled source |
| `POST /client/sources/claim` | `import` | Take the due source that has waited longest |
| `POST /client/sources/:name/checkpoint` | `import` | Save the cursor and renew the lease |
| `POST /client/sources/:name/finish` | `import` | Save the cursor and set the next run |
| `POST /client/sources/:name/fail` | `import` | Report a failure and the action that fixes it |
| `DELETE /client/sources/:name` | `import` | Forget a source that was turned off |
| `POST /client/mcp` | per tool | [MCP](#mcp) |

#### Items

Every item becomes its own note at `imports/<title>.md`, with a number added when
that path is taken. When the numbered paths are taken too, a short hash of the item's
identity replaces the number. `source` and `externalId` together identify the item, so the same
video reached through two links is one item. `markdown` is at most 8 MiB and is
stored as sent. Each item gets its own result, and one rejected item does not stop
the others. A request that does not decode is refused as a whole. After an
`internal` error, earlier items may already be saved. Send the same request again;
saved items come back `unchanged`.

`POST /client/items/known` takes a `source` and `externalIds` and returns the ids that
were imported before, including items whose note was deleted. A client uses it to skip
work, such as downloading pictures, for items that will not change.

| Result | Meaning |
| --- | --- |
| `created` | A new note holds the item |
| `updated` | The source changed and you had not edited the note |
| `unchanged` | The note already holds this content |
| `keptEdited` | You edited the note, so the import left it alone |
| `deleted` | You deleted the note, so the import did not bring it back |
| `rejected` | The item is invalid, with a `message` |

To import pictures, send each one first as an `image/webp` body to
`POST /client/images`. The `201` answer holds the `markdown` that embeds it in an
item. The same bytes always give the same `name`, so an item with pictures stays
`unchanged` when you send it again.

A restore from a canonical export does not record which notes are unedited, so later
imports treat every restored note as edited.

#### Saved links

Saving a link records a pending import and returns it. Saving the same link again
returns the existing record, and retries it when it had failed. The fragment is
dropped before links are compared. `GET` and
`POST /api/v2/vaults/:vaultId/imports` list the 100 most recent imports and save a
link from a browser session. The web app does not call them yet.

A claim names the hosts the client can import from, or `*` for a client that can
read any page. It holds a link for five minutes under a `leaseId`. When the client dies, the
lease expires and another client can claim the link. A slow client can still finish
after expiry until another client claims the link. After that, completing or failing
with the old lease returns `409 import_lease_lost`. Two clients that finish the same
link still produce one note, because the item is identified by `source` and
`externalId`.
Completing the same lease twice returns the first result. A retryable failure waits
1, 4, 16, then 64 minutes. After five attempts, or a failure that is not retryable,
the import is `failed` and keeps its error.

#### Scheduled sources

A scheduled source is a feed that a client reads again and again, such as
`x-bookmarks`. The server keeps its cursor and schedule, so any browser can continue
where another one stopped. The items themselves go through `POST /client/items`.

1. Claim with the names of the sources this client can read. The answer holds one due
   source, its `cursor`, and a `leaseId`, or `null` when nothing is due. The first
   claim of a new name registers it as due now.
2. After each uploaded page, checkpoint with the new cursor. A cursor is text that only
   the client interprets, at most 64 KiB. A checkpoint also renews the five-minute
   lease, so a long backfill keeps its claim.
3. Finish with the final cursor and `nextInMinutes`, from 1 minute to 30 days. Or
   fail with an `error`, an `action` for the owner such as "Sign in to X in your
   browser.", and `retryInMinutes`. A failure keeps the last cursor.

When the client dies, the lease expires and the next claim resumes from the last
checkpoint. A checkpoint, finish or failure whose lease expired or already ended
returns `409 source_lease_lost` and changes nothing, so a repeated finish or failure
also gets this answer. Stop the run and claim again.

A source is read at least once: a run that resumes can read the same items again. An
item keeps the same `source` and `externalId`, so uploading it again does not create a
second note.

`GET /client/sources` and `GET /api/v2/vaults/:vaultId/sources` report each source's
`health`, the client that last claimed it, its last success, and when it is due. A
source stays `failing` until it succeeds. A source that nobody ran for a day after it
was due is `overdue`. Both carry an `action`, which the web app shows to the owner.
`collections` counts the notes that came from each item source and still exist, and says when
the last one arrived. It includes sources without a schedule, such as `apple-notes`.

#### MCP

`POST /client/mcp` is a stateless MCP Streamable HTTP endpoint for protocol versions
`2025-06-18` and `2025-11-25`. It answers each request with JSON and opens no
stream. `tools/list` shows only the tools the token's scopes allow.

| Tool | Scope | Purpose |
| --- | --- | --- |
| `search_notes` | `read` | Search the vault |
| `get_note` | `read` | Read one note as Markdown |
| `save_link` | `save` | Save a link to import |
| `get_import` | `save` | Check a saved link |

### Errors

Errors use `V2ApiErrorResponse` and a `code` discriminator. Error kinds are
defined in `crates/tansu-api-types/src/lib.rs` and mapped to a status in `src/api.rs`; the client
switches on the generated `V2ApiErrorKind`. `internal` contains a request ID,
not an implementation error string.
