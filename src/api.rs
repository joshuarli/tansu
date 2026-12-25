pub(crate) mod client;
mod mcp;

use crate::api_types::{
    BrowserReport, BrowserReportResponse, ClueRequest, ReadNotesRequest, RecoverNoteRequest, RecoverNoteResponse, SaveLinkRequest, SearchHunt, V2ApiErrorKind, V2ApiErrorResponse,
    V2CreateNoteRequest, V2DeleteNoteRequest, V2RenameNoteRequest, V2RestoreConflictRequest,
    V2RestoreRevisionRequest, V2SaveNoteDeltaRequest, V2SaveNoteRequest, V2SearchRequest,
    V2SettingsRequest,
};
use crate::app::App;
use crate::http::{HttpRequest, HttpResponse};
use crate::telemetry::{self, BrowserReportError};
use crate::vault::V2VaultError;
use crate::{Error, Result};
use std::time::Instant;

const TELEMETRY_PATH: &str = "/api/v2/telemetry";

#[derive(deser::Serialize)]
struct HealthResponse {
    ok: bool,
    #[deser(rename = "apiVersion")]
    api_version: u8,
    initialized: bool,
    release: Option<String>,
    version: String,
}

pub fn handle_v2_api(app: &App, request: &HttpRequest, request_id: &str) -> HttpResponse {
    dispatch_v2_api(app, request).unwrap_or_else(|error| v2_vault_error_response(error, request_id))
}

pub(crate) fn http_operation(method: &str, path: &str) -> &'static str {
    if path == "/api/v2/health" {
        return "http.health";
    }
    if path == "/api/v2/bootstrap" {
        return "http.bootstrap";
    }
    if path == TELEMETRY_PATH {
        return "http.telemetry";
    }
    if path.starts_with("/api/v2/auth/") {
        return "http.auth";
    }
    if let Some(route) = path.strip_prefix(client::PATH) {
        return match route {
            "/items" => "http.client.items",
            "/items/known" => "http.client.items.known",
            "/imports" => "http.client.imports.save",
            "/imports/claim" => "http.client.imports.claim",
            "/mcp" => "http.client.mcp",
            _ if route.starts_with("/sources") => match route.rsplit('/').next() {
                Some("claim") => "http.client.sources.claim",
                Some("checkpoint") => "http.client.sources.checkpoint",
                Some("finish") => "http.client.sources.finish",
                Some("fail") => "http.client.sources.fail",
                _ => "http.client.sources",
            },
            _ if route.ends_with("/complete") => "http.client.imports.complete",
            _ if route.ends_with("/fail") => "http.client.imports.fail",
            _ => "http.client",
        };
    }
    if path.starts_with("/api/v2/vaults/") {
        if path.ends_with("/bootstrap") {
            return "http.vaults.bootstrap";
        }
        if path.ends_with("/events") {
            return "http.vaults.events";
        }
        if path.ends_with("/imports") {
            return "http.vaults.imports";
        }
        if path.ends_with("/sources") {
            return "http.vaults.sources";
        }
        if method == "GET" && path.ends_with("/tag-suggestions") {
            return "http.vaults.notes.suggest_tags";
        }
        if method == "POST" && path.ends_with("/search") {
            return "http.vaults.search";
        }
        if method == "POST" && path.ends_with("/search/clues") {
            return "http.vaults.search.clues";
        }
        if method == "POST" && path.ends_with("/search/hunts") {
            return "http.vaults.search.hunts";
        }
        if method == "POST" && path.ends_with("/notes/contents") {
            return "http.vaults.notes.contents";
        }
        if method == "POST" && path.ends_with("/notes") {
            return "http.vaults.notes.create";
        }
        if (method == "PUT" || method == "PATCH") && path.contains("/notes/") {
            return "http.vaults.notes.save";
        }
        if method == "GET" && path.contains("/notes/") {
            return "http.vaults.notes.open";
        }
        if method == "GET" && path.ends_with("/notes") {
            return "http.vaults.notes.list";
        }
        if method == "POST" && path.ends_with("/images") {
            return "http.vaults.images.upload";
        }
        if method == "GET" && path.ends_with("/assets") {
            return "http.vaults.assets";
        }
        if method == "GET" && path.ends_with("/settings") {
            return "http.vaults.settings.read";
        }
        if method == "PUT" && path.ends_with("/settings") {
            return "http.vaults.settings.save";
        }
    }
    "http.request"
}

pub(crate) fn v2_api_error_response(error: V2ApiErrorKind, request_id: &str) -> HttpResponse {
    let response = V2ApiErrorResponse { error };
    HttpResponse::json(v2_api_error_status(&response.error), &response)
        .unwrap_or_else(|_| HttpResponse::text(500, &format!("internal serialization error: {request_id}")))
}

fn v2_vault_error_response(error: V2VaultError, request_id: &str) -> HttpResponse {
    let error = match error {
        V2VaultError::Api(error) => error,
        V2VaultError::Internal(Error::BadRequest(message)) => V2ApiErrorKind::BadRequest { message },
        V2VaultError::Internal(_) => V2ApiErrorKind::Internal {
            request_id: request_id.to_string(),
        },
    };
    v2_api_error_response(error, request_id)
}

fn v2_api_error_status(error: &V2ApiErrorKind) -> u16 {
    match error {
        V2ApiErrorKind::VaultNotFound { .. }
        | V2ApiErrorKind::NoteNotFound { .. }
        | V2ApiErrorKind::RevisionNotFound { .. }
        | V2ApiErrorKind::ConflictDraftNotFound { .. }
        | V2ApiErrorKind::AssetNotFound { .. } => 404,
        V2ApiErrorKind::PathInvalid { .. }
        | V2ApiErrorKind::SourceHashMismatch { .. }
        | V2ApiErrorKind::BadRequest { .. } => 400,
        V2ApiErrorKind::ServerInstanceMismatch { .. }
        | V2ApiErrorKind::EpochChanged { .. }
        | V2ApiErrorKind::ApiVersionUnsupported { .. }
        | V2ApiErrorKind::MutationIdReuse { .. }
        | V2ApiErrorKind::ImportLeaseLost { .. }
        | V2ApiErrorKind::SourceLeaseLost { .. }
        | V2ApiErrorKind::PathCollision { .. }
        | V2ApiErrorKind::SaveConflict { .. }
        | V2ApiErrorKind::UnresolvedNote { .. }
        | V2ApiErrorKind::PendingMaterialization { .. }
        | V2ApiErrorKind::NoteIdTaken { .. }
        | V2ApiErrorKind::RevisionMismatch { .. }
        | V2ApiErrorKind::DiskHashMismatch { .. } => 409,
        V2ApiErrorKind::RequestTooLarge { .. } => 413,
        V2ApiErrorKind::AuthRequired => 401,
        V2ApiErrorKind::Forbidden
        | V2ApiErrorKind::CsrfRejected
        | V2ApiErrorKind::OriginRejected => 403,
        V2ApiErrorKind::RateLimited { .. } => 429,
        V2ApiErrorKind::NotImplemented => 501,
        V2ApiErrorKind::VaultUnavailable { .. } => 503,
        V2ApiErrorKind::Internal { .. } => 500,
    }
}

