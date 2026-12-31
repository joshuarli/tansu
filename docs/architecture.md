# Architecture

Tansu is a Rust server, a static TypeScript frontend, and an in-repo Markdown
editor. Each tenant's canonical state lives in one tenant directory under the
XDG data path (`tenants/<tenantId>/`): per-vault SQLite catalogs, snapshots,
and search indexes under `vaults/<vaultId>/`, content-addressed blobs under
`blobs/`, and auth state under `auth/`. Markdown files in a vault root are a
materialized mirror and an import/export surface, not the canonical copy. See
[Configuration](configuration.md).

The [product scope](product-backlog.md) limits models to enriching items and
interpreting queries, rejects sharing and automatic related-note
recommendations, and allows one person per tenant. Tag suggestions reuse vault-local search and
require explicit selection before changing note content.
Suggestion code loads on request so the feature stays out of the initial bundle.

## Data integrity

`noteId` is durable identity; `path` is mutable metadata. Accepted writes,
conflicts, reconciliation, and derived search state follow the contracts in
[API](api.md). Markdown files contain no Tansu IDs, and V1 `z-images/` assets
live in the tenant blob store; the vault `z-images/` file is the materialized mirror.

One server process owns a vault root at a time. Startup locks each opened root
through reconciliation and runtime shutdown. A vault that fails to open remains
listed as degraded while other vaults stay available. A note
preview is derived from the note's canonical snapshot.

## Server runtime

The transport accepts HTTP/1 and HTTP/2 prior-knowledge connections. It uses
pinned runtime-neutral Hyper and H2 forks with async-executor, async-io, and
futures-lite I/O, and has no Tokio dependency. `serve_listener_with_shutdown`
owns the executor and blocks the calling thread until its `CancellationToken`
is canceled. The CLI maps process termination signals into the same token.

Each `VaultRuntime` owns its search worker thread. The worker holds a
`Weak` runtime reference, so dropping the last runtime handle or calling
`App::shutdown` stops and joins them; `serve_listener_with_shutdown` calls
`App::shutdown` after the server stops. Shutdown aborts queued search jobs, and
the next start rebuilds search from canonical content.

## Writes and recovery

The editor source uses LF line endings. Content writes maintain a compressed
snapshot, catalog state, and visible Markdown file. Delta saves reconstruct the
candidate from an exact base snapshot, verify the submitted final hash, and use
the same recoverable write path.

### Pending materialization

A mutation commits its catalog row and snapshot before the visible file step.
If that step fails, the mutation stays `pending_materialization` and the pending
repair owns the note until it ends the mutation. Startup, mutation replay,
and every per-note read or write run the repair before anything else touches
the note. A per-note request whose repair still
fails with an I/O error returns `409 pending_materialization` and leaves the
note unchanged.

The repair resolves each kind against the visible bytes:

| Kind | Visible state | Result |
| --- | --- | --- |
| any | accepted snapshot missing or corrupt | note unresolved |
| save, save delta, restore | candidate, pre-image, or missing | candidate written; `accepted` |
| save, save delta, restore | other valid UTF-8 | external edit recorded; candidate kept as a conflict draft; `conflict` |
| save, save delta, restore | invalid UTF-8 | note unresolved |
| create | candidate or missing | candidate written; `accepted` |
| create | other valid UTF-8 | external edit recorded; candidate kept as a conflict draft; `conflict` |
| create | invalid UTF-8 | note unresolved |
| rename | destination free or candidate | move finished; an externally edited source file stays; `accepted` |
| rename | destination occupied and source intact, or source edited and destination free | catalog path reverted to the source |
| rename | destination occupied and source missing | move finished; reconciliation records the destination's bytes as an external edit; `accepted` |
| rename | destination occupied and source edited | note unresolved |
| delete | expected bytes or missing | file removed; `accepted` |
| delete | other bytes | file kept; `accepted`; reconciliation imports it as a new note |

The conflict outcome commits the external-edit revision, the draft, the mutation
state, and the vault event in one catalog transaction. The draft is based on the
content revision before the accepted save, or on the created revision for a
create. The unresolved and reverted-rename outcomes delete the mutation record with
the note change, so a replay runs as a new request and fails with `unresolved_note` or
`path_collision`. Pending recovery writes a missing visible file from its snapshot.

Create, save, import, restore, delete, rename, and conflict recovery all keep
history under `noteId`, not the current path.

The server rechecks the visible file against the saved disk hash before a
content-changing write. The vault mutex serializes Tansu operations, but the
recheck and file replacement are not an atomic compare-and-swap. A process that
writes the file between those steps, or through an open descriptor, can race
Tansu. Use one writer per vault when that race matters.

## Vault epochs

A restore from backup rewinds a catalog's revisions and event versions, so the same
number can name two different states. Each catalog therefore records an epoch and the
identity (inode and creation time) of its database file. When a vault opens and the
identity differs, the server begins a new epoch and records each note's revision,
hash, and path as the base of the epoch that ended. A copied or moved database also
begins an epoch, which costs clients one comparison and changes no notes.

