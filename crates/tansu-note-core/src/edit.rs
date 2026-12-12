use tansu_api_types::{TextEdit, TextPosition};

use crate::hash::normalize_lf;

const MAX_TEXT_EDITS: usize = 10_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TextEditError {
    CarriageReturnInText,
    ReversedRange,
    UnsortedOrOverlapping,
    PositionOutsideDocument,
    SplitSurrogatePair,
    TooManyEdits,
}

impl std::fmt::Display for TextEditError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::CarriageReturnInText => "delta edit text contains CR",
            Self::ReversedRange => "delta edit range is reversed",
            Self::UnsortedOrOverlapping => "delta edits must be sorted and non-overlapping",
            Self::PositionOutsideDocument => "delta edit position is outside the base document",
            Self::SplitSurrogatePair => "delta edit position splits a UTF-16 surrogate pair",
            Self::TooManyEdits => "delta contains too many edits",
        })
    }
}

impl std::error::Error for TextEditError {}

pub fn apply_text_edits(base: &str, edits: &[TextEdit]) -> Result<String, TextEditError> {
    if edits.len() > MAX_TEXT_EDITS {
        return Err(TextEditError::TooManyEdits);
    }
    let base = normalize_lf(base);
    let mut ranges = Vec::with_capacity(edits.len());
    let mut previous: Option<(&TextPosition, &TextPosition)> = None;
    let mut cursor = PositionCursor::default();
    for edit in edits {
        if edit.text.contains('\r') {
            return Err(TextEditError::CarriageReturnInText);
        }
        if compare_position(&edit.start, &edit.end).is_gt() {
            return Err(TextEditError::ReversedRange);
        }
        if let Some((previous_start, previous_end)) = previous
            && (compare_position(&edit.start, previous_start).is_eq()
                || compare_position(&edit.start, previous_end).is_lt())
        {
            return Err(TextEditError::UnsortedOrOverlapping);
        }
        let start = cursor.seek(&base, &edit.start)?;
        let end = cursor.seek(&base, &edit.end)?;
        ranges.push((start, end, edit.text.as_str()));
        previous = Some((&edit.start, &edit.end));
    }

    let inserted: usize = ranges.iter().map(|(_, _, text)| text.len()).sum();
    let removed: usize = ranges.iter().map(|(start, end, _)| end - start).sum();
    let mut content = String::with_capacity((base.len() + inserted).saturating_sub(removed));
    let mut copied = 0;
    for (start, end, text) in ranges {
        content.push_str(&base[copied..start]);
        content.push_str(text);
        copied = end;
    }
    content.push_str(&base[copied..]);
    Ok(content)
}

fn compare_position(left: &TextPosition, right: &TextPosition) -> std::cmp::Ordering {
    left.line
        .cmp(&right.line)
        .then_with(|| left.character.cmp(&right.character))
}

#[derive(Default)]
struct PositionCursor {
    line: usize,
    byte: usize,
    utf16: usize,
}

