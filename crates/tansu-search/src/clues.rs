use std::collections::{HashMap, HashSet};
use std::ops::Range;

use tantivy::collector::TopDocs;
use tantivy::query::TermQuery;
use tantivy::schema::IndexRecordOption;
use tantivy::{Searcher, SearcherGeneration, TantivyDocument, Term};

use crate::error::SearchError;
use crate::index::IndexManager;
use crate::schema::doc_text;
use crate::search::{MIN_STEM_BYTES, rarity, stem, tokenize_query_text, utf16_range};
use crate::types::{NoteRange, SearchResult};

pub(crate) const POOL: usize = 50;
const MAX_READ_BYTES: usize = 64 * 1024;
const SHARED_WORDS: usize = 8;
const LIKENESS_WEIGHT: f32 = 0.7;
const REPEAT_PENALTY: f32 = 0.5;
const HUB_PENALTY: f32 = 0.5;
const HUB_LINKS: usize = 5;
const MIN_PHRASE_BYTES: usize = 24;
const MAX_PHRASE_BYTES: usize = 160;
const MAX_WORD_BYTES: usize = 24;
const MAX_FIELD_NAME_BYTES: usize = 24;
const DESCRIBED_WEIGHT: f32 = 2.0;
const SUGGESTED_WORDS: usize = 6;
const MIN_SUGGESTED_CHARS: usize = 4;
const MAX_SUGGESTED_SHARE: f32 = 0.6;
const SUGGESTED_RARITY_POWER: f32 = 1.6;
const ALIKE_PREFIX_CHARS: usize = 5;
/// Words that say nothing about a note's subject, so they are never suggested.
const EVERYDAY_WORDS: &str = "able about above actually after again against almost already also although always \
    another anything around away back because become been before being below best better between both bring call came \
    cannot come comes could days different does doing done down during each either else enough especially even ever \
    every everything example feel find first five found four from full gave gets getting give given goes going gone \
    good great half have having help here high however http https idea inside instead into itself just keep kept kind \
    know known large last later least left less like likely line link list little long look looking lots made main \
    make makes making many maybe mean means might more most much must near need needs never next nice none nothing \
    often once only onto open other others over part people perhaps place please point possible pretty probably quite \
    rather really right said same seem seen several should show shows side simply since slightly small some someone \
    something sometimes soon start still such sure take taken takes tell than that their them then there these they \
    thing things think this those though three through time times today together took toward tried turn type under \
    until upon used useful uses using usually very want wants ways week well went were what when where whether which \
    while whole will with within without work works would year years your yourself";

/// A note offered during a hunt, with what makes it recognizable.
#[derive(Debug, Clone, PartialEq)]
pub struct Clue {
    pub note_id: String,
    pub title: String,
    pub path: String,
    /// The note's own most distinctive sentence, one with the words of the
    /// fragments when there is one, as plain text: markup removed, and cut
    /// between words with an ellipsis when it is long.
    pub phrase: Option<Passage>,
    /// The first image embedded in the note, as the note names it.
    pub image: Option<Passage>,
    /// Distinctive words of the fragments that the note does not contain.
    pub missing: Vec<String>,
}

/// Something shown from a note, and where the note's content has it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Passage {
    pub text: String,
    pub range: NoteRange,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Clues {
    pub candidates: Vec<Clue>,
    /// Words that some matching notes have and others do not, so that adding one
    /// to the fragments narrows the hunt.
    pub words: Vec<String>,
    /// No note holds most of what the fragments describe.
    pub probably_absent: bool,
}

struct Document {
    note_id: String,
    title: String,
    path: String,
    content: String,
}

/// A distinctive word of the fragments.
struct Described {
    word: String,
    rarity: f32,
    may_continue: bool,
}

struct Reading {
    document: Document,
    weights: HashMap<String, f32>,
    length: f32,
}

/// Rarities of words the index holds, kept until the index changes. A word in no
/// note is not kept, so requests cannot grow this past the vault's vocabulary.
#[derive(Default)]
pub(crate) struct Rarities {
    generation: Option<SearcherGeneration>,
    words: HashMap<String, f32>,
}

pub(crate) struct Reader<'a> {
    index: &'a IndexManager,
    searcher: Searcher,
    rarities: &'a mut HashMap<String, f32>,
}

