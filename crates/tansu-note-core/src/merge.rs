use std::collections::HashMap;
use std::ops::Range;

const MAX_DIFF_EDITS: usize = 1_000;

#[derive(Debug, Clone, PartialEq, Eq)]
struct Change<'a> {
    base: Range<usize>,
    text: &'a str,
}

/// Merges two edits of the same base. Returns `None` when both sides changed the same or adjoining
/// text in different ways, so a caller never has to guess which side to keep. A side that rewrote
/// most of a long note counts as one change to all of it.
///
/// `formal/TansuFormal/Merge.lean` proves the properties of `merge_changes`.
pub fn merge_sources(base: &str, ours: &str, theirs: &str) -> Option<String> {
    let merged = merge_changes(changes(base, ours), changes(base, theirs))?;
    Some(apply_changes(base, &merged))
}

fn merge_changes<'a>(ours: Vec<Change<'a>>, theirs: Vec<Change<'a>>) -> Option<Vec<Change<'a>>> {
    let mut merged = Vec::with_capacity(ours.len() + theirs.len());
    let mut ours = ours.into_iter().peekable();
    let mut theirs = theirs.into_iter().peekable();
    while let (Some(left), Some(right)) = (ours.peek(), theirs.peek()) {
        if left == right {
            merged.extend(ours.next());
            theirs.next();
        } else if left.base.end < right.base.start {
            merged.extend(ours.next());
        } else if right.base.end < left.base.start {
            merged.extend(theirs.next());
        } else {
            return None;
        }
    }
    merged.extend(ours);
    merged.extend(theirs);
    Some(merged)
}

fn apply_changes(base: &str, changes: &[Change<'_>]) -> String {
    let inserted: usize = changes.iter().map(|change| change.text.len()).sum();
    let mut result = String::with_capacity(base.len() + inserted);
    let mut copied = 0;
    for change in changes {
        result.push_str(&base[copied..change.base.start]);
        result.push_str(change.text);
        copied = change.base.end;
    }
    result.push_str(&base[copied..]);
    result
}

fn changes<'a>(base: &str, edited: &'a str) -> Vec<Change<'a>> {
    let base_lines = Tokens::new(base, base.split_inclusive('\n'));
    let edited_lines = Tokens::new(edited, edited.split_inclusive('\n'));
    let mut changes: Vec<Change<'a>> = Vec::new();
    for (old, new) in base_lines.diff(&edited_lines) {
        let old_words = Tokens::new(&base[old.clone()], words(&base[old.clone()]));
        let new_words = Tokens::new(&edited[new.clone()], words(&edited[new.clone()]));
        for (old_word, new_word) in old_words.diff(&new_words) {
            let change = Change {
                base: old.start + old_word.start..old.start + old_word.end,
                text: &edited[new.start + new_word.start..new.start + new_word.end],
            };
            match changes.last_mut() {
                Some(previous) if is_one_rewrite(base, previous, &change) => {
                    let start = offset_in(edited, previous.text);
                    previous.text = &edited[start..new.start + new_word.end];
                    previous.base.end = change.base.end;
                }
                _ => changes.push(change),
            }
        }
    }
    changes
}

/// A rewritten sentence often keeps a few spaces and short words. Treating what lies between them as
/// separate changes would interleave two unrelated rewrites of the same sentence.
fn is_one_rewrite(base: &str, previous: &Change<'_>, next: &Change<'_>) -> bool {
    let kept = &base[previous.base.end..next.base.start];
    let size = |change: &Change<'_>| change.base.len().max(change.text.len());
    !kept.contains('\n') && kept.len() <= size(previous).min(size(next))
}

fn offset_in(whole: &str, part: &str) -> usize {
    part.as_ptr() as usize - whole.as_ptr() as usize
}

struct Tokens<'a> {
    texts: Vec<&'a str>,
    /// Byte offset of each token, followed by the length of the source.
    offsets: Vec<usize>,
}

