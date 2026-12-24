use std::sync::Arc;
use std::time::Instant;

use super::{mcp, parse_v2_body, record_operation, require_webp, v2_json, v2_vault_error_response};
use crate::api_types::{
    CheckpointSourceRequest, ClaimImportRequest, ClaimImportResponse, ClaimSourceRequest,
    ClaimSourceResponse, ClientInfo, ClientScope, CompleteImportRequest, FailImportRequest,
    FailSourceRequest, FinishSourceRequest, IngestOutcome, IngestRequest, IngestResponse,
    KnownItems, KnownItemsRequest, SaveLinkRequest, V2ApiErrorKind,
};
use crate::app::App;
use crate::catalog::clients::{ApiClient, ClientToken};
use crate::http::{HttpRequest, HttpResponse};
use crate::Error;
use crate::vault::{V2VaultError, VaultRuntime};

pub(crate) const PATH: &str = "/api/v2/client";
const MAX_ITEMS: usize = 100;

pub(crate) struct ClientSession {
    pub(super) vault: Arc<VaultRuntime>,
    client: ApiClient,
}

impl ClientSession {
    pub(crate) fn authenticate(app: &App, authorization: Option<&str>) -> crate::Result<Option<Self>> {
        let Some(token) = authorization.and_then(|value| value.strip_prefix("Bearer ")).and_then(ClientToken::parse) else {
            return Ok(None);
        };
        let vault = match app.vault_by_id(token.vault_id) {
            Ok(vault) => vault,
            Err(Error::NotFound(_)) => return Ok(None),
            Err(error) => return Err(error),
        };
        let client = vault.authenticate_client(token.client_id, token.secret)?;
        Ok(client.map(|client| Self { vault, client }))
    }

    pub(super) fn allows(&self, scope: ClientScope) -> bool {
        self.client.scopes.contains(&scope)
    }

    fn require(&self, scope: ClientScope) -> Result<(), V2VaultError> {
        if self.allows(scope) { Ok(()) } else { Err(V2VaultError::Api(V2ApiErrorKind::Forbidden)) }
    }
}

pub(crate) fn is_client_path(path: &str) -> bool {
    path.strip_prefix(PATH).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'))
}

pub(crate) fn handle(session: &ClientSession, request: &HttpRequest, request_id: &str) -> HttpResponse {
    dispatch(session, request).unwrap_or_else(|error| v2_vault_error_response(error, request_id))
}