impl<'a> Reader<'a> {
    pub(crate) fn new(index: &'a IndexManager, rarities: &'a mut Rarities) -> Self {
        let searcher = index.reader().searcher();
        if rarities.generation.as_ref() != Some(searcher.generation()) {
            rarities.words.clear();
            rarities.generation = Some(searcher.generation().clone());
        }
        Self {
            index,
            searcher,
            rarities: &mut rarities.words,
        }
    }

    pub(crate) fn shared_words(&mut self, note_id: &str) -> Result<Option<String>, SearchError> {
        let Some(document) = self.document(note_id)? else {
            return Ok(None);
        };
        let reading = self.read(document)?;
        let mut words = reading.weights.into_iter().collect::<Vec<_>>();
        words.sort_by(|left, right| right.1.total_cmp(&left.1).then_with(|| left.0.cmp(&right.0)));
        words.truncate(SHARED_WORDS);
        Ok(Some(words.into_iter().map(|(word, _)| word).collect::<Vec<_>>().join(" ")))
    }

    pub(crate) fn choose(
        &mut self,
        fragments: &str,
        described: Vec<SearchResult>,
        alike: Vec<Vec<SearchResult>>,
        limit: usize,
    ) -> Result<Clues, SearchError> {
        let mut relevance = HashMap::new();
        add_relevance(&mut relevance, &described, 1.0);
        for hits in &alike {
            add_relevance(&mut relevance, hits, LIKENESS_WEIGHT / alike.len() as f32);
        }
        let highest = relevance.values().copied().fold(0.0, f32::max);
        let mut pool = Vec::new();
        for (note_id, score) in relevance {
            if let Some(document) = self.document(&note_id)? {
                let score = score / highest * (1.0 - HUB_PENALTY * link_share(&document.content));
                pool.push((document, score));
            }
        }
        pool.sort_by(|left, right| {
            right.1.total_cmp(&left.1).then_with(|| left.0.path.cmp(&right.0.path))
        });
        pool.truncate(POOL);
        let mut pool = pool
            .into_iter()
            .map(|(document, score)| Ok((self.read(document)?, score)))
            .collect::<Result<Vec<_>, SearchError>>()?;
        let wanted = self.distinctive_words(fragments)?;
        let total = wanted.iter().map(|described| described.rarity).sum::<f32>();
        let held = |reading: &Reading| {
            wanted
                .iter()
                .filter(|described| described.is_told_by(reading.weights.keys()))
                .map(|described| described.rarity)
                .sum::<f32>()
        };
        let probably_absent = alike.is_empty()
            && pool.iter().map(|(reading, _)| held(reading)).fold(0.0, f32::max) < total / 2.0;
        let words = self.narrowing_words(fragments, &pool)?;

        let mut chosen: Vec<Reading> = Vec::new();
        while chosen.len() < limit && !pool.is_empty() {
            let (next, _) = pool
                .iter()
                .enumerate()
                .map(|(index, (reading, score))| {
                    let repeat = chosen.iter().map(|other| reading.likeness(other)).fold(0.0, f32::max);
                    (index, score - REPEAT_PENALTY * repeat)
                })
                .max_by(|left, right| left.1.total_cmp(&right.1).then_with(|| right.0.cmp(&left.0)))
                .expect("the pool is not empty");
            chosen.push(pool.remove(next).0);
        }
        let mut candidates = Vec::with_capacity(chosen.len());
        for (index, reading) in chosen.iter().enumerate() {
            let others = chosen
                .iter()
                .enumerate()
                .filter(|(other, _)| *other != index)
                .map(|(_, reading)| reading)
                .collect::<Vec<_>>();
            candidates.push(Clue {
                note_id: reading.document.note_id.clone(),
                title: reading.document.title.clone(),
                path: reading.document.path.clone(),
                phrase: self.phrase(reading, &wanted, &others)?,
                image: first_image(&reading.document.content)
                    .map(|(name, range)| passage(&reading.document.content, name, range))
                    .transpose()?,
                missing: wanted
                    .iter()
                    .filter(|described| !described.is_told_by(reading.weights.keys()))
                    .map(|described| described.word.clone())
                    .collect(),
            });
        }
        Ok(Clues { candidates, words, probably_absent })
    }

