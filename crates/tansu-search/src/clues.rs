use std::collections::{HashMap, HashSet};

use tantivy::collector::TopDocs;
use tantivy::query::TermQuery;
use tantivy::schema::IndexRecordOption;
use tantivy::{Searcher, SearcherGeneration, TantivyDocument, Term};

use crate::error::SearchError;
use crate::index::IndexManager;
use crate::schema::doc_text;
use crate::search::{rarity, stem, tokenize_query_text};
use crate::types::SearchResult;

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

/// A note offered during a hunt, with what makes it recognizable.
#[derive(Debug, Clone, PartialEq)]
pub struct Clue {
    pub note_id: String,
    pub title: String,
    pub path: String,
    /// The note's own most distinctive sentence as plain text: markup removed,
    /// and cut between words with an ellipsis when it is long.
    pub phrase: Option<String>,
    /// The first image embedded in the note, as the note names it.
    pub image: Option<String>,
    /// Distinctive words of the fragments that the note does not contain.
    pub missing: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Clues {
    pub candidates: Vec<Clue>,
    /// No note holds most of what the fragments describe.
    pub probably_absent: bool,
}

struct Document {
    note_id: String,
    title: String,
    path: String,
    content: String,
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
        let total = wanted.iter().map(|(_, rarity)| rarity).sum::<f32>();
        let held = |reading: &Reading| {
            wanted
                .iter()
                .filter(|(word, _)| reading.holds(word))
                .map(|(_, rarity)| rarity)
                .sum::<f32>()
        };
        let probably_absent = alike.is_empty()
            && pool.iter().map(|(reading, _)| held(reading)).fold(0.0, f32::max) < total / 2.0;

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
                phrase: self.phrase(reading, &others)?,
                image: first_image(&reading.document.content),
                missing: wanted
                    .iter()
                    .filter(|(word, _)| !reading.holds(word))
                    .map(|(word, _)| word.clone())
                    .collect(),
            });
        }
        Ok(Clues { candidates, probably_absent })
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

    fn distinctive_words(&mut self, text: &str) -> Result<Vec<(String, f32)>, SearchError> {
        let mut seen = HashSet::new();
        let mut words = Vec::new();
        for (_, word) in tokenize_query_text(text) {
            if seen.insert(word.clone()) {
                let rarity = self.rarity(&word)?;
                words.push((word, rarity));
            }
        }
        let rarest = words.iter().map(|(_, rarity)| *rarity).fold(0.0, f32::max);
        words.retain(|(_, rarity)| *rarity >= rarest / 2.0);
        Ok(words)
    }

    fn phrase(&mut self, reading: &Reading, others: &[&Reading]) -> Result<Option<String>, SearchError> {
        let title = tokenize_query_text(&reading.document.title)
            .into_iter()
            .map(|(_, word)| word)
            .collect::<HashSet<_>>();
        let mut best: Option<(f32, String)> = None;
        for sentence in sentences(&reading.document.content) {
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
            let score = score / (words.len().max(6) as f32).sqrt();
            if best.as_ref().is_none_or(|(highest, _)| score > *highest) {
                best = Some((score, sentence));
            }
        }
        Ok(best.map(|(_, sentence)| sentence))
    }
}

impl Reading {
    fn holds(&self, word: &str) -> bool {
        self.weights.contains_key(word)
            || (stem(word).len() >= crate::search::MIN_STEM_BYTES
                && self.weights.keys().any(|held| held.starts_with(stem(word))))
    }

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

fn first_image(content: &str) -> Option<String> {
    let is_image = |target: &str| {
        let target = target.to_ascii_lowercase();
        !target.contains("://")
            && [".webp", ".png", ".jpg", ".jpeg", ".gif"]
                .iter()
                .any(|extension| target.ends_with(extension))
    };
    content.match_indices("![").find_map(|(start, _)| {
        let rest = &content[start + 2..];
        let target = match rest.strip_prefix('[') {
            Some(embed) => embed.split_once("]]")?.0.split('|').next()?,
            None => rest.split_once("](")?.1.split_once(')')?.0,
        };
        is_image(target).then(|| target.to_owned())
    })
}

fn sentences(content: &str) -> impl Iterator<Item = String> {
    let body = content
        .strip_prefix("---\n")
        .and_then(|rest| rest.split_once("\n---\n"))
        .map_or(content, |(_, body)| body);
    let mut fenced = false;
    body.lines()
        .filter(move |line| {
            let fence = line.trim_start().starts_with("```");
            fenced ^= fence;
            !fenced && !fence
        })
        .filter(|line| !line.starts_with('#') && !line.contains("://") && !line.contains("]("))
        .flat_map(|line| line.split_inclusive(['.', '!', '?']))
        .map(plain)
        .filter(|sentence| sentence.len() >= MIN_PHRASE_BYTES)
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
    let text = text
        .trim_start_matches(|character: char| {
            character.is_whitespace() || matches!(character, '-' | '*' | '>' | '|' | '.' | ')')
        })
        .replace(['*', '`'], "");
    let text = text.trim();
    if text.len() <= MAX_PHRASE_BYTES {
        return text.to_owned();
    }
    let cut = text.floor_char_boundary(MAX_PHRASE_BYTES);
    let end = text[..cut].rfind(char::is_whitespace).unwrap_or(cut);
    format!("{}…", &text[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phrases_are_sentences_from_the_note() {
        let note = "---\ntags: [a]\n---\n# Heading that is long enough\n- Ask the **fishmonger** for [[Sockeye|wild sockeye]]. Short.\n```\nlet code_is_not = a_phrase_at_all;\n```\nhttps://example.com/a/very/long/link\n";
        assert_eq!(sentences(note).collect::<Vec<_>>(), ["Ask the fishmonger for wild sockeye."]);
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
            ("![[a.webp|350]] ![[b.webp]]", Some("a.webp")),
            ("![x](https://example.com/x.png) ![y](z-images/y.png)", Some("z-images/y.png")),
            ("![[Another note]] text", None),
            ("![unclosed", None),
        ];
        for (content, expected) in cases {
            assert_eq!(first_image(content).as_deref(), expected, "{content}");
        }
    }

    #[test]
    fn a_list_of_links_is_a_hub_and_prose_is_not() {
        assert!(link_share("[[A]] [[B]] [[C]] [[D]] [[E]]") > 0.9);
        assert_eq!(link_share("one [[link]] in some prose"), 0.0);
    }
}