pub(crate) fn validate_v2_server_instance(
    app: &App,
    headers: &[(String, String)],
) -> std::result::Result<(), V2ApiErrorKind> {
    let values = headers
        .iter()
        .filter(|(name, _)| name.eq_ignore_ascii_case("x-tansu-server-instance"))
        .map(|(_, value)| value.as_str())
        .collect::<Vec<_>>();
    let received = match values.as_slice() {
        [received] => *received,
        [] => "",
        _ => "<multiple>",
    };
    if received == app.server_instance_id() {
        return Ok(());
    }
    let mut received = received.to_string();
    if received.len() > 256 {
        let mut boundary = 256;
        while !received.is_char_boundary(boundary) {
            boundary -= 1;
        }
        received.truncate(boundary);
    }
    Err(V2ApiErrorKind::ServerInstanceMismatch {
        expected: app.server_instance_id().to_string(),
        received,
    })
}

pub(crate) fn validate_v2_epoch(
    epoch: &str,
    headers: &[(String, String)],
) -> std::result::Result<(), V2ApiErrorKind> {
    let mut received = headers.iter().filter(|(name, _)| name.eq_ignore_ascii_case("x-tansu-vault-epoch"));
    if received.all(|(_, value)| value == epoch) {
        return Ok(());
    }
    Err(V2ApiErrorKind::EpochChanged { epoch: epoch.to_string() })
}

fn dispatch_v2_api(app: &App, request: &HttpRequest) -> std::result::Result<HttpResponse, V2VaultError> {
    let path = request.path.split_once('?').map_or(request.path.as_str(), |(path, _)| path);
    if path == "/api/v2/health" {
        let initialized = !app.setup_mode();
        let health = HealthResponse {
            ok: initialized,
            api_version: 2,
            initialized,
            release: app.release().map(str::to_owned),
            version: env!("CARGO_PKG_VERSION").to_string(),
        };
        return v2_json(if initialized { 200 } else { 503 }, &health, "health");
    }
    if path == "/api/v2/bootstrap" {
        return v2_json(200, &app.v2_bootstrap(), "bootstrap");
    }
    if path == TELEMETRY_PATH && request.method == "POST" {
        let report = parse_v2_body::<BrowserReport>(&request.body)?;
        let accepted = telemetry::record_browser(report).map_err(|error| {
            V2VaultError::Api(match error {
                BrowserReportError::Invalid(message) => V2ApiErrorKind::BadRequest { message: message.to_string() },
                BrowserReportError::Full { retry_after_ms } => V2ApiErrorKind::RateLimited { retry_after_ms },
            })
        })?;
        return v2_json(200, &BrowserReportResponse { accepted }, "telemetry");
    }
    validate_v2_server_instance(app, &request.headers).map_err(V2VaultError::Api)?;
    let rest = path.strip_prefix("/api/v2/vaults/").ok_or_else(|| {
        V2VaultError::Api(V2ApiErrorKind::NotImplemented)
    })?;
    let (vault_id, route) = rest.split_once('/').ok_or_else(|| {
        V2VaultError::Api(V2ApiErrorKind::NotImplemented)
    })?;
    let vault_id = decode_path_segment(vault_id).map_err(V2VaultError::Api)?;
    let vault = app.vault_by_id(&vault_id)
        .map_err(|error| map_v2_vault_lookup_error(error, &vault_id))?;
    let decoded_parts = route
        .split('/')
        .map(decode_path_segment)
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(V2VaultError::Api)?;
    let parts = decoded_parts.iter().map(String::as_str).collect::<Vec<_>>();
    let method = request.method.as_str();
    if !matches!(parts.as_slice(), ["bootstrap"] | ["notes", _, "recover"]) {
        validate_v2_epoch(vault.epoch(), &request.headers).map_err(V2VaultError::Api)?;
    }
    match (method, parts.as_slice()) {
        ("GET", ["bootstrap"]) => v2_json(200, &vault.v2_vault_bootstrap()?, "vault bootstrap"),
        ("GET", ["notes"]) => v2_json(200, &vault.v2_notes()?, "note list"),
        ("GET", ["notes", note_id]) => v2_json(200, &vault.v2_open_note(note_id)?, "note document"),
        ("POST", ["notes"]) => {
            let body = parse_v2_body::<V2CreateNoteRequest>(&request.body)?;
            v2_json(201, &vault.v2_create_note(body)?, "created note")
        }
        ("POST", ["notes", "contents"]) => {
            let body = parse_v2_body::<ReadNotesRequest>(&request.body)?;
            v2_json(200, &vault.read_notes(&body.note_ids)?, "note documents")
        }
        ("PUT", ["notes", note_id]) => {
            let body = parse_v2_body::<V2SaveNoteRequest>(&request.body)?;
            let content_bytes = body.content.len() as u64;
            let started = Instant::now();
            let saved = record_operation("note.save", started, |_| vec![("content_bytes", content_bytes)], vault.v2_save_note(note_id, body))?;
            v2_json(200, &saved, "saved note")
        }
        ("PATCH", ["notes", note_id]) => {
            let body = parse_v2_body::<V2SaveNoteDeltaRequest>(&request.body)?;
            let edits = body.edits.len() as u64;
            let started = Instant::now();
            let saved = record_operation("note.save", started, |_| vec![("edits", edits)], vault.v2_save_note_delta(note_id, body))?;
            v2_json(200, &saved, "saved note delta")
        }
        ("POST", ["notes", note_id, "rename"]) => {
            let body = parse_v2_body::<V2RenameNoteRequest>(&request.body)?;
            v2_json(200, &vault.v2_rename_note(note_id, body)?, "renamed note")
        }
        ("POST", ["notes", note_id, "recover"]) => {
            let body = parse_v2_body::<RecoverNoteRequest>(&request.body)?;
            let started = Instant::now();
            let outcome = record_operation("note.recover", started, |_| Vec::new(), vault.recover_note(note_id, &body))?;
            v2_json(200, &RecoverNoteResponse { outcome }, "recovered note")
        }
        ("DELETE", ["notes", note_id]) => {
            let body = parse_v2_body::<V2DeleteNoteRequest>(&request.body)?;
            v2_json(200, &vault.v2_delete_note(note_id, body)?, "deleted note")
        }
        ("GET", ["notes", note_id, "preview"]) => {
            v2_json(200, &vault.v2_note_preview(note_id)?, "note preview")
        }
        ("GET", ["notes", note_id, "revisions"]) => {
            v2_json(200, &vault.v2_list_revisions(note_id)?, "revision list")
        }
        ("GET", ["notes", note_id, "revisions", revision]) => {
            v2_json(200, &vault.v2_open_revision(note_id, parse_v2_id(revision)?)?, "revision")
        }
        ("POST", ["notes", note_id, "revisions", revision, "restore"]) => {
            let body = parse_v2_body::<V2RestoreRevisionRequest>(&request.body)?;
            v2_json(200, &vault.v2_restore_revision(note_id, parse_v2_id(revision)?, body)?, "restored revision")
        }
        ("GET", ["notes", note_id, "conflicts", draft_id]) => {
            v2_json(200, &vault.v2_open_conflict_draft(note_id, parse_v2_id(draft_id)?)?, "conflict draft")
        }
        ("POST", ["notes", note_id, "conflicts", draft_id, "restore"]) => {
            let body = parse_v2_body::<V2RestoreConflictRequest>(&request.body)?;
            v2_json(200, &vault.v2_restore_conflict(note_id, parse_v2_id(draft_id)?, body)?, "restored conflict")
        }
        ("GET", ["notes", note_id, "tag-suggestions"]) => {
            v2_json(200, &vault.suggest_tags(note_id)?, "tag suggestions")
        }
        ("GET", ["imports"]) => v2_json(200, &vault.recent_imports()?, "import list"),
        ("POST", ["imports"]) => {
            let body = parse_v2_body::<SaveLinkRequest>(&request.body)?;
            v2_json(200, &vault.save_link(&body.url)?, "saved link")
        }
        ("GET", ["sources"]) => v2_json(200, &vault.sources()?, "source list"),
        ("GET", ["settings"]) => v2_json(200, &vault.v2_settings()?, "settings"),
        ("PUT", ["settings"]) => {
            let body = parse_v2_body::<V2SettingsRequest>(&request.body)?;
            v2_json(200, &vault.v2_save_settings(body)?, "saved settings")
        }
        ("POST", ["search"]) => {
            let body = parse_v2_body::<V2SearchRequest>(&request.body)?;
            let started = Instant::now();
            let results = record_operation("note.search", started, |results: &crate::api_types::V2SearchResponse| vec![("results", results.hits.len() as u64)], vault.v2_search(body))?;
            v2_json(200, &results, "search results")
        }
        ("POST", ["search", "clues"]) => {
            let body = parse_v2_body::<ClueRequest>(&request.body)?;
            let started = Instant::now();
            let clues = record_operation("note.clues", started, |clues: &crate::api_types::ClueResponse| vec![("candidates", clues.candidates.len() as u64)], vault.clues(&body))?;
            v2_json(200, &clues, "search clues")
        }
        ("POST", ["search", "hunts"]) => {
            let hunt = parse_v2_body::<SearchHunt>(&request.body)?;
            v2_json(200, &vault.record_hunt(&hunt)?, "recorded hunt")
        }
        ("POST", ["images"]) => {
            require_webp(request)?;
            let mutation_id = request_header(request, "x-tansu-mutation-id")?.ok_or_else(|| {
                V2VaultError::Api(V2ApiErrorKind::BadRequest {
                    message: "missing X-Tansu-Mutation-Id".to_string(),
                })
            })?;
            v2_json(201, &vault.v2_upload_image(&mutation_id, &request.body)?, "uploaded image")
        }
        ("GET", ["assets"]) => {
            let name = query_param(&request.path, "name")?.ok_or_else(|| {
                V2VaultError::Api(V2ApiErrorKind::BadRequest {
                    message: "missing asset name".to_string(),
                })
            })?;
            Ok(HttpResponse::bytes(200, "image/webp", vault.v2_read_asset(&name)?))
        }
        _ => Err(V2VaultError::Api(V2ApiErrorKind::NotImplemented)),
    }
}

