# Loupe

Loupe is a Chromium Manifest V3 reader extension. Its toolbar button opens a
reader overlay on the current page. The content script sends page HTML and URL
to the service worker, which runs the `defuddle-rs` WebAssembly parser. The
reader renders extracted HTML in a Shadow DOM and keeps it only while the page
URL is unchanged.

Readers can choose an extractor, copy HTML or Markdown with YAML frontmatter,
or open Markdown in Obsidian. The Obsidian action copies Markdown before opening
its URI. Date-only publication metadata keeps its calendar day.

Loupe does not send pages to Tansu. The Tansu feature of `extension-suite`, in
`joshuarli/extensions`, saves them through the [client API](api.md#client-api).

## Permissions and implementation

Loupe reads only the tab whose toolbar button you press (`activeTab`). It has no
host permissions and stores nothing.

The service worker is an ES module. Chrome injects the on-demand content script
as a classic IIFE.

WASM source selection, the pinned auto-fetch fallback, and tool prerequisites
are in [Development](development.md#loupe). The [reader fixture
builder](../scripts/build-reader-sample-fixture.mjs) regenerates its tracked
fixture from source HTML.

Build and test commands are in [Development](development.md#loupe) and
[Testing](testing.md).
