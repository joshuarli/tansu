use super::{V2Result, V2VaultError, VaultRuntime, v2_search_error};
use crate::Error;
use crate::api_types::{
    ClueCandidate, CluePassage, ClueRequest, ClueResponse, ClueSource, V2ApiErrorKind, V2SourceRange,
};
use tansu_search::Passage;

const MAX_CANDIDATES: u16 = 10;
const MAX_CLOSE: usize = 8;
const MAX_DROPPED: usize = 512;

impl VaultRuntime {
    pub fn clues(&self, request: &ClueRequest) -> V2Result<ClueResponse> {
        validate(request)
            .map_err(|message| V2VaultError::Api(V2ApiErrorKind::BadRequest { message: message.to_string() }))?;
        let _op = self.lock_op();
        let found = {
            let catalog = self.lock_catalog();
            let settings = catalog.settings()?;
            self.search.lock().expect("search mutex poisoned").clues(
                &request.fragments.join(" "),
                &request.close,
                &request.dropped,
                usize::from(request.limit),
                &catalog,
                &settings,
            )
        };
        self.persist_search_status();
        let found = found.map_err(v2_search_error)?;
        let catalog = self.lock_catalog();
        let mut candidates = Vec::with_capacity(found.candidates.len());
        for clue in found.candidates {
            let note = catalog
                .note_by_id(&clue.note_id)?
                .ok_or_else(|| Error::NotFound(clue.note_id.clone()))?;
            let provenance = catalog.provenance(&clue.note_id)?;
            candidates.push(ClueCandidate {
                revision: note.seq,
                updated_at_ms: note.updated_at_ms,
                source: provenance.source.map(|name| ClueSource {
                    name,
                    url: provenance.original_url,
                    captured_at_ms: provenance.captured_at_ms,
                }),
                note_id: clue.note_id,
                title: clue.title,
                path: clue.path,
                image: clue.image.map(clue_passage),
                phrase: clue.phrase.map(clue_passage),
                missing: clue.missing,
            });
        }
        Ok(ClueResponse {
            candidates,
            words: found.words,
            probably_absent: found.probably_absent,
        })
    }
}

fn clue_passage(passage: Passage) -> CluePassage {
    CluePassage {
        text: passage.text,
        source_range: V2SourceRange {
            start_utf16: passage.range.start(),
            end_utf16: passage.range.end(),
        },
    }
}