fn map_v2_vault_lookup_error(error: Error, vault_id: &str) -> V2VaultError {
    match error {
        Error::VaultUnavailable { message, .. } => V2VaultError::Api(V2ApiErrorKind::VaultUnavailable {
            vault_id: vault_id.to_string(),
            message,
        }),
        Error::NotFound(_) => V2VaultError::Api(V2ApiErrorKind::VaultNotFound {
            vault_id: vault_id.to_string(),
        }),
        error => V2VaultError::Internal(error),
    }
}

fn record_operation<T>(
    operation: &'static str,
    started: Instant,
    work: impl FnOnce(&T) -> Vec<(&'static str, u64)>,
    result: std::result::Result<T, V2VaultError>,
) -> std::result::Result<T, V2VaultError> {
    let (outcome, work) = match &result {
        Ok(value) => ("ok", work(value)),
        Err(_) => ("failed", Vec::new()),
    };
    telemetry::record(operation, outcome, started.elapsed().as_millis() as u64, work);
    result
}

fn v2_json<T: deser::Serialize>(status: u16, value: &T, operation: &str) -> std::result::Result<HttpResponse, V2VaultError> {
    HttpResponse::json(status, value).map_err(|error| {
        V2VaultError::Internal(Error::Internal(format!("could not serialize {operation}: {error}")))
    })
}

fn parse_v2_body<T: deser::de::DeserializeOwned>(body: &[u8]) -> std::result::Result<T, V2VaultError> {
    deser_json::from_slice(body).map_err(|error| {
        V2VaultError::Api(V2ApiErrorKind::BadRequest { message: error.to_string() })
    })
}

fn parse_v2_id(value: &str) -> std::result::Result<i64, V2VaultError> {
    value.parse().map_err(|_| {
        V2VaultError::Api(V2ApiErrorKind::BadRequest {
            message: "resource id must be a signed integer".to_string(),
        })
    })
}

pub(crate) fn decode_path_segment(value: &str) -> std::result::Result<String, V2ApiErrorKind> {
    let decoded = percent_decode_bytes(value, false)?;
    if decoded.contains('/') || decoded.contains('\\') || decoded.is_empty() {
        return Err(V2ApiErrorKind::BadRequest {
            message: "invalid path segment".to_string(),
        });
    }
    Ok(decoded)
}

fn require_webp(request: &HttpRequest) -> std::result::Result<(), V2VaultError> {
    if request_header(request, "content-type")?.as_deref() == Some("image/webp") {
        return Ok(());
    }
    Err(V2VaultError::Api(V2ApiErrorKind::BadRequest {
        message: "image upload requires Content-Type: image/webp".to_string(),
    }))
}

fn request_header(request: &HttpRequest, name: &str) -> std::result::Result<Option<String>, V2VaultError> {
    let mut values = request.headers.iter().filter(|(header, _)| header.eq_ignore_ascii_case(name));
    let value = values.next().map(|(_, value)| value.clone());
    if values.next().is_some() {
        return Err(V2VaultError::Api(V2ApiErrorKind::BadRequest {
            message: format!("duplicate {name} header"),
        }));
    }
    Ok(value)
}

fn query_param(path: &str, key: &str) -> Result<Option<String>> {
    let Some(query) = path.split_once('?').map(|(_, query)| query) else {
        return Ok(None);
    };
    let mut found = None;
    for pair in query.split('&') {
        let (name, value) = pair.split_once('=').unwrap_or((pair, ""));
        if name == key {
            if found.is_some() {
                return Err(Error::BadRequest(format!("duplicate query parameter {key}")));
            }
            found = Some(percent_decode(value)?);
        }
    }
    Ok(found)
}

fn percent_decode(value: &str) -> Result<String> {
    percent_decode_bytes(value, true).map_err(|error| match error {
        V2ApiErrorKind::BadRequest { message } => Error::BadRequest(message),
        _ => unreachable!(),
    })
}

fn percent_decode_bytes(value: &str, plus_as_space: bool) -> std::result::Result<String, V2ApiErrorKind> {
    let mut decoded = Vec::with_capacity(value.len());
    let bytes = value.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        let byte = bytes[index];
        if byte == b'%' {
            if index + 2 >= bytes.len() {
                return Err(V2ApiErrorKind::BadRequest { message: "invalid percent encoding".to_string() });
            }
            let hex = std::str::from_utf8(&bytes[index + 1..index + 3]).ok();
            let decoded_byte = hex.and_then(|hex| u8::from_str_radix(hex, 16).ok()).ok_or_else(|| {
                V2ApiErrorKind::BadRequest { message: "invalid percent encoding".to_string() }
            })?;
            decoded.push(decoded_byte);
            index += 3;
            continue;
        }
        decoded.push(if plus_as_space && byte == b'+' { b' ' } else { byte });
        index += 1;
    }
    String::from_utf8(decoded).map_err(|_| V2ApiErrorKind::BadRequest {
        message: "query parameter is not valid UTF-8".to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::{Config, ConfigStore, VaultConfig};
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn health_reports_the_running_release_and_setup_is_not_ready() {
        let fixture = app_fixture(&[("One", &[("one.md", "# One\n")])]);
        let app = fixture.app().with_release(Some("9df651c1a2b3".to_owned()));
        let ready = handle_v2_api(&app, &v2_request("GET", "/api/v2/health", None, &[], &[]), "health");
        assert_eq!(ready.status(), 200);
        let body = String::from_utf8_lossy(ready.body());
        assert!(body.contains(r#""ok":true"#), "{body}");
        assert!(body.contains(r#""initialized":true"#), "{body}");
        assert!(body.contains(r#""release":"9df651c1a2b3""#), "{body}");
        assert!(body.contains(r#""apiVersion":2"#), "{body}");
        assert!(body.contains(r#""version":"#), "{body}");

        let root = tempfile::tempdir().unwrap();
        let store = ConfigStore::open(&root.path().join("settings.sqlite3")).unwrap();
        let setup = App::setup_only(store).with_release(Some("setup-release".to_owned()));
        let not_ready = handle_v2_api(&setup, &v2_request("GET", "/api/v2/health", None, &[], &[]), "health");
        assert_eq!(not_ready.status(), 503);
        let body = String::from_utf8_lossy(not_ready.body());
        assert!(body.contains(r#""ok":false"#), "{body}");
        assert!(body.contains(r#""initialized":false"#), "{body}");
        assert!(body.contains(r#""release":"setup-release""#), "{body}");
    }

    #[test]
    fn query_params_decode_plus_and_reject_bad_hex() {
        assert_eq!(
            query_param("/api/v2/vaults/vault-1/assets?name=alpha+beta%2Fgamma", "name").unwrap(),
            Some("alpha beta/gamma".to_string())
        );
        assert!(
            query_param("/api/v2/vaults/vault-1/assets?name=%zz", "name")
                .unwrap_err()
                .to_string()
                .contains("invalid percent encoding")
        );
        assert_eq!(query_param("/api/v2/vaults/vault-1/assets?name=alpha", "missing").unwrap(), None);
    }

    #[test]
    fn vault_lookup_maps_not_found_unavailable_and_internal() {
        assert!(matches!(
            map_v2_vault_lookup_error(Error::NotFound("lookup".to_string()), "vault-1"),
            V2VaultError::Api(V2ApiErrorKind::VaultNotFound { vault_id }) if vault_id == "vault-1"
        ));
        assert!(matches!(
            map_v2_vault_lookup_error(
                Error::VaultUnavailable {
                    vault_id: "vault-1".to_string(),
                    message: "disk".to_string(),
                },
                "vault-1",
            ),
            V2VaultError::Api(V2ApiErrorKind::VaultUnavailable { vault_id, message })
                if vault_id == "vault-1" && message == "disk"
        ));
        assert!(matches!(
            map_v2_vault_lookup_error(Error::Internal("database unavailable".to_string()), "vault-1"),
            V2VaultError::Internal(Error::Internal(message)) if message == "database unavailable"
        ));
    }

    #[test]
    fn v2_routes_check_server_vault_note_and_revision_identities() {
        let fixture = app_fixture(&[("One", &[("one.md", "# One\n")])]);
        let app = fixture.app();
        let server_id = app.server_instance_id().to_string();
        let vault_id = app.v2_bootstrap().vaults[0].vault_id.clone();

        let bootstrap = handle_v2_api(&app, &v2_request("GET", "/api/v2/bootstrap", None, &[], &[]), "req-1");
        assert_eq!(bootstrap.status(), 200);
        let bootstrap_body: crate::api_types::V2BootstrapResponse = deser_json::from_slice(bootstrap.body()).unwrap();
        assert_eq!(bootstrap_body.server_instance_id, server_id);

        let mismatch = handle_v2_api(
            &app,
            &v2_request(
                "GET",
                "/api/v2/vaults/missing/bootstrap",
                Some("old-server"),
                &[],
                &[],
            ),
            "req-2",
        );
        assert_eq!(mismatch.status(), 409);
        assert!(String::from_utf8_lossy(mismatch.body()).contains("server_instance_mismatch"));

        let unknown_vault = handle_v2_api(
            &app,
            &v2_request("GET", "/api/v2/vaults/missing/bootstrap", Some(&server_id), &[], &[]),
            "req-3",
        );
        assert_eq!(unknown_vault.status(), 404);
        assert!(String::from_utf8_lossy(unknown_vault.body()).contains("vault_not_found"));

        let vault = app.vault_by_id(&vault_id).unwrap();
        let note_id = vault.v2_notes().unwrap()[0].note_id.clone();
        let missing_note = handle_v2_api(
            &app,
            &v2_request(
                "GET",
                &format!("/api/v2/vaults/{vault_id}/notes/missing"),
                Some(&server_id),
                &[],
                &[],
            ),
            "req-4",
        );
        assert_eq!(missing_note.status(), 404);
        assert!(String::from_utf8_lossy(missing_note.body()).contains("note_not_found"));

        let missing_revision = handle_v2_api(
            &app,
            &v2_request(
                "GET",
                &format!("/api/v2/vaults/{vault_id}/notes/{note_id}/revisions/999999"),
                Some(&server_id),
                &[],
                &[],
            ),
            "req-5",
        );
        assert_eq!(missing_revision.status(), 404);
        assert!(String::from_utf8_lossy(missing_revision.body()).contains("revision_not_found"));

        let route_gap = handle_v2_api(
            &app,
            &v2_request(
                "GET",
                &format!("/api/v2/vaults/{vault_id}/unimplemented"),
                Some(&server_id),
                &[],
                &[],
            ),
            "req-6",
        );
        assert_eq!(route_gap.status(), 501);
        assert!(String::from_utf8_lossy(route_gap.body()).contains("not_implemented"));
    }

    #[test]
    fn v2_routes_refuse_an_earlier_epoch_until_the_client_recovers() {
        let fixture = app_fixture(&[("One", &[("one.md", "# One\n")])]);
        let (server_id, vault_id, earlier) = {
            let app = fixture.app();
            let vault_id = app.v2_bootstrap().vaults[0].vault_id.clone();
            let epoch = app.vault_by_id(&vault_id).unwrap().epoch().to_string();
            (app.server_instance_id().to_string(), vault_id, epoch)
        };
        let (_, resolved) =
            crate::config::initialize_state_layout(&fixture.config.data_root, &fixture.config.vaults).unwrap();
        let mut catalog = crate::catalog::Catalog::open_current(&resolved[0].state_path.join("vault.db")).unwrap();
        catalog.request_new_epoch().unwrap();
        drop(catalog);
        let app = fixture.app();
        let send = |method: &str, route: &str, epochs: &[&str], body: &[u8]| {
            let headers: Vec<_> =
                epochs.iter().map(|epoch| ("X-Tansu-Vault-Epoch".to_string(), (*epoch).to_string())).collect();
            let path = format!("/api/v2/vaults/{vault_id}/{route}");
            handle_v2_api(&app, &v2_request(method, &path, Some(&server_id), body, &headers), "req")
        };

        let bootstrap = send("GET", "bootstrap", &[&earlier], &[]);
        assert_eq!(bootstrap.status(), 200);
        let bootstrap: crate::api_types::V2VaultBootstrapResponse = deser_json::from_slice(bootstrap.body()).unwrap();
        let current = bootstrap.epoch.as_str();
        assert_ne!(current, earlier);

        assert_eq!(send("GET", "notes", &[], &[]).status(), 200);
        assert_eq!(send("GET", "notes", &[current], &[]).status(), 200);
        for epochs in [&[earlier.as_str()][..], &[current, &earlier]] {
            let refused = send("GET", "notes", epochs, &[]);
            assert_eq!(refused.status(), 409);
            let body = String::from_utf8_lossy(refused.body());
            assert!(body.contains("epoch_changed") && body.contains(current), "{body}");
        }

        let content = "# Held by one client\n";
        let recover = |epoch: &str, source_hash: &str| {
            let body = deser_value::value!({
                "epoch": epoch,
                "revision": 7,
                "state": { "kind": "live", "path": "held.md", "content": content, "sourceHash": source_hash }
            });
            send("POST", "notes/held-note/recover", &[], deser_json::to_string(&body).unwrap().as_bytes())
        };
        let source_hash = tansu_note_core::source_hash(content);
        assert_eq!(recover(current, &source_hash).status(), 400);
        assert_eq!(recover(&earlier, "blake3-v3:wrong").status(), 400);
        for outcome in ["recovered", "superseded"] {
            let recovered = recover(&earlier, &source_hash);
            assert_eq!(recovered.status(), 200);
            assert!(String::from_utf8_lossy(recovered.body()).contains(outcome));
        }
        assert_eq!(app.vault_by_id(&vault_id).unwrap().v2_open_note("held-note").unwrap().content, content);
    }

    #[test]
    fn v2_preview_route_returns_note_preview() {
        let fixture = app_fixture(&[("One", &[("a.md", "# A\n[[b]]\n"), ("b.md", "---\ntags: [x]\n---\n# B\nbody\n")])]);
        let app = fixture.app();
        let server_id = app.server_instance_id().to_string();
        let vault_id = app.v2_bootstrap().vaults[0].vault_id.clone();
        let vault = app.vault_by_id(&vault_id).unwrap();
        let notes = vault.v2_notes().unwrap();
        let b = notes.iter().find(|n| n.path == "b.md").unwrap().note_id.clone();

        let preview = handle_v2_api(
            &app,
            &v2_request("GET", &format!("/api/v2/vaults/{vault_id}/notes/{b}/preview"), Some(&server_id), &[], &[]),
            "req-2",
        );
        assert_eq!(preview.status(), 200);
        let preview: crate::api_types::V2NotePreview = deser_json::from_slice(preview.body()).unwrap();
        assert_eq!(preview.preview, "# B body");

        let missing = handle_v2_api(
            &app,
            &v2_request("GET", &format!("/api/v2/vaults/{vault_id}/notes/nope/preview"), Some(&server_id), &[], &[]),
            "req-3",
        );
        assert_eq!(missing.status(), 404);
    }

    #[test]
    fn v2_error_responses_keep_status_and_request_context() {
        let cases = [
            (V2ApiErrorKind::AssetNotFound { name: "x.webp".to_string() }, 404),
            (V2ApiErrorKind::BadRequest { message: "bad input".to_string() }, 400),
            (V2ApiErrorKind::MutationIdReuse { mutation_id: "m1".to_string() }, 409),
            (V2ApiErrorKind::RequestTooLarge { limit_bytes: 16 }, 413),
            (V2ApiErrorKind::AuthRequired, 401),
            (V2ApiErrorKind::Forbidden, 403),
            (V2ApiErrorKind::RateLimited { retry_after_ms: 10 }, 429),
            (V2ApiErrorKind::NotImplemented, 501),
            (V2ApiErrorKind::Internal { request_id: "request-1".to_string() }, 500),
        ];

        for (error, status) in cases {
            assert_eq!(v2_api_error_response(error, "fallback").status(), status);
        }

        assert_eq!(
            v2_vault_error_response(
                V2VaultError::Internal(Error::BadRequest("invalid state".to_string())),
                "request-2",
            )
            .status(),
            400
        );
        let internal = v2_vault_error_response(
            V2VaultError::Internal(Error::Internal("private detail".to_string())),
            "request-3",
        );
        assert_eq!(internal.status(), 500);
        assert!(String::from_utf8_lossy(internal.body()).contains("request-3"));
        assert!(!String::from_utf8_lossy(internal.body()).contains("private detail"));
    }

    #[test]
    fn v2_rejects_invalid_routes_bodies_and_image_headers() {
        let fixture = app_fixture(&[("One", &[])]);
        let app = fixture.app();
        let server_id = app.server_instance_id().to_string();
        let vault_id = app.v2_bootstrap().vaults[0].vault_id.clone();
        let vault_path = format!("/api/v2/vaults/{vault_id}");

        let no_server = validate_v2_server_instance(&app, &[]).unwrap_err();
        assert!(matches!(no_server, V2ApiErrorKind::ServerInstanceMismatch { received, .. } if received.is_empty()));
        let duplicate = validate_v2_server_instance(
            &app,
            &[
                ("X-Tansu-Server-Instance".to_string(), server_id.clone()),
                ("x-tansu-server-instance".to_string(), server_id.clone()),
            ],
        )
        .unwrap_err();
        assert!(matches!(duplicate, V2ApiErrorKind::ServerInstanceMismatch { received, .. } if received == "<multiple>"));
        let long_unicode = "三".repeat(100);
        let truncated = validate_v2_server_instance(
            &app,
            &[("X-Tansu-Server-Instance".to_string(), long_unicode)],
        )
        .unwrap_err();
        assert!(matches!(truncated, V2ApiErrorKind::ServerInstanceMismatch { received, .. } if received.len() == 255));

        for path in ["/api/v2/outside", &vault_path] {
            let response = handle_v2_api(
                &app,
                &v2_request("GET", path, Some(&server_id), &[], &[]),
                "request-route",
            );
            assert_eq!(response.status(), 501);
        }
        let invalid_segment = handle_v2_api(
            &app,
            &v2_request(
                "GET",
                &format!("{vault_path}/notes/%GG"),
                Some(&server_id),
                &[],
                &[],
            ),
            "request-segment",
        );
        assert_eq!(invalid_segment.status(), 400);
        let invalid_json = handle_v2_api(
            &app,
            &v2_request(
                "POST",
                &format!("{vault_path}/notes"),
                Some(&server_id),
                b"{",
                &[],
            ),
            "request-json",
        );
        assert_eq!(invalid_json.status(), 400);
        let invalid_revision = handle_v2_api(
            &app,
            &v2_request(
                "GET",
                &format!("{vault_path}/notes/missing/revisions/nope"),
                Some(&server_id),
                &[],
                &[],
            ),
            "request-revision",
        );
        assert_eq!(invalid_revision.status(), 400);
        let wrong_image_type = handle_v2_api(
            &app,
            &v2_request(
                "POST",
                &format!("{vault_path}/images"),
                Some(&server_id),
                b"webp",
                &[],
            ),
            "request-image-type",
        );
        assert_eq!(wrong_image_type.status(), 400);
        let missing_mutation_id = handle_v2_api(
            &app,
            &v2_request(
                "POST",
                &format!("{vault_path}/images"),
                Some(&server_id),
                b"webp",
                &[("Content-Type".to_string(), "image/webp".to_string())],
            ),
            "request-image-id",
        );
        assert_eq!(missing_mutation_id.status(), 400);
        let missing_asset_name = handle_v2_api(
            &app,
            &v2_request("GET", &format!("{vault_path}/assets"), Some(&server_id), &[], &[]),
            "request-asset-name",
        );
        assert_eq!(missing_asset_name.status(), 400);
    }

    #[test]
    fn v2_mutations_replay_and_asset_routes_use_typed_responses() {
        let fixture = app_fixture(&[("One", &[])]);
        let app = fixture.app();
        let server_id = app.server_instance_id().to_string();
        let vault_id = app.v2_bootstrap().vaults[0].vault_id.clone();
        let content = "# Created\n";
        let create = crate::api_types::V2CreateNoteRequest {
            note_id: None,
            mutation_id: "mutation-create".to_string(),
            path: "created.md".to_string(),
            content: content.to_string(),
            source_hash: tansu_note_core::source_hash(content),
        };
        let body = crate::json_bytes(&create).unwrap();
        let path = format!("/api/v2/vaults/{vault_id}/notes");
        let created = handle_v2_api(
            &app,
            &v2_request("POST", &path, Some(&server_id), &body, &[]),
            "req-create",
        );
        assert_eq!(created.status(), 201);
        let first_response = created.body().to_vec();
        let retry = handle_v2_api(
            &app,
            &v2_request("POST", &path, Some(&server_id), &body, &[]),
            "req-retry",
        );
        assert_eq!(retry.body(), first_response);

        let note_id = app.vault_by_id(&vault_id).unwrap().v2_notes().unwrap().remove(0).note_id;
        let contents = handle_v2_api(
            &app,
            &v2_request(
                "POST",
                &format!("{path}/contents"),
                Some(&server_id),
                format!("{{\"noteIds\":[\"{note_id}\"]}}").as_bytes(),
                &[],
            ),
            "req-contents",
        );
        assert_eq!(contents.status(), 200);
        let contents: crate::api_types::ReadNotesResponse = deser_json::from_slice(contents.body()).unwrap();
        assert_eq!(contents.documents[0].content, content);

        let changed_content = "# Changed\n";
        let changed = crate::api_types::V2CreateNoteRequest {
            note_id: None,
            mutation_id: create.mutation_id.clone(),
            path: create.path.clone(),
            content: changed_content.to_string(),
            source_hash: tansu_note_core::source_hash(changed_content),
        };
        let reuse = handle_v2_api(
            &app,
            &v2_request("POST", &path, Some(&server_id), &crate::json_bytes(&changed).unwrap(), &[]),
            "req-reuse",
        );
        assert_eq!(reuse.status(), 409);
        assert!(String::from_utf8_lossy(reuse.body()).contains("mutation_id_reuse"));

        let settings_body = crate::json_bytes(&crate::api_types::V2SettingsRequest {
            mutation_id: "mutation-settings".to_string(),
            settings: crate::api_types::Settings::default(),
        }).unwrap();
        let settings_path = format!("/api/v2/vaults/{vault_id}/settings");
        let settings = handle_v2_api(
            &app,
            &v2_request("PUT", &settings_path, Some(&server_id), &settings_body, &[]),
            "req-settings",
        );
        assert_eq!(settings.status(), 200);
        let settings_retry = handle_v2_api(
            &app,
            &v2_request("PUT", &settings_path, Some(&server_id), &settings_body, &[]),
            "req-settings-retry",
        );
        assert_eq!(settings_retry.body(), settings.body());

        let image_headers = [
            ("Content-Type".to_string(), "image/webp".to_string()),
            ("X-Tansu-Mutation-Id".to_string(), "mutation-image".to_string()),
        ];
        let image_path = format!("/api/v2/vaults/{vault_id}/images");
        let image_bytes = b"opaque webp bytes";
        let image = handle_v2_api(
            &app,
            &v2_request("POST", &image_path, Some(&server_id), image_bytes, &image_headers),
            "req-image",
        );
        assert_eq!(image.status(), 201);
        let image_retry = handle_v2_api(
            &app,
            &v2_request("POST", &image_path, Some(&server_id), image_bytes, &image_headers),
            "req-image-retry",
        );
        assert_eq!(image_retry.body(), image.body());
        let image_reuse = handle_v2_api(
            &app,
            &v2_request("POST", &image_path, Some(&server_id), b"different bytes", &image_headers),
            "req-image-reuse",
        );
        assert_eq!(image_reuse.status(), 409);
        assert!(String::from_utf8_lossy(image_reuse.body()).contains("mutation_id_reuse"));
        let uploaded: crate::api_types::V2ImageUploadResponse = deser_json::from_slice(image.body()).unwrap();
        let asset_path = format!("/api/v2/vaults/{vault_id}/assets?name={}", uploaded.name.replace('/', "%2F"));
        let asset = handle_v2_api(
            &app,
            &v2_request("GET", &asset_path, Some(&server_id), &[], &[]),
            "req-asset",
        );
        assert_eq!(asset.body(), image_bytes);
        assert_eq!(asset.content_type(), "image/webp");
    }

    #[test]
    fn v2_read_routes_return_vault_note_revision_and_search_data() {
        use crate::api_types::{
            V2BootstrapResponse, V2NoteDocument, V2RevisionDocument,
            V2RevisionMeta, V2SearchResponse, V2VaultBootstrapResponse,
        };

        let fixture = app_fixture(&[("One", &[("one.md", "# One\n\nalpha\n")])]);
        let app = fixture.app();
        let server_id = app.server_instance_id().to_string();
        let vault_id = app.v2_bootstrap().vaults[0].vault_id.clone();
        let bootstrap: V2BootstrapResponse = deser_json::from_slice(
            handle_v2_api(&app, &v2_request("GET", "/api/v2/bootstrap", None, &[], &[]), "req")
                .body(),
        )
        .unwrap();
        assert_eq!(bootstrap.api_version, 2);
        assert_eq!(bootstrap.vaults[0].vault_id, vault_id);

        let vault_path = format!("/api/v2/vaults/{vault_id}");
        let vault: V2VaultBootstrapResponse = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request("GET", &format!("{vault_path}/bootstrap"), Some(&server_id), &[], &[]),
                "req",
            )
            .body(),
        )
        .unwrap();
        assert_eq!(vault.notes.len(), 1);
        let note_id = vault.notes[0].note_id.clone();

        let note: V2NoteDocument = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request("GET", &format!("{vault_path}/notes/{note_id}"), Some(&server_id), &[], &[]),
                "req",
            )
            .body(),
        )
        .unwrap();
        assert_eq!(note.content, "# One\n\nalpha\n");

        let revisions: Vec<V2RevisionMeta> = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "GET",
                    &format!("{vault_path}/notes/{note_id}/revisions"),
                    Some(&server_id),
                    &[],
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        let revision: V2RevisionDocument = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "GET",
                    &format!("{vault_path}/notes/{note_id}/revisions/{}", revisions[0].revision),
                    Some(&server_id),
                    &[],
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        assert_eq!(revision.content, note.content);

        let settings = handle_v2_api(
            &app,
            &v2_request("GET", &format!("{vault_path}/settings"), Some(&server_id), &[], &[]),
            "req",
        );
        assert_eq!(settings.status(), 200);
        let saved_settings = handle_v2_api(
            &app,
            &v2_request(
                "PUT",
                &format!("{vault_path}/settings"),
                Some(&server_id),
                &crate::json_bytes(&deser_value::value!({
                    "mutationId": "settings-route",
                    "settings": deser_value::to_value(&crate::api_types::Settings::default()).unwrap()
                })).unwrap(),
                &[],
            ),
            "req",
        );
        assert_eq!(saved_settings.status(), 200);
        let search: V2SearchResponse = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "POST",
                    &format!("{vault_path}/search"),
                    Some(&server_id),
                    br#"{"query":"alpha","mode":"default","limit":10,"overlays":[]}"#,
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        assert_eq!(search.hits.len(), 1);

        let clues = handle_v2_api(
            &app,
            &v2_request(
                "POST",
                &format!("{vault_path}/search/clues"),
                Some(&server_id),
                br#"{"fragments":["alpha"],"close":[],"dropped":[],"limit":5}"#,
                &[],
            ),
            "req",
        );
        assert_eq!(clues.status(), 200);
        let clues: deser_value::Value = deser_json::from_slice(clues.body()).unwrap();
        assert_eq!(clues["candidates"][0]["missing"], deser_value::value!([]));
        assert_eq!(clues["probablyAbsent"].as_bool(), Some(false));
    }

    #[test]
    fn v2_mutation_routes_save_restore_rename_and_delete_notes() {
        use crate::api_types::{
            V2ConflictDraftDocument, V2MutationOutcome, V2MutationResponse, V2NoteDocument,
            V2RevisionMeta,
        };

        let fixture = app_fixture(&[("One", &[("one.md", "# One\n\nalpha\n")])]);
        let app = fixture.app();
        let server_id = app.server_instance_id().to_string();
        let vault_id = app.v2_bootstrap().vaults[0].vault_id.clone();
        let vault_path = format!("/api/v2/vaults/{vault_id}");
        let vault = app.vault_by_id(&vault_id).unwrap();
        let note_id = vault.v2_notes().unwrap()[0].note_id.clone();
        let note_path = format!("{vault_path}/notes/{note_id}");
        let original = vault.v2_open_note(&note_id).unwrap();

        let saved_content = "# One\n\nchanged\n";
        let saved: V2MutationResponse = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "PUT",
                    &note_path,
                    Some(&server_id),
                    &crate::json_bytes(&deser_value::value!({
                        "mutationId": "save-route",
                        "precondition": deser_value::to_value(&v2_precondition(&original.meta)).unwrap(),
                        "content": saved_content,
                        "sourceHash": tansu_note_core::source_hash(saved_content)
                    })).unwrap(),
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        let V2MutationOutcome::Accepted { result: Some(saved_meta) } = saved.outcome else {
            panic!("save route did not accept the current note revision");
        };

        let delta_content = "# One\n\ndelta\n";
        let delta: V2MutationResponse = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "PATCH",
                    &note_path,
                    Some(&server_id),
                    &crate::json_bytes(&deser_value::value!({
                        "mutationId": "delta-route",
                        "precondition": deser_value::to_value(&v2_precondition(&saved_meta)).unwrap(),
                        "sourceHash": tansu_note_core::source_hash(delta_content),
                        "edits": [{
                            "start": {"line": 2, "character": 0},
                            "end": {"line": 2, "character": 7},
                            "text": "delta"
                        }]
                    })).unwrap(),
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        let V2MutationOutcome::Accepted { result: Some(_) } = delta.outcome else {
            panic!("delta route did not accept the valid edit");
        };

        let stale_content = "# One\n\nstale\n";
        let conflict: V2MutationResponse = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "PUT",
                    &note_path,
                    Some(&server_id),
                    &crate::json_bytes(&deser_value::value!({
                        "mutationId": "conflict-route",
                        "precondition": deser_value::to_value(&v2_precondition(&original.meta)).unwrap(),
                        "content": stale_content,
                        "sourceHash": tansu_note_core::source_hash(stale_content)
                    })).unwrap(),
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        let V2MutationOutcome::Conflict { current, draft } = conflict.outcome else {
            panic!("stale save did not return a recoverable conflict");
        };
        let draft_document: V2ConflictDraftDocument = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "GET",
                    &format!("{note_path}/conflicts/{}", draft.draft_id),
                    Some(&server_id),
                    &[],
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        assert_eq!(draft_document.content, stale_content);
        let conflict_restored: V2MutationResponse = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "POST",
                    &format!("{note_path}/conflicts/{}/restore", draft.draft_id),
                    Some(&server_id),
                    &crate::json_bytes(&deser_value::value!({
                        "mutationId": "restore-conflict-route",
                        "precondition": deser_value::to_value(&v2_precondition(&current.meta)).unwrap()
                    })).unwrap(),
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        assert!(matches!(
            conflict_restored.outcome,
            V2MutationOutcome::Accepted { .. }
        ));

        let revisions: Vec<V2RevisionMeta> = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "GET",
                    &format!("{vault_path}/notes/{note_id}/revisions"),
                    Some(&server_id),
                    &[],
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        let original_revision = revisions
            .iter()
            .find(|revision| revision.source_hash.as_deref() == Some(&original.meta.source_hash))
            .unwrap();
        let current_after_conflict: V2NoteDocument = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request("GET", &note_path, Some(&server_id), &[], &[]),
                "req",
            )
            .body(),
        )
        .unwrap();
        let restored: V2MutationResponse = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "POST",
                    &format!("{vault_path}/notes/{note_id}/revisions/{}/restore", original_revision.revision),
                    Some(&server_id),
                    &crate::json_bytes(&deser_value::value!({
                        "mutationId": "restore-route",
                        "precondition": deser_value::to_value(&v2_precondition(&current_after_conflict.meta)).unwrap()
                    })).unwrap(),
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        assert!(matches!(restored.outcome, V2MutationOutcome::Accepted { .. }));

        let current: V2NoteDocument = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request("GET", &note_path, Some(&server_id), &[], &[]),
                "req",
            )
            .body(),
        )
        .unwrap();
        let renamed: V2MutationResponse = deser_json::from_slice(
            handle_v2_api(
                &app,
                &v2_request(
                    "POST",
                    &format!("{note_path}/rename"),
                    Some(&server_id),
                    &crate::json_bytes(&deser_value::value!({
                        "mutationId": "rename-route",
                        "precondition": deser_value::to_value(&v2_precondition(&current.meta)).unwrap(),
                        "path": "nested/renamed.md"
                    })).unwrap(),
                    &[],
                ),
                "req",
            )
            .body(),
        )
        .unwrap();
        let V2MutationOutcome::Accepted { result: Some(renamed_meta) } = renamed.outcome else {
            panic!("rename route did not accept the valid path");
        };
        assert_eq!(renamed_meta.path, "nested/renamed.md");

        let deleted = handle_v2_api(
            &app,
            &v2_request(
                "DELETE",
                &note_path,
                Some(&server_id),
                &crate::json_bytes(&deser_value::value!({
                    "mutationId": "delete-route",
                    "precondition": deser_value::to_value(&v2_precondition(&renamed_meta)).unwrap()
                })).unwrap(),
                &[],
            ),
            "req",
        );
        assert_eq!(deleted.status(), 200);
        assert!(!vault.root().join("nested/renamed.md").exists());
    }

    fn v2_precondition(meta: &crate::api_types::V2NoteMeta) -> deser_value::Value {
        deser_value::value!({
            "baseRevision": meta.revision,
            "baseSourceHash": &meta.source_hash,
            "baseDiskHash": &meta.disk_hash
        })
    }

    fn v2_request(
        method: &str,
        path: &str,
        server_instance_id: Option<&str>,
        body: &[u8],
        extra_headers: &[(String, String)],
    ) -> HttpRequest {
        let mut headers = extra_headers.to_vec();
        if let Some(server_instance_id) = server_instance_id {
            headers.push(("X-Tansu-Server-Instance".to_string(), server_instance_id.to_string()));
        }
        HttpRequest {
            method: method.to_string(),
            path: path.to_string(),
            headers,
            body: body.to_vec(),
        }
    }

    struct AppFixture {
        _root: TempDir,
        config: Config,
    }

    impl AppFixture {
        fn app(&self) -> App {
            App::new(self.config.clone()).unwrap()
        }
    }

    fn app_fixture(vaults: &[(&str, &[(&str, &str)])]) -> AppFixture {
        let root = tempfile::tempdir().unwrap();
        let mut config_vaults = Vec::new();
        for (index, (name, notes)) in vaults.iter().enumerate() {
            let path = root.path().join(format!("vault-{index}"));
            fs::create_dir_all(&path).unwrap();
            for (note_path, content) in *notes {
                fs::write(path.join(note_path), content).unwrap();
            }
            config_vaults.push(VaultConfig {
                name: (*name).to_string(),
                path,
            });
        }
        let data_root = root.path().join("data");
        AppFixture {
            _root: root,
            config: Config {
                data_root,
                vaults: config_vaults,
                auth: None,
            },
        }
    }

}