impl<'a> Tokens<'a> {
    fn new(source: &str, texts: impl Iterator<Item = &'a str>) -> Self {
        let texts = texts.collect::<Vec<_>>();
        let mut offsets = Vec::with_capacity(texts.len() + 1);
        let mut offset = 0;
        offsets.push(offset);
        for text in &texts {
            offset += text.len();
            offsets.push(offset);
        }
        debug_assert_eq!(offset, source.len());
        Self { texts, offsets }
    }

    /// Byte ranges that differ. Unchanged tokens separate consecutive ranges on both sides.
    fn diff(&self, edited: &Self) -> Vec<(Range<usize>, Range<usize>)> {
        diff(&self.texts, &edited.texts)
            .into_iter()
            .map(|(old, new)| {
                (
                    self.offsets[old.start]..self.offsets[old.end],
                    edited.offsets[new.start]..edited.offsets[new.end],
                )
            })
            .collect()
    }
}

/// Splits text into words and single characters. A word holds inner punctuation, so `1.5`, `10:30`
/// and `don't` change as a whole. Scripts written without spaces split into characters.
fn words(text: &str) -> impl Iterator<Item = &str> {
    let mut rest = text;
    std::iter::from_fn(move || {
        let first = rest.chars().next()?;
        let mut end = first.len_utf8();
        if is_word_char(first) {
            loop {
                let mut following = rest[end..].chars();
                let Some(next) = following.next() else { break };
                let joins = is_joiner(next) && following.next().is_some_and(is_word_char);
                if !joins && !is_word_char(next) {
                    break;
                }
                end += next.len_utf8();
            }
        }
        let (word, remaining) = rest.split_at(end);
        rest = remaining;
        Some(word)
    })
}

fn is_word_char(character: char) -> bool {
    character.is_alphanumeric()
        && !matches!(character,
            '\u{0E00}'..='\u{0EFF}'
            | '\u{1000}'..='\u{109F}'
            | '\u{1780}'..='\u{17FF}'
            | '\u{2E80}'..='\u{9FFF}'
            | '\u{F900}'..='\u{FAFF}'
            | '\u{20000}'..='\u{3FFFF}')
}

fn is_joiner(character: char) -> bool {
    matches!(character, '.' | ',' | ':' | '/' | '-' | '_' | '@' | '\'' | '\u{2019}')
}

/// Myers' shortest edit script, grouped into ranges. Beyond `MAX_DIFF_EDITS` the whole middle counts
/// as changed, which can only turn a merge into a conflict.
fn diff(base: &[&str], edited: &[&str]) -> Vec<(Range<usize>, Range<usize>)> {
    let prefix = base.iter().zip(edited).take_while(|(old, new)| old == new).count();
    let suffix = base[prefix..]
        .iter()
        .rev()
        .zip(edited[prefix..].iter().rev())
        .take_while(|(old, new)| old == new)
        .count();
    let (old, new) = number(&base[prefix..base.len() - suffix], &edited[prefix..edited.len() - suffix]);
    if old.is_empty() && new.is_empty() {
        return Vec::new();
    }
    let ranges = match shortest_edit(&old, &new) {
        Some(ranges) => ranges,
        None => vec![(0..old.len(), 0..new.len())],
    };
    ranges
        .into_iter()
        .map(|(old, new)| (old.start + prefix..old.end + prefix, new.start + prefix..new.end + prefix))
        .collect()
}

fn number<'a>(base: &[&'a str], edited: &[&'a str]) -> (Vec<usize>, Vec<usize>) {
    let mut numbers = HashMap::new();
    let mut assign = |tokens: &[&'a str]| {
        tokens
            .iter()
            .map(|token| {
                let next = numbers.len();
                *numbers.entry(*token).or_insert(next)
            })
            .collect::<Vec<_>>()
    };
    (assign(base), assign(edited))
}