fn dispatch(session: &ClientSession, request: &HttpRequest) -> Result<HttpResponse, V2VaultError> {
    let path = request.path.split_once('?').map_or(request.path.as_str(), |(path, _)| path);
    let parts = path.strip_prefix(PATH).unwrap_or_default().split('/').skip(1).collect::<Vec<_>>();
    let vault = &session.vault;
    match (request.method.as_str(), parts.as_slice()) {
        ("GET", []) => v2_json(
            200,
            &ClientInfo {
                client_id: session.client.client_id.clone(),
                name: session.client.name.clone(),
                scopes: session.client.scopes.clone(),
                vault_id: vault.vault_id().to_string(),
                vault_name: vault.name().to_string(),
            },
            "client",
        ),
        ("POST", ["items"]) => {
            session.require(ClientScope::Import)?;
            let body = parse_v2_body::<IngestRequest>(&request.body)?;
            if body.items.is_empty() || body.items.len() > MAX_ITEMS {
                return Err(V2VaultError::Api(V2ApiErrorKind::BadRequest {
                    message: format!("send 1 to {MAX_ITEMS} items"),
                }));
            }
            let started = Instant::now();
            let results = body.items.iter().map(|item| vault.ingest_item(item)).collect();
            let results = record_operation("import.ingest", started, |results: &Vec<IngestOutcome>| outcome_counts(results), results)?;
            v2_json(200, &IngestResponse { results }, "ingest results")
        }
        ("POST", ["items", "known"]) => {
            session.require(ClientScope::Import)?;
            let body = parse_v2_body::<KnownItemsRequest>(&request.body)?;
            v2_json(200, &KnownItems { external_ids: vault.known_items(&body)? }, "known items")
        }
        ("POST", ["images"]) => {
            session.require(ClientScope::Import)?;
            require_webp(request)?;
            let mutation_id = format!("client-image-{}", tansu_note_core::disk_hash(&request.body));
            v2_json(201, &vault.v2_upload_image(&mutation_id, &request.body)?, "uploaded image")
        }
        ("POST", ["imports"]) => {
            session.require(ClientScope::Save)?;
            let body = parse_v2_body::<SaveLinkRequest>(&request.body)?;
            v2_json(200, &vault.save_link(&body.url)?, "saved link")
        }
        ("POST", ["imports", "claim"]) => {
            session.require(ClientScope::Import)?;
            let body = parse_v2_body::<ClaimImportRequest>(&request.body)?;
            v2_json(200, &ClaimImportResponse { claim: vault.claim_import(&body.hosts)? }, "import claim")
        }
        ("POST", ["imports", import_id, "complete"]) => {
            session.require(ClientScope::Import)?;
            let body = parse_v2_body::<CompleteImportRequest>(&request.body)?;
            let started = Instant::now();
            let outcome = record_operation(
                "import.complete",
                started,
                |outcome: &IngestOutcome| outcome_counts(std::slice::from_ref(outcome)),
                vault.complete_import(import_id, &body),
            )?;
            v2_json(200, &outcome, "completed import")
        }
        ("POST", ["imports", import_id, "fail"]) => {
            session.require(ClientScope::Import)?;
            let body = parse_v2_body::<FailImportRequest>(&request.body)?;
            vault.fail_import(import_id, &body)?;
            v2_json(200, &deser_value::value!({}), "failed import")
        }
        (_, ["sources", ..]) => {
            session.require(ClientScope::Import)?;
            sources(session, request, &parts[1..])
        }
        ("POST", ["mcp"]) => Ok(mcp::handle(session, &request.body)),
        (_, ["mcp"]) => Ok(HttpResponse::text(405, "the MCP endpoint accepts only POST")),
        _ => Err(V2VaultError::Api(V2ApiErrorKind::NotImplemented)),
    }
}

fn sources(session: &ClientSession, request: &HttpRequest, parts: &[&str]) -> Result<HttpResponse, V2VaultError> {
    let vault = &session.vault;
    match (request.method.as_str(), parts) {
        ("GET", []) => v2_json(200, &vault.sources()?, "source list"),
        ("POST", ["claim"]) => {
            let body = parse_v2_body::<ClaimSourceRequest>(&request.body)?;
            let claim = vault.claim_source(&body.sources, &session.client.name)?;
            v2_json(200, &ClaimSourceResponse { claim }, "source claim")
        }
        ("POST", [name, "checkpoint"]) => {
            let body = parse_v2_body::<CheckpointSourceRequest>(&request.body)?;
            v2_json(200, &vault.checkpoint_source(name, &body)?, "source lease")
        }
        ("POST", [name, "finish"]) => {
            vault.finish_source(name, &parse_v2_body::<FinishSourceRequest>(&request.body)?)?;
            v2_json(200, &deser_value::value!({}), "finished source")
        }
        ("POST", [name, "fail"]) => {
            vault.fail_source(name, &parse_v2_body::<FailSourceRequest>(&request.body)?)?;
            v2_json(200, &deser_value::value!({}), "failed source")
        }
        ("DELETE", [name]) => {
            vault.forget_source(name)?;
            v2_json(200, &deser_value::value!({}), "forgotten source")
        }
        _ => Err(V2VaultError::Api(V2ApiErrorKind::NotImplemented)),
    }
}

fn outcome_counts(outcomes: &[IngestOutcome]) -> Vec<(&'static str, u64)> {
    let (mut written, mut kept, mut rejected) = (0, 0, 0);
    for outcome in outcomes {
        match outcome {
            IngestOutcome::Created { .. } | IngestOutcome::Updated { .. } => written += 1,
            IngestOutcome::Unchanged { .. } | IngestOutcome::KeptEdited { .. } | IngestOutcome::Deleted { .. } => kept += 1,
            IngestOutcome::Rejected { .. } => rejected += 1,
        }
    }
    vec![("written", written), ("kept", kept), ("rejected", rejected)]
}
