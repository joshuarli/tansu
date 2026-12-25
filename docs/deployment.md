# Deployment

Run one Tansu server per vault root. A server that cannot acquire a vault's
ownership lock lists that vault as degraded and continues serving other vaults.

Tansu binds to `127.0.0.1` on port `3000` by default. Without authentication
settings, the server uses loopback mode and passkey routes are disabled. Keep
the default for local use.

## Serve privately over Tailscale

[Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) gives
tailnet devices HTTPS access to the loopback server. Configure HTTPS for your
tailnet, then set the browser URL as the authenticated origin:

Set authentication in the setup page or with
`tansu config init --vault Notes /path/to/notes --auth https://laptop.example-tailnet.ts.net laptop.example-tailnet.ts.net Tansu`.

Use the exact tailnet HTTPS hostname shown by Tailscale for
`external_origin`. The RP ID must match that hostname or be one of its parent
domains. See [Configuration](configuration.md) for the full path and validation
rules.

Start Tansu, then publish its local port to your tailnet:

```sh
tansu
tailscale serve --bg 3000
tailscale serve status
```

Open the HTTPS URL shown by `tailscale serve status`. Tailscale Serve restricts
access to your tailnet and its access controls. Do not run `tailscale funnel`;
Funnel exposes the service to the public internet. Tailscale identity headers
do not replace Tansu passkey authentication.

## Deploy to a remote host

Deploy through IaC from the `iac` checkout. This repository builds the static
release binary (`make build-linux-musl-x86_64`) and owns the portable app
contract shipped inside the artifact: `tansu`, `deploy/http-redirect.py`, and
the OpenRC templates in `deploy/openrc/`. IaC owns the desired state, the
release selection, and every lifecycle operation:

```sh
make release
../iac/bin/iac deploy tansu-dev --artifact "$PWD/.work/release/tansu-dev"
../iac/bin/iac deploy tansu --artifact "$PWD/.work/release/tansu" --yes
../iac/bin/iac rollback tansu --yes
```

`make release` builds the binary from a committed tree and runs
`iac package`, which writes the archive and `artifact.json` for the `tansu`
and `tansu-dev` workloads under `.work/release/`; set `IAC_ROOT` when the iac checkout is not `../iac`.
The workload records in iac (`inventory/workloads/tansu.toml` and
`tansu-dev.toml`) hold the host, the OpenRC files, the readiness probe and the state backup. On Apple
Silicon, build against an x86_64 Docker host (`DOCKER_HOST=ssh://threadripper
make release`); the fleet Alpine image's `wget` stops under amd64 emulation.

IaC deploys to `threadripper` from `threadripper` itself, so copy the artifact to
that host and run `bin/iac` in its `iac` checkout.

### Test a release without login

`tansu-dev` runs the same binary as a second service with its own account,
release tree, state in `/var/lib/tansu-dev`, and a vault named `Dev`. It has no
authentication settings, so it listens on loopback, answers loopback host names
only, and has no ingress route. Anyone with a shell on the host can use it, so
keep real notes out of it. Reach it through SSH:

```sh
ssh -L 3011:127.0.0.1:3011 threadripper
```

Then open `http://127.0.0.1:3011`. Deploy there first when a release changes the
schema.

### Host layout

There are no `make deploy` targets and no host or Stats knobs in this
repository's Makefile. The old `deploy/deploy.sh`, `deploy/deploy-state.sh`,
`deploy/install.sh`, and their check harnesses are deleted.

The target host must run Alpine with OpenRC (`/sbin/openrc`, `rc-service`,
`rc-update`), Tailscale, and Python 3. The deployment uses OpenRC only; it
does not write systemd units.

The layout is:

- `/opt/tansu/releases/<release>/tansu` and `http-redirect.py` are immutable.
- `/opt/tansu/current` is a symlink to the active release.
- `/etc/init.d/tansu`, `/etc/init.d/tansu-http-redirect`, `/etc/conf.d/tansu`,
  and `/etc/conf.d/tansu-http-redirect` are the OpenRC service files from
  `deploy/openrc/`. Both run under `supervise-daemon` as `tansu:tansu`.
- `/var/lib/tansu` keeps the config, data, and vault.