fn shortest_edit(old: &[usize], new: &[usize]) -> Option<Vec<(Range<usize>, Range<usize>)>> {
    let limit = (old.len() + new.len()).min(MAX_DIFF_EDITS) as isize;
    let mut round = vec![0_usize; 2 * limit as usize + 3];
    let at = |diagonal: isize| (diagonal + limit + 1) as usize;
    let mut rounds = Vec::new();
    for edits in 0..=limit {
        let first = at(-edits - 1);
        rounds.push((edits, round[first..=at(edits + 1)].to_vec()));
        for diagonal in (-edits..=edits).step_by(2) {
            let (before, after) = (round[at(diagonal - 1)], round[at(diagonal + 1)]);
            let mut x = if inserts(edits, diagonal, before, after) { after } else { before + 1 };
            let mut y = x.wrapping_add_signed(-diagonal);
            while x < old.len() && y < new.len() && old[x] == new[y] {
                x += 1;
                y += 1;
            }
            round[at(diagonal)] = x;
            if x >= old.len() && y >= new.len() {
                return Some(trace(&rounds, old.len(), new.len()));
            }
        }
    }
    None
}

fn inserts(edits: isize, diagonal: isize, before: usize, after: usize) -> bool {
    diagonal == -edits || (diagonal != edits && before < after)
}

fn trace(rounds: &[(isize, Vec<usize>)], old_len: usize, new_len: usize) -> Vec<(Range<usize>, Range<usize>)> {
    let mut ranges: Vec<(Range<usize>, Range<usize>)> = Vec::new();
    let (mut x, mut y) = (old_len, new_len);
    for (edits, round) in rounds[1..].iter().rev() {
        let diagonal = x as isize - y as isize;
        let reached = |diagonal: isize| round[(diagonal + edits + 1) as usize];
        let (before, after) = (reached(diagonal - 1), reached(diagonal + 1));
        let (old, new) = if inserts(*edits, diagonal, before, after) {
            let y = after.wrapping_add_signed(-(diagonal + 1));
            (after..after, y..y + 1)
        } else {
            let y = before.wrapping_add_signed(-(diagonal - 1));
            (before..before + 1, y..y)
        };
        (x, y) = (old.start, new.start);
        match ranges.last_mut() {
            Some((next_old, next_new)) if next_old.start == old.end && next_new.start == new.end => {
                next_old.start = old.start;
                next_new.start = new.start;
            }
            _ => ranges.push((old, new)),
        }
    }
    ranges.reverse();
    ranges
}

#[cfg(test)]
mod tests {
    use super::*;

    const RECIPE: &str = "# Salmon\n\nSalt the fish for 25 minutes.\nRest it on a rack.\n\n- lemon\n- dill\n";

    fn edit(from: &str, to: &str) -> String {
        assert_eq!(RECIPE.matches(from).count(), 1, "{from}");
        RECIPE.replace(from, to)
    }

    #[test]
    fn edits_in_different_places_are_both_kept() {
        for (ours, theirs, merged) in [
            (("Salmon", "Dry salmon"), ("- dill\n", "- dill\n- butter\n"), None),
            (("Salt", "Brine"), ("25", "40"), Some("Brine the fish for 40 minutes.")),
            (("Rest it on a rack.\n", ""), ("- lemon", "- lemons"), None),
            (("fish", "**fish**"), ("minutes", "min"), Some("Salt the **fish** for 25 min.")),
        ] {
            let expected = edit(ours.0, ours.1).replace(theirs.0, theirs.1);
            let (ours, theirs) = (edit(ours.0, ours.1), edit(theirs.0, theirs.1));
            assert_eq!(merge_sources(RECIPE, &ours, &theirs).as_deref(), Some(expected.as_str()));
            assert_eq!(merge_sources(RECIPE, &theirs, &ours).as_deref(), Some(expected.as_str()));
            assert!(merged.is_none_or(|line| expected.contains(line)));
        }
    }

    #[test]
    fn edits_of_the_same_or_adjoining_text_conflict() {
        for (ours, theirs) in [
            (("25", "20"), ("25", "30")),
            (("25", "20"), ("25", "255")),
            (("- dill\n", "- dill\n- butter\n"), ("- dill\n", "- dill\n- capers\n")),
            (("Rest it on a rack.\n", ""), ("rack", "plate")),
            (("Salt the fish for 25 minutes.", "Dry it overnight in the fridge."),
             ("Salt the fish for 25 minutes.", "Leave the salted fillet to stand.")),
        ] {
            let (ours, theirs) = (edit(ours.0, ours.1), edit(theirs.0, theirs.1));
            assert_eq!(merge_sources(RECIPE, &ours, &theirs), None, "{ours}\n---\n{theirs}");
        }
    }