The base is what makes recovery safe. A client's copy with a later revision than the
base is a write the restore lost, and the base text is the common ancestor for
merging it. After each recovery the base moves to the recovered copy, so an older
copy from another client is superseded. See
[Recovery after a restore](api.md#recovery-after-a-restore).

## Sync engine

`web/ts/sync/` keeps a local copy of a vault in the browser, and the web app reads and
writes notes through it. An edit is stored locally first, and the engine sends it when
it can reach the server.

The server gives every change its order, and there is no CRDT. A CRDT would merge
overlapping edits silently and often interleave their text, and its strengths, merging
without a server and live multiplayer, do not apply to one person. Edits to different
text merge, and overlapping edits become a conflict draft.

- `note.ts` holds the rules as a pure function from a note and an event to its next
  state. It does no I/O, so the model check runs the same code as the browser.
- `store.ts` names the durable state. Notes and the texts they refer to change in one
  transaction.
- `engine.ts` runs a session: it reads the vault's note list, applies events after it,
  sends waiting changes, and reads missing texts. When the event stream breaks, requests
  in flight get ten seconds to finish before the next session starts.
- `indexeddb-store.ts` keeps the state in one IndexedDB database per server and vault.
  The tabs of a browser share it. Stored records are not validated when read, so a change
  to their shape needs a new database version.
- `local-vault.ts` answers the app's note requests from the copy and reports what sync
  finds as events. Search asks the server first and falls back to the copy. Revisions,
  assets, and settings always go to the server. When
  the browser's storage fails, notes do too, until the vault is opened again.

A request is stored with its mutation ID before it is sent, and repeated unchanged
until the server answers it. The server keeps mutation outcomes, so a repeated request
cannot apply twice. A save asks the server to merge. When the server refuses, the
engine shows the server's text, and the submitted text stays in a conflict draft on the
server. An edit of a note that was deleted elsewhere continues as a new note. A delete
applies only to the text that was shown when it was made. When another tab, device, or
program has changed that text, the note stays and the app says why.

When a save found its note deleted, the app opens the new note in the same place and says once
why it is there.

The app shows "Offline" after a failed attempt to start a session, and the number of notes
with a change that the server has not confirmed. The style sheet hides both for the first two
seconds, so a normal save shows nothing. After a storage failure the app sends each request
straight to the server and shows its error if it fails, so "Offline" no longer appears. The
count stays, because those changes are sent only when the vault is opened again.

Notes can be opened and edited while the server is unreachable, and the page can be
loaded, as [Loading the page offline](#loading-the-page-offline) describes. Search runs over the offline copy too: `offline-search.ts` keeps the notes that
hold every typed word. When two tabs edit one note offline, the first keeps saving and the
second keeps its text as an unsaved draft until the server has answered the first.

Every session starts from a complete note list, because startup reconciliation can
change notes without a retained event. When the vault's epoch has changed, the engine
sends the versions it holds to the [recovery route](api.md#recovery-after-a-restore)
before anything else. If a restored vault omits a deleted note, the engine still
remembers its unresolved conflict draft IDs without replaying the deletion against
a later backup.

## Loading the page offline

The service worker in `web/ts/shell/` keeps the page and its scripts, styles, and fonts,
so the app opens when the server does not answer. The build writes the worker and the
list of files it keeps to `web/dist/shell-worker.js`. A build is kept whole or not at
all, and activating a new one deletes the others.

A request for the page goes to the server first. The kept page is used when the server
fails, returns a `5xx` status, or takes longer than three seconds. A new release
therefore appears on the next load. The worker never stores an API response. Live
development builds do not register it.

`known-vaults.ts` remembers the server's vault list in `localStorage`, so the page knows
which local copy to open. It forgets the list when the server refuses the session and at
sign-out. A browser with no remembered list needs the server to open notes. Image files
always need it.

## Items and imports

Every note row has an item kind and provenance: source, external ID, capture time, and
original URL. `note` is the only kind in use. Raw content is stored apart from any distilled
form.

The server fetches no web pages. A saved link waits in the vault catalog until the
browser extension claims it, fetches it, and uploads one item, as the
[client API](api.md#client-api) describes. An item is written through the same
create and save paths as an edit, so it gets a snapshot, a revision, and an event.

The catalog keeps the hash of the last imported content on each imported note. A
repeated import overwrites the note only while its content still has that hash.
Provenance stays on a deleted note, so a repeated import finds the tombstone and
leaves it deleted.

## Transfers

`tansu transfer canonical-export` writes a tenant as a deterministic manifest plus blobs:
items, revisions, conflict drafts, assets, and settings. Exporting, importing into an empty
tenant, and exporting again gives identical bytes, so a backup is checked by comparing two
exports. `markdown-export` writes Markdown files with a manifest beside them that keeps
identity.

## Import reconciliation

There is no filesystem watcher. Startup import and per-note checks before
writes import external file changes; edits made while the server runs are
picked up at the next startup or per-note boundary, not live. Opening a note is
such a boundary too. A change found there updates search and reaches connected
clients as an event. Import skips notes owned by pending mutations and applies
these rules to the remaining notes:

- A same-path hash change is an external edit unless the file still matches the
  last visible hash, in which case reconciliation restores the accepted snapshot.
- An exact-hash move preserves identity only when the match is unambiguous.
- A path whose case changes, while its path key stays the same, is an external
  rename of that note. Content reconciliation then uses the observed path.
- A file that is physically missing, or omitted because its folder is excluded,
  becomes a tombstone when its snapshot is valid. The snapshot stays. A
  completed create, save, rename, or import does not recreate the file.
  Unfinished materialization is recovered from pending mutation state before
  reconciliation. When the vault root is missing, or holds no Markdown file although
  the vault has notes, reconciliation changes nothing and the vault opens as degraded.
- A moved-and-edited file becomes a delete plus a new note.
- Invalid UTF-8, case collisions, corrupt or missing snapshots, and catalog/file
  mismatches become unresolved state.
- A file larger than 8 MiB (`MAX_INDEXED_NOTE_BYTES`) is hashed in 64 KiB
  chunks and read whole only when reconciliation must snapshot it: a new,
  moved, or changed file. If the file changed after it was hashed, the bytes just
  read are treated as its current version and rehashed. An unchanged large note
  is not read whole by the walk.
- A Markdown file or folder below the vault root that cannot be read (for
  example, permission denied) is skipped for that pass and logged with its
  vault-relative path and error. The rest of the vault stays available. A note
  whose file or folder is skipped is left unchanged, never tombstoned, and the
  next pass reads it again. An unreadable vault root still fails the vault.

The search index leaves out a note whose snapshot and file cannot be read, and logs it. When
a rebuild fails, the worker tries again after 1 second, and doubles the wait up to 5 minutes.
A running rebuild does not hold up writes to the vault, nor does a search that waits for it.

Title, mtime, filename similarity, and fuzzy content matching do not preserve
identity.

## Frontend state

The frontend scopes API calls by server and vault identity. Workspace state,
tabs, and draft checkpoints live in browser IndexedDB, which is not encrypted
and may be cleared or evicted. Recovery covers the latest journaled checkpoint,
not every keystroke. A pending local create replays the path, content, and
source hash stored with its mutation id. A pending checkpoint written before
that request was stored keeps its source and is not resubmitted. Each persisted
workspace has one writable window, the holder of an exclusive Web Lock named
for that server, vault, and workspace. Other windows of the same workspace stay
read-only until that holder flushes its recovery records and releases the lock.
A failed flush keeps the lock. A window that no longer holds it does not write
or clear recovery records.

Search is the recall screen at every width: `web/ts/app/recall.ts` over the clue API. It
opens by itself when no note is open. The field keeps one position and the rows under it
keep their height, so typing never moves them. The command palette is the fast path: it
matches recent and named notes, unsaved drafts included. The recall screen owns its elements and sits
behind the main view, outside the renderer that rebuilds the rest, so a render cannot
disturb a swipe. `state.recall` says which of three steps it is in:

- **Choosing** shows the wall of scraps and hides the main view.
- **Looking** shows a note in the ordinary editor without focus. The note has a tab, but
  going back removes it again. A look adds nothing to recent notes, closed tabs, or the
  search journal's opened note.
- **Opened** starts when the note is touched. The tab stays, and the wall stays behind it
  until another tab is shown.

`back-levels.ts` gives each step a browser history entry, so the back button and gesture
close one at a time. The first step has none when the screen opened by itself.

The corner of the search screen leads to `sources.ts`, which stacks its own pages over it and
gives each one a history entry too. `sources-report.ts` decides what needs the owner and words
it: sources that stopped, files that cannot be read, photos that were not added, and notes with two versions. The app asks
for source health when the search screen opens, then every minute while the sources are shown,
or every five seconds while one of them is being read.

"Add photos" on that screen makes one note for each chosen photo, at
`imports/Photo <date> at <time>.md`, named after the date the browser gives the file.
`photo-store.ts` keeps the chosen files in their own IndexedDB database until each is a
note. `photo-queue.ts` takes them one at a time: it makes a WebP image no longer than
2,560 pixels on a side, uploads it, and creates the note. It stores the image, the path and
the mutation IDs before it sends them, so a step repeated after a closed page or a lost
answer changes nothing. A browser lock lets one tab send at a time. The queue retries while
the server is away. It sets a photo aside, and goes on with the others, when the browser
cannot open it, the server refuses it, or the server fails on it five times.

`web/ts/editor/` owns Markdown editing behavior. The app owns tabs, each tab's
editor session and view, settings, and the shared asset URL cache. A per-note
`DocumentController` accepts saved-note load, retry, reconciliation, rename, and
image-fetch completions only for the session and server/vault identity that
issued them. It cancels cancellable tasks when that session is detached and
tracks mutations through close and vault changes; a reopened note waits for
prior mutations before loading. Asset requests for unsaved local drafts remain
app-scoped because those drafts do not yet have a durable note identity. See
[Editor](editor.md).