    fn document(&self, note_id: &str) -> Result<Option<Document>, SearchError> {
        let fields = self.index.fields();
        let found = self.searcher.search(
            &TermQuery::new(
                Term::from_field_text(fields.note_id, note_id),
                IndexRecordOption::Basic,
            ),
            &TopDocs::with_limit(1).order_by_score(),
        )?;
        let Some((_, address)) = found.first() else {
            return Ok(None);
        };
        let document = self.searcher.doc::<TantivyDocument>(*address)?;
        let mut content = doc_text(&document, fields.content);
        content.truncate(content.floor_char_boundary(MAX_READ_BYTES));
        Ok(Some(Document {
            note_id: note_id.to_owned(),
            title: doc_text(&document, fields.title),
            path: doc_text(&document, fields.path),
            content,
        }))
    }

    fn read(&mut self, document: Document) -> Result<Reading, SearchError> {
        let mut counts: HashMap<String, f32> = HashMap::new();
        for (_, word) in tokenize_query_text(&document.content) {
            *counts.entry(word).or_default() += 1.0;
        }
        for (_, word) in tokenize_query_text(&document.title) {
            *counts.entry(word).or_default() += 3.0;
        }
        let mut weights = HashMap::with_capacity(counts.len());
        for (word, count) in counts {
            if word.len() <= MAX_WORD_BYTES {
                let weight = (1.0 + count.ln()) * self.rarity(&word)?;
                weights.insert(word, weight);
            }
        }
        let length = weights.values().map(|weight| weight * weight).sum::<f32>().sqrt();
        Ok(Reading { document, weights, length })
    }

    fn rarity(&mut self, word: &str) -> Result<f32, SearchError> {
        if let Some(rarity) = self.rarities.get(word) {
            return Ok(*rarity);
        }
        let mut frequency = 0;
        for (_, field) in self.index.fields().text_fields() {
            frequency = frequency.max(self.searcher.doc_freq(&Term::from_field_text(field, word))?);
        }
        let rarity = rarity(self.searcher.num_docs(), frequency);
        if frequency > 0 {
            self.rarities.insert(word.to_owned(), rarity);
        }
        Ok(rarity)
    }

    fn distinctive_words(&mut self, text: &str) -> Result<Vec<Described>, SearchError> {
        let mut seen = HashSet::new();
        let mut words = Vec::new();
        let tokens = tokenize_query_text(text);
        let last = tokens.len().saturating_sub(1);
        for (index, (_, word)) in tokens.into_iter().enumerate() {
            if seen.insert(word.clone()) {
                let rarity = self.rarity(&word)?;
                words.push(Described {
                    word,
                    rarity,
                    may_continue: index == last,
                });
            }
        }
        let rarest = words.iter().map(|described| described.rarity).fold(0.0, f32::max);
        words.retain(|described| described.rarity >= rarest / 2.0);
        Ok(words)
    }

    fn narrowing_words(&mut self, fragments: &str, pool: &[(Reading, f32)]) -> Result<Vec<String>, SearchError> {
        let typed = tokenize_query_text(fragments)
            .into_iter()
            .map(|(_, word)| word)
            .collect::<Vec<_>>();
        let mut holders: HashMap<String, HashSet<usize>> = HashMap::new();
        for (index, (reading, _)) in pool.iter().enumerate() {
            let prose = lines(&reading.document.content).map(|line| plain(&reading.document.content[line]));
            for text in prose.chain([reading.document.title.clone()]) {
                for (_, word) in tokenize_query_text(&text) {
                    holders.entry(word).or_default().insert(index);
                }
            }
        }
        let mut words = Vec::new();
        for (word, notes) in holders {
            let share = notes.len() as f32 / pool.len() as f32;
            let already_typed = typed
                .iter()
                .any(|typed| word.starts_with(stem(typed)) || typed.starts_with(stem(&word)));
            if notes.len() < 2 || share > MAX_SUGGESTED_SHARE || already_typed || !may_be_suggested(&word) {
                continue;
            }
            let rarity = self.rarity(&word)?.powf(SUGGESTED_RARITY_POWER);
            words.push((notes.len() as f32 * (1.0 - share) * rarity, word, notes));
        }
        let mut covered = HashSet::new();
        let mut suggested: Vec<String> = Vec::new();
        while suggested.len() < SUGGESTED_WORDS {
            let gain = |(score, _, notes): &(f32, String, HashSet<usize>)| {
                score * (0.3 + notes.difference(&covered).count() as f32 / notes.len() as f32)
            };
            let Some(next) = words
                .iter()
                .enumerate()
                .max_by(|(_, left), (_, right)| gain(left).total_cmp(&gain(right)).then_with(|| right.1.cmp(&left.1)))
                .map(|(index, _)| index)
            else {
                break;
            };
            let (_, word, notes) = words.swap_remove(next);
            covered.extend(notes);
            words.retain(|(_, other, _)| !share_beginning(other, &word));
            suggested.push(word);
        }
        Ok(suggested)
    }

