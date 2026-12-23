import { Schema } from "effect";

// The parsed-page fields mirror the narrow JSON returned by defuddle-wasm,
// Not the Rust DefuddleResult type.
export const LoupeParsedPageSchema = Schema.Struct({
  content: Schema.String,
  content_markdown: Schema.NullOr(Schema.String),
  title: Schema.String,
  author: Schema.String,
  description: Schema.String,
  published: Schema.String,
  site: Schema.String,
  domain: Schema.String,
  extractor_type: Schema.NullOr(Schema.String),
});

export type LoupeParsedPage = Schema.Schema.Type<typeof LoupeParsedPageSchema>;