The app listens on 3001 and the redirect on 3002. By default Tailscale Serve
maps HTTPS 443 to 3001 and HTTP 3000 to 3002, and `http://<host>:3000`
redirects to the tailnet HTTPS origin. To serve a custom hostname instead,
the redirect origin is committed IaC config (`TANSU_REDIRECT_ORIGIN`).
The shared tailnet ingress in `stuff/deploy/openorange` serves
`tansu.17166969.xyz` from a DNS-only record to the Tailscale address, with
ACME certificates, and proxies to `127.0.0.1:3001` with the Host unchanged;
only tailnet devices reach it. The Cloudflare Tunnel that served it publicly
was retired on 2026-11-14.
The RP ID must be exactly the public hostname, so changing it clears existing
passkeys; back up the auth database first.

Validation runs entirely before the first write. A second deploy of the same
release with the same bytes and config writes nothing and restarts neither
service. A retained release whose installed bytes do not match the selected
descriptor is reinstalled and restarted, and the result is reported as
`deployed` rather than `no-op`. The five newest releases are retained and
older ones are pruned after an upgrade.

`bin/iac status` shows the ledger and receipts. Deployment waits for the new
release's health response after installation. A failed health check rolls
back to the previous retained release and restores the prior config, then
re-probes; a rollback failure is reported on its own as `rollback-failed`.
A deploy replaces only the release directory and the OpenRC/conf files. It
never replaces `/var/lib/tansu` (settings, data, vault, auth state), the
host's Tailscale identity, or the Stats agent installation. A rollback
reuses the retained release and the existing data; it does not downgrade the
data schema. See [Roll back a release](#roll-back-a-release).

The server's readiness URL is `GET /api/v2/health`; it reports the active
release. A failed validation leaves the previous release and data untouched.

### Report deployments to Stats

Tansu follows the
[Stats integration contract](https://github.com/joshuarli/stats/blob/master/docs/integration.md).
Install the Stats agent once per host for host metrics, separately from Tansu.
Keep its token out of the Tansu release. Tansu reports application events with
its own ingest token.

Register the host and `tansu` service once from a Stats checkout. `HOST_ID` is
the host that runs Tansu and the agent, and the credential file is mode 0600:

```sh
pnpm --dir cloudflare -s statsctl service create \
  --name tansu \
  --host HOST_ID \
  --unit tansu \
  --health-url "https://tansu.17166969.xyz/healthz" \
  --credential-file .work/credentials/tansu.json
```

IaC syncs a pending marker before installing and records a marker after a
genuine activation. Repeating an already recorded release publishes nothing.
If the marker POST fails, the receipt keeps the marker pending and the next
deploy retries it with the same id; a marker is reported recorded only after
Stats accepts it. A rollback records the rollback as a new activation.
Receipts live in the IaC state directory; `bin/iac status` prints them.

The credential file from `statsctl service create` is JSON with `deployToken`,
`ingestToken`, and `hostIds`. Keep it mode 0600. IaC uses
`deployToken` only for the marker; the OpenRC unit receives `ingestToken` from
`/etc/tansu/stats.env` and never reads the credential file. Rotating the deploy
token does not change telemetry, and rotating the ingest token requires
reinstalling or rewriting `stats.env`.

Tansu reports application telemetry when `TANSU_STATS_ENDPOINT` and
`TANSU_STATS_TOKEN` are present. The endpoint is the Stats origin, the token is
the service's `ingestToken` from the credential file, and
`TANSU_STATS_SERVICE` defaults to `tansu`. The OpenRC unit sets `TANSU_RELEASE`
from the active release, which matches the marker version. The producer is
bounded and asynchronous: a save never waits for Stats, and an unreachable
endpoint drops events within the queue limit. Every answered API request is one event,
including those refused before they reach a vault, and a failed one carries its error code
but no message, query, or note text. List failures with
`statsctl observe application --service tansu --window 1h --by operation --outcome failed`.
The server also passes on what browsers measured; [Observability](observability.md)
describes that and the daily report. `make release` builds the revision into the web app,
which reports nothing without one. The installer owns
`/etc/conf.d/tansu`, so keep the ingest token in a root-owned, `tansu`-readable
file and source it from the unit rather than putting it in that file.

### When Stats is unavailable

A note save, search, or health check still succeeds when Stats is down. The
producer drops events once its bounded queue is full; the drop count is exposed
through the Tansu telemetry state and is not an application failure. A deploy
whose marker POST fails exits nonzero with the marker still pending:
`bin/iac status` shows it, and the next deploy retries the same marker id
after Stats returns. Do not invent a new marker id for a retry. If telemetry is
not configured, the producer is a no-op and no network request is made.

The deployment initializes SQLite settings for an empty `Personal` vault. Enroll
the first passkey before editing notes. Stop the service, issue a one-time
capability, then start the service again:

```sh
ssh user@host 'rc-service tansu stop'
ssh user@host 'su -s /bin/sh tansu -c "env HOME=/var/lib/tansu XDG_CONFIG_HOME=/var/lib/tansu/config XDG_DATA_HOME=/var/lib/tansu/data /opt/tansu/current/tansu auth enroll"'
ssh user@host 'rc-service tansu start'
```

Enter the printed capability at the authenticated HTTPS URL and complete
passkey registration. The capability expires after ten minutes.

## Enroll and recover passkeys

Stop the server before running local auth commands. The exclusive auth-state
lock rejects these commands while the server is running.

1. Run `tansu auth enroll` and keep the printed capability private. It expires
   after ten minutes and can enroll only the first credential.
2. Start Tansu and open its configured HTTPS origin in a browser.
3. Complete the first passkey registration with the capability.
4. Add a second passkey from a recently verified owner session. Keep access to
   both authenticators or to their credential manager's recovery process.

Back up the server's auth database while the server is stopped:

```sh
tansu auth backup "$HOME/tansu-auth-backup.db"
```

Restore it with `tansu auth restore PATH`. Keep `external_origin` and `rp_id`
set to the values used when you created the backup. Tansu clears credentials
when either value changes. Restore clears sessions, enrollment capabilities,
and unfinished ceremonies. The backup contains the
server's public credential records, not authenticator private keys. If every
registered authenticator is lost, an auth database backup alone cannot restore
login access.

Backup and restore verify the database with `PRAGMA quick_check`, which a
SQLite build compiled with `SQLITE_OMIT_INTEGRITY_CHECK` does not provide.
Check the shipped SQLite build and binary before a release:

```sh
make test-sqlite-static
make build-linux-musl-x86_64
make auth-recovery-drill
```

`make test-sqlite-static` builds the static SQLite archive from
`scripts/build-sqlite-static.sh`, which downloads the SQLite source, and runs
the auth tests linked against it. `make auth-recovery-drill` runs
`scripts/auth-recovery-drill.sh` against the binary at `AUTH_DRILL_BIN`, which
defaults to the x86_64 musl artifact. The drill uses a scratch config, data, and
vault under `.work/tmp/auth-recovery-drill`. It enrolls, backs up, restores,
backs up the restored database, and confirms that restore rejects a corrupt
backup. The binary must run on the host, so run the drill on Linux for the musl
artifact.

On 2026-10-23, `make test-sqlite-static` passed all 33 auth tests on macOS
arm64 with the downloaded SQLite 3.54.0 archive. `make build-linux-musl-x86_64`
produced the static release binary. The recovery drill passed against that
binary in an x86_64 Linux Alpine container, including corrupt-backup rejection.
Run the drill in a container on macOS:

```sh
docker run --rm --platform linux/amd64 -v "$PWD:/work" -w /work alpine:edge \
  sh scripts/auth-recovery-drill.sh /work/.work/dist/x86_64-unknown-linux-musl/tansu
```

## Connect an extension or an agent

Each client gets its own token, so you can revoke one without touching the others.
Run the command on the server host as the user that runs Tansu. The server can
keep running, but it must have started once on the current release:

```sh
tansu client add extension --scopes save,import
tansu client add agent --scopes save,read
```

The command prints the token once. With several vaults, add `--in-vault NAME`.
`tansu client list` shows every client without its token, and
`tansu client revoke CLIENT_ID` stops one at once. The
[client API](api.md#client-api) lists what each scope allows.

Point an MCP client that can send headers at
`https://HOST/api/v2/client/mcp` with `Authorization: Bearer TOKEN`. The client must
be able to reach the server, so a server that is only on your tailnet works with
agents on your devices and not with hosted ones such as ChatGPT. Tansu does not
support OAuth sign-in for MCP.

### Save links from an iPhone

An iOS Shortcut can save a link from the share sheet. The phone must be able to reach
the server, for example over your tailnet.

1. Create a token that can only save links: `tansu client add iphone --scopes save`.
2. In Shortcuts, create a shortcut, turn on "Show in Share Sheet", and accept URLs.
3. Add "Get Contents of URL" with `https://HOST/api/v2/client/imports`, method `POST`,
   a header `Authorization` with the value `Bearer TOKEN`, and a JSON body with one text
   field, `url`, set to the shortcut input.

The link becomes a note the next time a browser with the extension is open.

## Record the search journal

The search journal records your searches and the notes you open from them, so ranking
changes can be measured against real use. It is off by default. Run these commands on
the server host as the user that runs Tansu:

```sh
tansu search-journal on
tansu search-journal export > hunts.jsonl
tansu search-journal clear
tansu search-journal off
```

`export` prints one JSON object per search. Turning the journal off keeps what it
already recorded. With several vaults, add `--in-vault NAME`.
See [what the journal stores](security.md#search-journal).

## Back up and restore Tansu state

Stop Tansu and other vault writers before copying state. Back up these items
together from one quiescent point:

- Every configured vault, including Markdown files and `z-images/` assets.
- The settings database at `$XDG_CONFIG_HOME/tansu/settings.sqlite3`, or
  `$HOME/.config/tansu/settings.sqlite3` when `XDG_CONFIG_HOME` is unset.
- The full `tansu/` directory in `XDG_DATA_HOME`, or
  `$HOME/.local/share/tansu/` when `XDG_DATA_HOME` is unset.
- The browser profile if you need its IndexedDB workspace, draft records, and edits that
  have not reached the server.

The tenant directory is canonical: it holds catalogs, revision snapshots,
conflict drafts, content-addressed blobs, auth state, and search indexes.
Vault Markdown and `z-images/` files are materialized mirrors that Tansu can
rewrite from the catalog. Back up the full `tansu/` data directory and the
settings database from the same quiescent point; vault mirrors are a
convenience copy, not a second source of truth. Browser IndexedDB is separate
from server state, is not encrypted by Tansu, and is not included in a server
backup. Browser storage can be cleared or evicted, and a journal checkpoint may
not include the most recent keystrokes.

If you lose a search index, restart Tansu so startup can rebuild it. Do not
delete the catalog or revision data to rebuild search. Those files hold durable
identity and recovery state.

### Back up with iac

`iac backup tansu` stops the services, copies the state, and starts them again. Before it
accepts the copy, it restores the copy to a scratch directory, opens it with the running
release, and compares its canonical export with one from the live state. A copy that
differs is refused. The newest 14 backups are kept.

```sh
../iac/bin/iac backup tansu --yes
../iac/bin/iac status tansu
```

The operator's crontab on the controller runs this every night at 11:00 UTC, which stops
Tansu for a few seconds. A failed run sends no alert. It shows in
`~/.local/state/iac/scheduled/tansu-backup.log` and as an old backup time in
`iac status tansu`.

The comparison covers notes, history, conflict drafts, assets, and settings. The backup
also holds passkeys, client tokens, and import records, which are not compared. Backups
are stored on the same disk as the live state, so they do not survive losing that disk.

## Roll back

### Roll back a release

`iac status tansu` lists the verified retained releases; roll back to the
previous one or name another:

```sh
../iac/bin/iac status tansu
../iac/bin/iac rollback tansu --yes
../iac/bin/iac rollback tansu <release> --yes
```

The rollback does not build or upload. It re-verifies the retained release
against the digests recorded when it was installed, switches
`/opt/tansu/current` to it atomically, restores that release's config,
restarts both OpenRC services and probes for the release.
The release that was active is retained, so a second rollback can return to it.

A rollback runs the older binary against the current data. Tansu applies pending
catalog migrations when it starts. There are no down migrations, and a release
refuses a catalog whose schema is newer than it supports. The files in
`src/migrations/` show whether a release changes the schema. Before you deploy one
that does, back up the data. To roll back past it, restore that backup too.
Releases before migrations existed do not check the schema and can open a newer
catalog.

To be able to roll back a web app change without a backup, deploy a release that has the
new schema but not the web app change first. It becomes the release to roll back to.

Do not clear the site's data in the browser when you roll back. Workspaces and drafts
work in both releases. Releases from before the offline copy ignore it, so changes that
have not reached the server stay in the browser and are not shown. They are sent when a
release with the offline copy runs again.

### Restore from a backup

Stop the server and restore the matching settings, vaults, and app data as
described in [Back up and restore Tansu state](#back-up-and-restore-tansu-state).
Copy the files into place while the server is stopped. When it starts on a database
file that was replaced, Tansu begins a new vault epoch, which tells clients that
history changed.

A restore that puts the old contents back in the same file, such as reverting a
volume snapshot, can go unnoticed. So can any restore on a filesystem that does not
record when a file was created, because Linux reuses inode numbers. After such a
restore, run this before you start the server:

```sh
tansu vault new-epoch
```

With several vaults, add `--in-vault NAME` and run it for each restored vault.

The server cannot recover edits made after the backup unless another copy or
browser-local draft still contains them. The web app sends back the versions it kept
through the [recover route](api.md#recovery-after-a-restore) when it next connects.
A recovered note has its text, path, and ID, but not its import source or any image
uploaded after the backup.