    #[test]
    fn a_number_with_inner_punctuation_changes_as_a_whole() {
        assert_eq!(merge_sources("Add 1.5 cups\n", "Add 2.5 cups\n", "Add 1.7 cups\n"), None);
        assert_eq!(merge_sources("At 10:30.\n", "At 11:30.\n", "At 10:45.\n"), None);
    }

    #[test]
    fn scripts_without_spaces_merge_by_character() {
        assert_eq!(merge_sources("鮭を塩で焼く", "鯛を塩で焼く", "鮭を塩で煮る").as_deref(), Some("鯛を塩で煮る"));
        assert_eq!(merge_sources("鮭を焼く", "鯛を焼く", "鮭と焼く"), None);
    }

    #[test]
    fn the_same_edit_on_both_sides_is_kept_once() {
        let ours = edit("- dill\n", "- dill\n- butter\n");
        let theirs = ours.replace("Salmon", "Trout");
        assert_eq!(merge_sources(RECIPE, &ours, &theirs).as_deref(), Some(theirs.as_str()));
        assert_eq!(merge_sources("", "new\n", "new\n").as_deref(), Some("new\n"));
        assert_eq!(merge_sources("", "new\n", "other\n"), None);
    }

    #[test]
    fn a_large_rewrite_leaves_edits_elsewhere_mergeable() {
        let line = |word: &str, count: usize| (0..count).map(|index| format!("{word} {index}\n")).collect::<String>();
        let base = format!("title\n{}end\n", line("old", 3_000));
        let ours = format!("title\n{}end\n", line("new", 3_000));
        let theirs = base.replace("title", "heading");
        assert_eq!(
            merge_sources(&base, &ours, &theirs),
            Some(ours.replace("title", "heading"))
        );
    }

    #[test]
    fn random_edits_are_applied_exactly_and_merge_symmetrically() {
        let mut state = 7_u64;
        let mut random = move |bound: usize| {
            state ^= state << 13;
            state ^= state >> 7;
            state ^= state << 17;
            (state % bound as u64) as usize
        };
        const PIECES: [&str; 12] = ["a", "b ", " ", "\n", "ab", "1.5", "é", "鮭", "\n\n", "- ", ".", "👩‍🍳"];
        let mut merges = [0; 2];
        for _ in 0..20_000 {
            let base = (0..random(14)).map(|_| PIECES[random(PIECES.len())]).collect::<Vec<_>>();
            let mut mutate = || {
                let mut pieces = base.clone();
                for _ in 0..random(3) {
                    let at = random(pieces.len() + 1);
                    let end = (at + random(3)).min(pieces.len());
                    pieces.splice(at..end, (0..random(3)).map(|_| PIECES[random(PIECES.len())]).collect::<Vec<_>>());
                }
                pieces.concat()
            };
            let (ours, theirs) = (mutate(), mutate());
            let base = base.concat();
            for edited in [&ours, &theirs] {
                let changes = changes(&base, edited);
                assert_eq!(&apply_changes(&base, &changes), edited, "{base:?}");
                assert!(changes.windows(2).all(|pair| pair[0].base.end < pair[1].base.start), "{base:?} {changes:?}");
                assert_eq!(merge_sources(&base, &base, edited).as_ref(), Some(edited));
                assert_eq!(merge_sources(&base, edited, edited).as_ref(), Some(edited));
            }
            let merged = merge_sources(&base, &ours, &theirs);
            assert_eq!(merged, merge_sources(&base, &theirs, &ours), "{base:?} {ours:?} {theirs:?}");
            merges[usize::from(merged.is_some())] += 1;
        }
        assert!(merges.iter().all(|count| *count > 1_000), "{merges:?}");
    }
}