fn validate(request: &ClueRequest) -> Result<(), &'static str> {
    if request.fragments.iter().all(|fragment| fragment.trim().is_empty()) {
        return Err("a clue request needs at least one fragment");
    }
    if request.limit == 0 || request.limit > MAX_CANDIDATES {
        return Err("a clue request asks for 1 to 10 candidates");
    }
    if request.close.len() > MAX_CLOSE {
        return Err("a clue request names at most 8 close notes");
    }
    if request.dropped.len() > MAX_DROPPED {
        return Err("a clue request names at most 512 dropped notes");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::api_types::IngestItem;
    use crate::vault::{SearchJob, tests::test_vault_with_notes};

    fn request(fragments: &[&str]) -> ClueRequest {
        ClueRequest {
            fragments: fragments.iter().map(ToString::to_string).collect(),
            close: Vec::new(),
            dropped: Vec::new(),
            limit: 2,
        }
    }

    fn paths(response: &ClueResponse) -> Vec<&str> {
        response.candidates.iter().map(|candidate| candidate.path.as_str()).collect()
    }

    fn coffee_vault() -> VaultRuntime {
        test_vault_with_notes(&[
            ("Santos.md", "# Santos\n\nBrazil coffee with a chocolate finish, roasted dark by Marta.\n"),
            ("Cerrado.md", "# Cerrado\n\nBrazil coffee with a chocolate finish, roasted dark by Paulo.\n"),
            ("Trip.md", "# Trip\n\n![[plantation.webp|350]]\n\nWalked a Brazil plantation where coffee dried on patios.\n"),
            ("Espresso.md", "# Espresso\n\nDescale the machine monthly, then flush the boiler twice.\n"),
            ("Boiler.md", "# Boiler\n\nThe machine boiler gasket needs descale powder and a flush.\n"),
        ])
    }

    #[test]
    fn the_first_faces_differ_and_feedback_moves_the_next_ones() {
        let vault = coffee_vault();
        let mut hunt = request(&["coffee", "brazil"]);
        let first = vault.clues(&hunt).unwrap();
        assert_eq!(first.candidates.len(), 2);
        assert!(paths(&first).contains(&"Trip.md"), "{first:?}");
        assert!(!first.probably_absent);
        let trip = first.candidates.iter().find(|candidate| candidate.path == "Trip.md").unwrap();
        assert_eq!(
            trip.image,
            Some(CluePassage {
                text: "plantation.webp".to_string(),
                source_range: V2SourceRange { start_utf16: 8, end_utf16: 32 },
            }),
        );
        assert_eq!(
            trip.phrase,
            Some(CluePassage {
                text: "Walked a Brazil plantation where coffee dried on patios.".to_string(),
                source_range: V2SourceRange { start_utf16: 34, end_utf16: 90 },
            }),
        );

        hunt.dropped = first.candidates.iter().map(|candidate| candidate.note_id.clone()).collect();
        let second = vault.clues(&hunt).unwrap();
        assert_eq!(second.candidates.len(), 1, "{second:?}");
        assert!(paths(&second).iter().all(|path| !paths(&first).contains(path)));
    }

    fn first_phrase(vault: &VaultRuntime, fragments: &[&str]) -> String {
        let response = vault.clues(&request(fragments)).unwrap();
        response.candidates[0].phrase.clone().expect("the note has a sentence").text
    }

    #[test]
    fn the_phrase_shown_holds_the_words_typed() {
        let vault = test_vault_with_notes(&[(
            "Kitchen.md",
            "# Kitchen\n\nThe zinc quokka xylophone outshines every marzipan zeppelin.\n\nToast the walnut halves until they smell sweet.\n",
        )]);
        assert_eq!(first_phrase(&vault, &["kitchen"]), "The zinc quokka xylophone outshines every marzipan zeppelin.");
        assert_eq!(first_phrase(&vault, &["walnut"]), "Toast the walnut halves until they smell sweet.");
        assert_eq!(first_phrase(&vault, &["kitchen", "waln"]), "Toast the walnut halves until they smell sweet.");
    }

    #[test]
    fn a_word_still_being_typed_is_not_missing() {
        let vault = coffee_vault();
        let response = vault.clues(&request(&["brazil cof"])).unwrap();
        assert!(!response.probably_absent);
        assert!(response.candidates.iter().all(|candidate| candidate.missing.is_empty()), "{response:?}");
    }

    #[test]
    fn suggested_words_split_the_matching_notes() {
        let response = coffee_vault().clues(&request(&["machine coffee"])).unwrap();
        assert!(response.words.contains(&"chocolate".to_string()), "{response:?}");
        assert!(response.words.iter().all(|word| !["machine", "coffee", "marta"].contains(&word.as_str())), "{response:?}");
    }

    #[test]
    fn a_close_note_brings_notes_the_fragments_miss() {
        let vault = coffee_vault();
        let mut hunt = request(&["espresso"]);
        let espresso = vault.clues(&hunt).unwrap();
        assert_eq!(paths(&espresso), ["Espresso.md"]);
        hunt.close = vec![espresso.candidates[0].note_id.clone()];
        assert_eq!(paths(&vault.clues(&hunt).unwrap())[0], "Boiler.md");
    }

    #[test]
    fn fragments_no_note_covers_are_probably_absent() {
        let vault = coffee_vault();
        let response = vault.clues(&request(&["coffee kayaking glacier permit"])).unwrap();
        assert!(response.probably_absent);
        assert!(response.candidates.iter().all(|candidate| candidate.missing.contains(&"kayaking".to_string())));
    }

    #[test]
    fn an_imported_note_shows_its_source() {
        let vault = test_vault_with_notes(&[]);
        vault
            .ingest_item(&IngestItem {
                source: "youtube".to_string(),
                external_id: "abc".to_string(),
                title: "Salmon".to_string(),
                url: Some("https://www.youtube.com/watch?v=abc".to_string()),
                captured_at_ms: 1_700_000_000_000,
                markdown: "# Salmon\n\nAsk the fishmonger for sockeye.\n".to_string(),
            })
            .unwrap();
        assert!(vault.run_search_job(SearchJob::Rebuild));
        let response = vault.clues(&request(&["fishmonger"])).unwrap();
        assert_eq!(
            response.candidates[0].source,
            Some(ClueSource {
                name: "youtube".to_string(),
                url: Some("https://www.youtube.com/watch?v=abc".to_string()),
                captured_at_ms: Some(1_700_000_000_000),
            }),
        );
    }

    #[test]
    fn out_of_bounds_requests_are_refused() {
        let vault = test_vault_with_notes(&[]);
        for bad in [
            request(&[" "]),
            ClueRequest { limit: 0, ..request(&["a"]) },
            ClueRequest { limit: 11, ..request(&["a"]) },
            ClueRequest { close: vec!["n".to_string(); 9], ..request(&["a"]) },
            ClueRequest { dropped: vec!["n".to_string(); 513], ..request(&["a"]) },
            request(&[&"x".repeat(1025)]),
        ] {
            assert!(matches!(vault.clues(&bad), Err(V2VaultError::Api(V2ApiErrorKind::BadRequest { .. }))));
        }
    }
}