    fn phrase(
        &mut self,
        reading: &Reading,
        wanted: &[Described],
        others: &[&Reading],
    ) -> Result<Option<Passage>, SearchError> {
        let title = tokenize_query_text(&reading.document.title)
            .into_iter()
            .map(|(_, word)| word)
            .collect::<HashSet<_>>();
        let mut best: Option<(f32, (String, Range<usize>))> = None;
        for (sentence, range) in sentences(&reading.document.content) {
            let words = tokenize_query_text(&sentence)
                .into_iter()
                .map(|(_, word)| word)
                .collect::<HashSet<_>>();
            let mut score = 0.0;
            for word in &words {
                let told_elsewhere = title.contains(word)
                    || word.len() > MAX_WORD_BYTES
                    || others.iter().any(|other| other.weights.contains_key(word));
                if !told_elsewhere {
                    score += self.rarity(word)?;
                }
            }
            let described = wanted
                .iter()
                .filter(|described| described.is_told_by(&words))
                .map(|described| described.rarity)
                .sum::<f32>();
            let score = score / (words.len().max(6) as f32).sqrt() + DESCRIBED_WEIGHT * described;
            if best.as_ref().is_none_or(|(highest, _)| score > *highest) {
                best = Some((score, (sentence, range)));
            }
        }
        best.map(|(_, (sentence, range))| passage(&reading.document.content, sentence, range))
            .transpose()
    }
}

impl Described {
    fn is_told_by<'a>(&self, words: impl IntoIterator<Item = &'a String>) -> bool {
        let start = stem(&self.word);
        let by_start = self.may_continue || start.len() >= MIN_STEM_BYTES;
        words
            .into_iter()
            .any(|held| *held == self.word || (by_start && held.starts_with(start)))
    }
}

impl Reading {
    fn likeness(&self, other: &Self) -> f32 {
        let shared = self
            .weights
            .iter()
            .filter_map(|(word, weight)| other.weights.get(word).map(|also| weight * also))
            .sum::<f32>();
        shared / (self.length * other.length).max(f32::MIN_POSITIVE)
    }
}

fn add_relevance(relevance: &mut HashMap<String, f32>, hits: &[SearchResult], weight: f32) {
    let highest = hits.first().map_or(1.0, |hit| hit.score);
    for hit in hits {
        *relevance.entry(hit.note_id.clone()).or_default() += weight * hit.score / highest;
    }
}

fn link_share(content: &str) -> f32 {
    let mut links = 0;
    let mut linked_words = 0;
    for part in content.split("[[").skip(1) {
        if let Some((target, _)) = part.split_once("]]") {
            links += 1;
            linked_words += target.split_whitespace().count();
        }
    }
    if links < HUB_LINKS {
        return 0.0;
    }
    (linked_words as f32 / content.split_whitespace().count().max(1) as f32).min(1.0)
}

fn passage(content: &str, text: String, range: Range<usize>) -> Result<Passage, SearchError> {
    Ok(Passage { text, range: utf16_range(content, range)? })
}

fn may_be_suggested(word: &str) -> bool {
    word.len() <= MAX_WORD_BYTES
        && (!word.is_ascii() || word.len() >= MIN_SUGGESTED_CHARS)
        && word.chars().all(char::is_alphabetic)
        && !EVERYDAY_WORDS.split_whitespace().any(|everyday| everyday == word)
}

