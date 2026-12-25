# Security

## Server identity

Authenticated mode requires the configured HTTPS origin and RP ID. Tansu
checks `Host` on every request and requires an exact `Origin` match when the
header is present. State-changing requests require the configured origin, a
valid session, and its CSRF token, except for ticket-bound login and initial
enrollment. Health is public but still checks `Host` and any supplied
`Origin`. The server does not enable cross-origin access. Local mode and
first-run setup have no auth store. They still require a loopback `Host`.
State-changing requests also require a matching `http` loopback `Origin`.
Reads may omit `Origin`.

Pending ceremonies are capped at 256 per kind. Registration needs a session or
enrollment capability, so a full table refuses the caller. `login/options` needs
nothing, so a full table evicts the oldest pending login ceremony instead of
refusing: anonymous callers cannot keep the owner from starting a login.

`login/options` and the finish routes for login and registration are also rate limited per
client, each kind with its own budget: a burst of 8 requests, then
one more every 10 seconds, with a `429 rate_limited` response carrying
`retryAfterMs`. One client can therefore hold at most 38 pending login
ceremonies within the 5-minute ceremony lifetime, far below the 256-ceremony
table, so it cannot evict an owner's pending login. The client is the TCP peer
address (IPv6 clients are grouped by /64). Tansu does not read
`X-Forwarded-For` or similar headers, so behind a reverse proxy every request
shares the proxy's address and one budget. The limit then keeps the table from
overflowing but cannot separate the owner from a flooder, so keep rate-limiting
that route at the proxy on an exposed deployment.

The server holds at most 64 connections and answers further connections with
503. A connection must deliver its first byte and a complete request head within
10 seconds, or the server closes it and frees the slot. A request body must
arrive within 10 seconds, and any connection ends after 600 seconds.

WebAuthn credentials bind to the configured origin and RP ID. Changing either
clears credentials, sessions, enrollment capabilities, and pending ceremonies
in one transaction. A non-increasing signature counter rejects single-device
credentials and consumes the ceremony. Backup-eligible passkeys may complete a
valid assertion; Tansu records the latest counter anomaly and never lowers the
stored counter.

App responses restrict scripts to same-origin files and permit WebAssembly
compilation with `wasm-unsafe-eval` for the pasted-image encoder. JavaScript
`eval` is not permitted.

## API clients

The browser extension and agents authenticate with a bearer token instead of a
session. Each token belongs to one client in one vault and carries scopes: `save`
queues links, `import` claims links and uploads notes and images, and `read` searches
and opens notes. No scope can edit or delete a note you changed, change settings, or manage
clients. Only the local `tansu client` command creates and revokes tokens. A revoked
token stops working on its next request.

The token holds 256 random bits. The catalog stores only its BLAKE3 hash and
compares hashes in constant time. The server checks `Host` and the token before it
reads the request body. Client routes ignore cookies and `Origin` and send no CORS
headers, so a web page cannot use your session through them. An extension reaches
them with its host permission.

Imported text comes from web pages and is untrusted. The MCP server tells agents to
treat note content as data, but an agent with `read` can still be misled by a
hostile page you saved. Give an agent only the scopes it needs. Tokens do not
expire. Anyone who holds one can use it from any device that reaches the server
until you revoke it.

## Notes in the browser

The browser keeps the text of every note in the open vault in IndexedDB, which Tansu
does not encrypt. Anyone who can read the browser profile can read the notes. Signing
out deletes the copy of each vault, except one with a change the server does not have:
it stays until that change is sent and you sign out again. An expired or revoked session
does not delete a copy. Clear the site's data to remove copies from a browser you no
longer use, which also discards unsent changes. Unsaved drafts are stored separately and
stay after signing out, as do photos that you added and that are not notes yet.

The browser also keeps the page itself and the names of your vaults, so the app opens
while the server is unreachable. It cannot check your session then. Anyone using that
browser profile can read the notes offline, even after the session expired or was
revoked, until the browser reaches the server and is refused. After a refusal or a
sign-out, the app opens notes only after you sign in. The refusal hides the copy; it does
not delete it.

## Search journal

When you turn on `searchJournal`, the vault catalog stores what you searched for, the
ids of the notes shown, kept, dropped, looked at and opened, and the times. It never stores
note text, but a query can itself be private. A browser that is offline keeps up to 200
hunts in IndexedDB until it can send them, and signing out deletes them. The journal keeps the newest 20,000 hunts, each with up to 64 queries. It
stays in the catalog: state backups include it and canonical exports leave it out.
`tansu search-journal clear` deletes it.

## Reports to Stats

Server and browser [measurements](observability.md) leave the server for Stats. They hold
operation names, outcomes, error codes, and browser kinds from closed lists, a release,
random identifiers, and numbers. They never hold note text, titles, paths, note IDs, search
terms, URLs, error messages, stack traces, or images.

The browser never receives the Stats credential. It posts to an endpoint that needs a
session and a CSRF token like any other write, and that refuses a report with an unknown
name or field. An error is sent as its kind and as the position in a built file, with the
file's name hashed to a number. Tests put private text into every place a report could
take it from and check that none arrives: `tests/telemetry.rs`,
`web/ts/telemetry/telemetry.test.ts`, and the browser end-to-end suite.

## Enrollment and sessions

The first credential requires a random, expiring enrollment capability. The
server stores only its hash. Finishing an enrollment attempt consumes the
capability even when verification fails. Issue a new one before retrying.
Later registrations require a recently verified owner session. Session tokens
are random opaque values stored as hashes. The `__Host-tansu_session` cookie is
HttpOnly, Secure, and SameSite=Strict. The session-bound CSRF cookie is Secure,
SameSite=Strict, scoped to `/`, and readable by same-origin JavaScript. Logout
revokes the session and closes its event streams; sessions and streams stop at
expiry.

## Auth data

Auth state is private, owner-only data outside search indexes and caches. On
supported macOS and Linux targets, the server and local auth commands hold an
exclusive OS file lock in the auth state directory. Stop the server before
enrollment, backup, or restore.

Backup uses SQLite's online backup API, verifies integrity, stages a mode-0600
file, and refuses to replace an existing path. Restore rejects symlinks and
non-regular files and validates the backup before changing the live database.
It checkpoints the WAL, rejects symlinked WAL and SHM sidecars, and removes
regular sidecars before replacement. Restore preserves credentials and their
origin/RP binding while clearing sessions, enrollment capabilities, and pending
ceremonies.

Auth backups contain public credential records, not authenticator private keys.
They do not contain vault notes, app history, or search indexes. Protect backup
files as private credentials. See [Deployment](deployment.md) for recovery.