impl PositionCursor {
    fn seek(&mut self, content: &str, position: &TextPosition) -> Result<usize, TextEditError> {
        while self.line < position.line {
            let newline = content.as_bytes()[self.byte..]
                .iter()
                .position(|&byte| byte == b'\n')
                .ok_or(TextEditError::PositionOutsideDocument)?;
            self.byte += newline + 1;
            self.line += 1;
            self.utf16 = 0;
        }
        for ch in content[self.byte..].chars() {
            if self.utf16 == position.character {
                return Ok(self.byte);
            }
            if ch == '\n' {
                return Err(TextEditError::PositionOutsideDocument);
            }
            let width = ch.len_utf16();
            if self.utf16 + width > position.character {
                return Err(TextEditError::SplitSurrogatePair);
            }
            self.utf16 += width;
            self.byte += ch.len_utf8();
        }
        if self.utf16 == position.character {
            Ok(self.byte)
        } else {
            Err(TextEditError::PositionOutsideDocument)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(start: (usize, usize), end: (usize, usize), text: &str) -> TextEdit {
        TextEdit {
            start: TextPosition { line: start.0, character: start.1 },
            end: TextPosition { line: end.0, character: end.1 },
            text: text.to_string(),
        }
    }

    #[test]
    fn text_edits_apply_utf16_ranges_and_multiline_text() {
        let content = apply_text_edits(
            "alpha\nemoji 😀\nomega\n",
            &[edit((1, 6), (1, 8), "😁"), edit((2, 5), (2, 5), "\ntrail")],
        )
        .unwrap();

        assert_eq!(content, "alpha\nemoji 😁\nomega\ntrail\n");
    }

    #[test]
    fn text_edits_reject_invalid_ranges() {
        assert_eq!(
            apply_text_edits("😀\n", &[edit((0, 1), (0, 1), "x")]),
            Err(TextEditError::SplitSurrogatePair)
        );
        assert_eq!(
            apply_text_edits("abcd", &[edit((0, 1), (0, 3), "x"), edit((0, 2), (0, 4), "y")]),
            Err(TextEditError::UnsortedOrOverlapping)
        );
        assert_eq!(
            apply_text_edits("abcd", &[edit((0, 3), (0, 1), "x")]),
            Err(TextEditError::ReversedRange)
        );
        assert_eq!(
            apply_text_edits("abcd", &[edit((0, 0), (0, 0), "x\r")]),
            Err(TextEditError::CarriageReturnInText)
        );
        assert_eq!(
            apply_text_edits("abcd", &[edit((1, 0), (1, 0), "x")]),
            Err(TextEditError::PositionOutsideDocument)
        );
        assert_eq!(
            apply_text_edits("abcd", &[edit((0, 0), (0, 5), "x")]),
            Err(TextEditError::PositionOutsideDocument)
        );
    }

    #[test]
    fn text_edits_reject_more_than_the_edit_cap() {
        let at_cap: Vec<TextEdit> =
            (0..MAX_TEXT_EDITS).map(|index| edit((0, index), (0, index), "x")).collect();
        let base = "a".repeat(MAX_TEXT_EDITS);
        assert_eq!(apply_text_edits(&base, &at_cap).unwrap().len(), 2 * MAX_TEXT_EDITS);

        let over_cap: Vec<TextEdit> =
            (0..=MAX_TEXT_EDITS).map(|index| edit((0, index), (0, index), "x")).collect();
        assert_eq!(apply_text_edits(&base, &over_cap), Err(TextEditError::TooManyEdits));
    }

    #[test]
    fn text_edits_apply_across_lines_and_at_the_document_end() {
        let content = apply_text_edits(
            "a\n\nbc\nd",
            &[edit((0, 0), (0, 1), "A"), edit((1, 0), (1, 0), "-"), edit((2, 1), (3, 1), "X"), edit((3, 1), (3, 1), "!")],
        )
        .unwrap();
        assert_eq!(content, "A\n-\nbX!");
    }

    #[test]
    fn many_edits_over_a_large_document_apply_in_linear_time() {
        let lines = 1_000_000;
        let base = "x\n".repeat(lines);
        let edits: Vec<TextEdit> = (0..1_000)
            .map(|index| {
                let line = index * (lines / 1_000);
                edit((line, 0), (line, 1), "yy")
            })
            .collect();

        let started = std::time::Instant::now();
        let content = apply_text_edits(&base, &edits).unwrap();
        let elapsed = started.elapsed();

        assert_eq!(content.len(), base.len() + 1_000);
        assert!(content.starts_with("yy\nx\n"));
        assert!(elapsed < std::time::Duration::from_secs(5), "took {elapsed:?}");
    }

    #[test]
    fn many_edits_on_one_long_line_apply_in_linear_time() {
        let base = "ab".repeat(500_000);
        let edits: Vec<TextEdit> = (0..1_000)
            .map(|index| edit((0, index * 1_000), (0, index * 1_000 + 1), "Z"))
            .collect();

        let started = std::time::Instant::now();
        let content = apply_text_edits(&base, &edits).unwrap();
        let elapsed = started.elapsed();

        assert_eq!(content.len(), base.len());
        assert!(content.starts_with("Zb"));
        assert!(elapsed < std::time::Duration::from_secs(5), "took {elapsed:?}");
    }
}