fn share_beginning(left: &str, right: &str) -> bool {
    let shared = left.chars().zip(right.chars()).take_while(|(left, right)| left == right).count();
    shared >= ALIKE_PREFIX_CHARS.min(left.chars().count()).min(right.chars().count())
}

fn first_image(content: &str) -> Option<(String, Range<usize>)> {
    let is_image = |target: &str| {
        let target = target.to_ascii_lowercase();
        !target.contains("://")
            && [".webp", ".png", ".jpg", ".jpeg", ".gif"]
                .iter()
                .any(|extension| target.ends_with(extension))
    };
    content.match_indices("![").find_map(|(start, _)| {
        let rest = &content[start + 2..];
        let (target, after) = match rest.strip_prefix('[') {
            Some(embed) => {
                let (embed, after) = embed.split_once("]]")?;
                (embed.split('|').next()?, after)
            }
            None => rest.split_once("](")?.1.split_once(')')?,
        };
        is_image(target).then(|| (target.to_owned(), start..content.len() - after.len()))
    })
}

/// Lines of prose: no front matter, headings, code, tables or addresses.
fn lines(content: &str) -> impl Iterator<Item = Range<usize>> {
    let body = content
        .strip_prefix("---\n")
        .and_then(|rest| rest.split_once("\n---\n"))
        .map_or(content, |(_, body)| body);
    let mut fenced = false;
    let mut end = content.len() - body.len();
    body.split_inclusive('\n').filter_map(move |line| {
        let start = end;
        end += line.len();
        let fence = line.trim_start().starts_with("```");
        fenced ^= fence;
        let prose = !fenced
            && !fence
            && !line.starts_with(['#', '|'])
            && !line.contains("://")
            && !line.contains("](");
        prose.then_some(start..end)
    })
}

/// Sentences long enough to recognize a note by, each as plain text and where
/// the content has it. A line with nothing but links says nothing by itself.
fn sentences(content: &str) -> impl Iterator<Item = (String, Range<usize>)> {
    lines(content)
        .filter(|line| says_more_than_links(&content[line.clone()]))
        .flat_map(|line| split_sentences(content, line))
        .map(|range| (plain(&content[range.clone()]), range))
        .filter(|(sentence, _)| sentence.len() >= MIN_PHRASE_BYTES)
}

fn split_sentences(content: &str, line: Range<usize>) -> Vec<Range<usize>> {
    let text = &content[line.clone()];
    let mut parts = Vec::new();
    let mut start = 0;
    let ends = text
        .match_indices(['.', '!', '?'])
        .map(|(index, mark)| index + mark.len())
        .filter(|end| text[*end..].starts_with(char::is_whitespace))
        .chain([text.len()]);
    for end in ends {
        let part = &text[start..end];
        let trimmed = part.trim_start_matches(is_list_mark);
        let from = end - trimmed.len();
        parts.push(line.start + from..line.start + from + trimmed.trim_end().len());
        start = end;
    }
    parts
}

fn says_more_than_links(line: &str) -> bool {
    let mut rest = line;
    while let Some((before, link)) = rest.split_once("[[") {
        if before.contains(char::is_alphanumeric) {
            return true;
        }
        rest = link.split_once("]]").map_or("", |(_, after)| after);
    }
    rest.contains(char::is_alphanumeric)
}

fn is_list_mark(character: char) -> bool {
    character.is_whitespace() || matches!(character, '-' | '*' | '>' | '|' | '.' | ')')
}

fn plain(sentence: &str) -> String {
    let mut text = String::new();
    let mut rest = sentence;
    while let Some((before, link)) = rest.split_once("[[") {
        text.push_str(before.strip_suffix('!').unwrap_or(before));
        let Some((target, after)) = link.split_once("]]") else {
            rest = link;
            break;
        };
        if !before.ends_with('!') {
            text.push_str(target.rsplit('|').next().unwrap_or(target));
        }
        rest = after;
    }
    text.push_str(rest);
    let text = without_tags(&text).replace(['*', '`'], "").replace("==", "");
    let text = without_emphasis_marks(&text);
    let text = without_field_name(text.trim_start_matches(is_list_mark)).trim();
    if text.len() <= MAX_PHRASE_BYTES {
        return text.to_owned();
    }
    let cut = text.floor_char_boundary(MAX_PHRASE_BYTES);
    let end = text[..cut].rfind(char::is_whitespace).unwrap_or(cut);
    format!("{}…", &text[..end])
}

