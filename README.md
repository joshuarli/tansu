# Tansu

Tansu is a local Markdown note app. It keeps notes and their history in its own
catalog and mirrors each note as an ordinary Markdown file in a configured vault.
See [Configuration](docs/configuration.md) for storage paths.

## Get Tansu

Standalone binaries, when available, are listed on the
[GitHub releases page](https://github.com/joshuarli/tansu/releases). Put the
`tansu` binary on your `PATH`.

Supported targets are Apple-silicon macOS and musl Linux (x86_64 and ARM64).
Windows is not supported.

## Run Tansu

Create a vault directory, run Tansu, and open the first-run setup page:

```sh
mkdir -p "$HOME/Documents/Notes"
tansu
```

Add `$HOME/Documents/Notes` in the setup page. The server listens on loopback;
use
[Deployment](docs/deployment.md) for remote access. The same guide covers the
OpenRC deploy and rollback lifecycle, Stats deployment markers, application
telemetry, and the credential files each uses.

Read [Migration](docs/migration.md) before opening an existing vault.

## Help and license

See [Configuration](docs/configuration.md) for vault setup. This checkout does
not specify a software license.

Run `tansu --help` for the complete command reference and examples. Running `tansu` without arguments starts the server on port 3000; `--port PORT` selects another port.

For `auth backup` and `auth restore`, `-h` and `--help` display help. Prefix a file named `-h` or `--help` with `./` to use it as the backup path.
