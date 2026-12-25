# TNS-146: Starting with an empty or missing vault root

Status: draft

## Summary

When a vault has notes in its catalog and its directory holds no Markdown file at startup,
Tansu opens the vault as degraded and changes nothing. The owner says whether the files were
deleted on purpose or the directory is wrong.

## Motivation

The catalog is canonical and the Markdown files are a mirror of it, yet startup treats the
mirror as the authority on deletion. A disk that is not mounted, a moved directory, or a
restore of app data without the vault all look the same as deleting every file. Startup even
creates the missing directory first. Every note becomes a tombstone, clients receive the
deletions, and files that come back later are new notes without their old identity or history
links.

Deleting single files outside Tansu is supported and must keep working.

## Design

1. Startup creates a vault root only when the vault has no catalog yet.
2. For a vault with a catalog, a missing root opens the vault as degraded, as a root that
   cannot be read does now.
3. When the walk finds no Markdown file and the catalog has at least one live note,
   reconciliation stops before it changes a row, and the vault opens as degraded with a reason
   that names the directory and the number of notes.
4. The owner resolves it with a stopped server: mount or restore the directory and start again,
   or run one of two commands. One writes every live note from its snapshot. The other accepts
   the deletion.

A degraded vault is already listed, reported by `/healthz`, and kept apart from other vaults,
so the guard needs no new state.

## Alternatives considered

- **Always write missing files back from the catalog.** This matches a canonical catalog, but
  deleting a file outside Tansu would no longer delete the note.
- **Stop at a share of missing files, such as half.** This also catches a partly restored
  directory. It needs a threshold that is wrong for small vaults, and a large cleanup outside
  Tansu would trip it.
- **Keep the behavior and warn in the deployment guide.** The guide now warns. A mount that
  fails at boot gives nobody the chance to read it.

## Open questions

1. Should the guard act only on an empty walk, or also when most files are missing?
   Recommendation: only on an empty walk. It has no threshold and covers the mount, move, and
   restore cases.
2. Which way out should exist first? Options: rewrite the files from the catalog, accept the
   deletion, or both. Recommendation: rewriting first. An owner who does want to delete
   everything can remove the vault from the settings.

## Decision

Open.
