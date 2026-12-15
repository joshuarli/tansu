# Product scope

## Rejected features

Each tenant belongs to one person. Sharing, teams, and multi-member tenants are
rejected permanently. Tansu is for personal notes.

Generated summaries, vault chat, and synthesized answers are rejected. Models
may only enrich saved items and interpret queries, and every clue or result
they produce shows its source material. Tansu ships no model yet. The
[roadmap](roadmap.md) plans enrichment in phase 5.

Automatic related-note recommendations are rejected, even if implemented
without AI. These features make the app infer what matters to the user through
behavior that is difficult to predict. Phase 7 of the roadmap revisits whether
the recall screen may show candidates before you type a query.

## Local tag suggestions

Tag suggestions help with manual tagging. They use existing tags from the active
vault and require the user to choose each tag. They use no AI and never apply
tags automatically.

Click **Suggest tags** to view the current tags and search using up to four terms
from the current note's title and text. Frontmatter is excluded. The search checks
up to ten results per term. Suggestions rank existing tags by the number of
distinct matching notes that use them, excluding the current note and its existing tags. Each suggestion
links to its supporting notes. The panel shows at most five suggestions.

Applying a tag is an undoable editor change that follows the normal checkpoint
and save path. Suggestions are discarded when the note changes or another note
or vault opens. Search failures leave the note unchanged and allow another
request. This lexical approach can miss useful tags; it makes no claim to infer
the meaning of a note.

Current tags come from the editor source, including unsaved changes and restored
checkpoints.
