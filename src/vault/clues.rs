use std::collections::HashMap;

use super::{V2Result, V2VaultError, VaultRuntime, v2_search_error};
use crate::api_types::{ClueCandidate, ClueRequest, ClueResponse, ClueSource, V2ApiErrorKind};

const MAX_CANDIDATES: u16 = 10;
const MAX_CLOSE: usize = 8;
const MAX_DROPPED: usize = 512;

impl VaultRuntime {
    pub fn clues(&self, request: &ClueRequest) -> V2Result<ClueResponse> {
        validate(request)
            .map_err(|message| V2VaultError::Api(V2ApiErrorKind::BadRequest { message: message.to_string() }))?;
        let _op = self.lock_op();
        let (notes, settings) = {
            let catalog = self.lock_catalog();
            (catalog.live_notes()?, catalog.settings()?)
        };
        let found = self.search.lock().expect("search mutex poisoned").clues(
            &request.fragments.join(" "),
            &request.close,
            &request.dropped,
            usize::from(request.limit),
            &notes,
            &settings,
        );
        self.persist_search_status();
        let found = found.map_err(v2_search_error)?;
        let updated = notes
            .iter()
            .map(|note| (note.note_id.as_str(), note.updated_at_ms))
            .collect::<HashMap<_, _>>();
        let catalog = self.lock_catalog();
        let mut candidates = Vec::with_capacity(found.candidates.len());
        for clue in found.candidates {
            let provenance = catalog.provenance(&clue.note_id)?;
            candidates.push(ClueCandidate {
                updated_at_ms: updated[clue.note_id.as_str()],
                source: provenance.source.map(|name| ClueSource {
                    name,
                    url: provenance.original_url,
                    captured_at_ms: provenance.captured_at_ms,
                }),
                note_id: clue.note_id,
                title: clue.title,
                path: clue.path,
                image: clue.image,
                phrase: clue.phrase,
                missing: clue.missing,
            });
        }
        Ok(ClueResponse { candidates, probably_absent: found.probably_absent })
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
        assert_eq!(trip.image.as_deref(), Some("plantation.webp"));
        assert_eq!(trip.phrase.as_deref(), Some("Walked a Brazil plantation where coffee dried on patios."));

        hunt.dropped = first.candidates.iter().map(|candidate| candidate.note_id.clone()).collect();
        let second = vault.clues(&hunt).unwrap();
        assert_eq!(second.candidates.len(), 1, "{second:?}");
        assert!(paths(&second).iter().all(|path| !paths(&first).contains(path)));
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
