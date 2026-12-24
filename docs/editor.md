# Markdown editor

`web/ts/editor/codemirror-adapter.ts` defines Tansu's CodeMirror adapter. The
editor source is the full Markdown document, including frontmatter, with LF
line endings. CodeMirror owns that source; the rendered DOM is never saved.

## Sessions and source

The mounted editor view keeps a separate state and undo history for each open
note. Selection, mode, and scroll state belong to the session. Document edits
make it dirty; selection and mode changes do not. The app marks a session saved
only when the saved revision is still current. Clean reloads replace the state
and clear its undo history; dirty sessions are not replaced.

### Two versions

When a save conflicts, the document holds the text that was set aside, and
`EditorHandle.showVersions` doubles only the lines where the note's own text
differs. Each pair hides its lines in the document and offers "In the note now",
the text that was set aside, or both. A choice is one undoable edit, and "Undo"
under the lines takes it back until the next edit. A table is chosen whole, since
it is drawn as one block. Frontmatter is one choice without "both". Lines that
differ only in blank space are not asked about.

Text around a pair stays editable. Typing that would reach into the hidden lines,
or join another line onto them, is refused. The document, not the pair, is what
`getSnapshot` returns, so an unfinished choice keeps the text that was set aside.

After the last choice the editor calls `onVersionsSettled`, and the app saves
against the latest canonical revision, source hash, and disk hash. Until then
nothing is saved, and edits checkpoint the source and selection. If the note
changes first, the pairs are made again from its new text. If it changes during
the save, the app keeps the local draft and opens a new conflict. An accepted
save that is still being materialized remains pending with its checkpoint until
the canonical note confirms it. An edit made during the save stays, and is saved
next. The server keeps the version that was not chosen.

Source mode shows Markdown source in the same editor. Live mode renders Markdown
decorations without changing source. Frontmatter stays folded and manual editor
transactions cannot create or edit it in either mode. `EditorHandle.addTag`
provides the explicit app operation for tag changes. It preserves the body and
unrelated frontmatter, records one undoable user edit, and refuses malformed or
unsupported tag forms with an unavailable result. The operation returns a promise
and refuses the edit if its note changes while tag support loads. `readNoteTags`
reads the V1 frontmatter tag forms used by the app. The adapter does not render
tags, and the UI does not display frontmatter-derived tags. Tansu preserves
frontmatter in the Markdown source and still reads tags from it.

Click the note title to edit its name in place. Leaving the field attempts the
rename; failures show a notification and restore the prior name. Successful
renames update the tab and briefly flash the title green.
For a new note, Enter submits the title and creates the note.

Clicking rendered Markdown link text opens the destination in a new tab without
moving the editor cursor into the link. Shift-click selects the visible link
label without opening it or selecting the destination URL.

Read-only sessions reject every document-changing transaction, including
extension-dispatched changes, while allowing selection changes. Editor controls
also check the read-only state before dispatching edits.

## Markdown behavior

The live editor reveals Markdown syntax on the active line. It supports a
selection toolbar and a `/` block menu for headings, lists, quotes, callouts,
code blocks, tables, and dividers. Dividers use `***` so a divider at the start
of a document cannot be read as an opening frontmatter delimiter. Moving a
top-level block rewrites its full source span as one undoable edit; frontmatter
cannot be moved, and an edit during a drag cancels it. Block discovery uses
the complete parse tree, parsing past the initial viewport when needed.

Inline preview caches decoration-relevant syntax nodes for the current parse
tree. Selection changes reuse that list while recalculating active-line and link
visibility. Document edits and parser growth build a new list.

Wiki links resolve against notes in the active vault. `/` starts at the vault
root; `./` and `../` resolve from the current note's directory. A bare basename
resolves only when it matches one note. Ambiguous links remain unresolved.
Renaming a note preserves its `noteId` and does not rewrite Markdown links that
mention its old path. Server-side previews are described in
[API previews](api.md#previews).

When configured with `loadNotePreview`, hovering a resolved wiki link loads a
preview. Leaving the link aborts a pending load. Unresolved links and failed
loads show no preview. The adapter receives a callback and does not import app
code.

Wiki images use `![[name]]` or `![[name|width]]`. Local Markdown images can be
resized and are rewritten as wiki-image syntax; remote HTTP images cannot be
resized. A resize preview does not change source until release, which writes
one undoable edit. Cancellation leaves source unchanged.

The app enables wiki links with `wikiLinks`. `resolveAssetUrl` enables wiki
image rendering and resolves local Markdown image paths. Updating the resolver
refreshes both image types. Without a resolver, wiki image syntax remains source
and standard Markdown image URLs pass through unchanged. Live callouts use
default icons. `calloutIcons` overrides individual types.

The app looks for an image named without a folder, such as `![[photo.webp]]`, in
`z-images/`.

The app uses `EditorHandle.visibleWikiImageNames()` to prefetch wiki images in
the current viewport before other note images. It reads positions from the
document, so it can choose images before their widgets render.

Image paste keeps WebP clipboard bytes and converts other image files to WebP
using the configured quality. It previews the image immediately and passes an
abort signal to the upload callback. Returned Markdown is inserted only into
the captured session while its source revision remains current. Edits, reloads,
read-only changes, and editor disposal invalidate the upload. The preview URL
is revoked when the operation ends or the editor is disposed.

Copy and cut use selected source ranges. Plain text paste goes through
CodeMirror. Rich HTML paste passes through `sanitizeHtmlToMarkdown`, which
removes active elements, event attributes, and unsafe URLs before conversion.

Callouts use `> [!type] Title`; malformed headers remain authored Markdown.
Margin notes use a footnote reference and a matching top-level definition on
one line. Duplicate labels and references inside code or frontmatter remain
unchanged. A bare HTTP(S) URL renders as a card in live mode without adding a
marker to the source. Find highlights literal text without changing selection
or undo history. The outline reads headings from the Markdown syntax tree.

## Source and tests

The editor boundary owns Markdown rendering, selection, source mode, undo,
formatting, paste handling, and editor extensions. The app owns tabs, each
tab's editor session and view, and the shared asset URL cache. For saved notes,
the per-note controller issues identity-bound load, retry, reconciliation,
rename, and image-fetch tasks and accepts their completions for the issuing
session. Local-draft image requests remain app-scoped until the draft has a
durable note identity. Focused editor tests live under `web/ts/editor/tests/`
and run with `pnpm run test -- web/ts/editor/tests`. Integrated browser
measurements run with `make bench` and `make bench-full`.

Vendored editor code and licenses live under `web/ts/editor/vendor/`. Read the
upstream and license files there before changing a vendored dependency.