fn without_tags(text: &str) -> String {
    let mut kept = String::with_capacity(text.len());
    let mut rest = text;
    while let Some((before, after)) = rest.split_once('<') {
        kept.push_str(before);
        let is_tag = after.starts_with(|character: char| character.is_ascii_alphabetic() || character == '/');
        match after.split_once('>') {
            Some((_, after)) if is_tag => rest = after,
            _ => {
                kept.push('<');
                rest = after;
            }
        }
    }
    kept.push_str(rest);
    kept
}

/// Underscores inside a word belong to it; the others mark emphasis.
fn without_emphasis_marks(text: &str) -> String {
    let mut before = ' ';
    let mut rest = text.chars().peekable();
    let mut kept = String::with_capacity(text.len());
    while let Some(character) = rest.next() {
        let inside = before.is_alphanumeric() && rest.peek().is_some_and(|next| next.is_alphanumeric());
        if character != '_' || inside {
            kept.push(character);
        }
        before = character;
    }
    kept
}

/// The text after an inline field's name, as in `Highlight:: text`.
fn without_field_name(text: &str) -> &str {
    match text.split_once("::") {
        Some((name, value)) if name.len() <= MAX_FIELD_NAME_BYTES && name.split_whitespace().count() <= 2 => value,
        _ => text,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phrases_are_sentences_from_the_note() {
        let note = "---\ntags: [a]\n---\n# Heading that is long enough\n- Ask the **fishmonger** for [[Sockeye|wild sockeye]]. Short.\n```\nlet code_is_not = a_phrase_at_all;\n```\nhttps://example.com/a/very/long/link\n";
        let found = sentences(note).collect::<Vec<_>>();
        assert_eq!(found.len(), 1, "{found:?}");
        let (sentence, range) = found[0].clone();
        assert_eq!(sentence, "Ask the fishmonger for wild sockeye.");
        assert_eq!(&note[range], "Ask the **fishmonger** for [[Sockeye|wild sockeye]].");
    }

    #[test]
    fn lines_of_links_and_markup_are_not_shown_as_phrases() {
        let note = "- [[A note with a long enough title]] [[Another one]]\n| a table row | with several cells |\n🎯 Highlight:: ==Buy 1.5 kg of <b>green</b> beans== if _cheap_, < 9 dollars\n";
        let found = sentences(note).map(|(sentence, _)| sentence).collect::<Vec<_>>();
        assert_eq!(found, ["Buy 1.5 kg of green beans if cheap, < 9 dollars"]);
    }

    #[test]
    fn suggested_words_leave_out_everyday_words_and_near_repeats() {
        assert!(may_be_suggested("fennel"));
        for word in ["because", "tin", "2024", "a1b2c3"] {
            assert!(!may_be_suggested(word), "{word}");
        }
        assert!(share_beginning("roasted", "roaster"));
        assert!(!share_beginning("roasted", "rosemary"));
    }

    #[test]
    fn long_phrases_are_cut_between_words() {
        let phrase = plain(&"salmon ".repeat(60));
        assert!(phrase.len() <= MAX_PHRASE_BYTES + '…'.len_utf8());
        assert!(phrase.ends_with("salmon…"), "{phrase}");
    }

    #[test]
    fn the_first_stored_image_is_the_image() {
        let cases = [
            ("![[a.webp|350]] ![[b.webp]]", Some(("a.webp", "![[a.webp|350]]"))),
            (
                "![x](https://example.com/x.png) ![y](z-images/y.png)",
                Some(("z-images/y.png", "![y](z-images/y.png)")),
            ),
            ("![[Another note]] text", None),
            ("![unclosed", None),
        ];
        for (content, expected) in cases {
            let found = first_image(content);
            let found = found.as_ref().map(|(name, range)| (name.as_str(), &content[range.clone()]));
            assert_eq!(found, expected, "{content}");
        }
    }

    #[test]
    fn a_list_of_links_is_a_hub_and_prose_is_not() {
        assert!(link_share("[[A]] [[B]] [[C]] [[D]] [[E]]") > 0.9);
        assert_eq!(link_share("one [[link]] in some prose"), 0.0);
    }
}
