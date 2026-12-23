use rusqlite::{OptionalExtension, params};

use crate::api_types::ClientScope;
use crate::auth;
use crate::catalog::{Catalog, generate_note_id, now_ms};
use crate::{Error, Result};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ApiClient {
    pub client_id: String,
    pub name: String,
    pub scopes: Vec<ClientScope>,
    pub created_at_ms: i64,
    pub revoked_at_ms: Option<i64>,
}

pub struct IssuedClient {
    pub client_id: String,
    pub secret: String,
}

pub struct ClientToken<'a> {
    pub vault_id: &'a str,
    pub client_id: &'a str,
    pub secret: &'a str,
}

impl<'a> ClientToken<'a> {
    pub fn parse(token: &'a str) -> Option<Self> {
        let mut parts = token.strip_prefix("tansu_")?.rsplitn(3, '_');
        let secret = parts.next()?;
        let client_id = parts.next()?;
        let vault_id = parts.next()?;
        Some(Self { vault_id, client_id, secret })
    }
}

impl std::fmt::Display for ClientToken<'_> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "tansu_{}_{}_{}", self.vault_id, self.client_id, self.secret)
    }
}

impl Catalog {
    pub fn add_client(&mut self, name: &str, scopes: &[ClientScope]) -> Result<IssuedClient> {
        let name = name.trim();
        if name.is_empty() || name.len() > 64 || name.chars().any(char::is_control) {
            return Err(Error::BadRequest("client name must be 1 to 64 printable bytes".to_string()));
        }
        if scopes.is_empty() {
            return Err(Error::BadRequest("a client needs at least one scope".to_string()));
        }
        let tx = self.conn.transaction()?;
        let taken: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM api_clients WHERE name=?1 AND revoked_at_ms IS NULL)",
            params![name],
            |row| row.get(0),
        )?;
        if taken {
            return Err(Error::BadRequest(format!("a client named {name} already exists; revoke it first")));
        }
        let secret = auth::random_token().map_err(|error| Error::Internal(error.to_string()))?;
        let client_id = generate_note_id();
        tx.execute(
            "INSERT INTO api_clients(client_id, name, scopes_json, secret_hash, created_at_ms) VALUES(?1, ?2, ?3, ?4, ?5)",
            params![client_id, name, deser_json::to_string(&scopes)?, secret_hash(&secret), now_ms()],
        )?;
        tx.commit()?;
        Ok(IssuedClient { client_id, secret })
    }

    pub fn clients(&self) -> Result<Vec<ApiClient>> {
        let mut statement = self.conn.prepare(
            "SELECT client_id, name, scopes_json, created_at_ms, revoked_at_ms FROM api_clients ORDER BY created_at_ms, client_id",
        )?;
        let rows = statement.query_map([], client_columns)?.collect::<rusqlite::Result<Vec<_>>>()?;
        rows.into_iter().map(ClientColumns::into_client).collect()
    }

    pub fn revoke_client(&mut self, client_id: &str) -> Result<bool> {
        let changed = self.conn.execute(
            "UPDATE api_clients SET revoked_at_ms=?2 WHERE client_id=?1 AND revoked_at_ms IS NULL",
            params![client_id, now_ms()],
        )?;
        Ok(changed == 1)
    }

    pub fn authenticate_client(&self, client_id: &str, secret: &str) -> Result<Option<ApiClient>> {
        let found = self
            .conn
            .query_row(
                "SELECT client_id, name, scopes_json, created_at_ms, revoked_at_ms, secret_hash FROM api_clients WHERE client_id=?1 AND revoked_at_ms IS NULL",
                params![client_id],
                |row| Ok((client_columns(row)?, row.get::<_, String>(5)?)),
            )
            .optional()?;
        let Some((columns, expected)) = found else { return Ok(None) };
        if !auth::constant_time_eq(expected.as_bytes(), secret_hash(secret).as_bytes()) {
            return Ok(None);
        }
        columns.into_client().map(Some)
    }
}

struct ClientColumns {
    client_id: String,
    name: String,
    scopes_json: String,
    created_at_ms: i64,
    revoked_at_ms: Option<i64>,
}

impl ClientColumns {
    fn into_client(self) -> Result<ApiClient> {
        Ok(ApiClient {
            client_id: self.client_id,
            name: self.name,
            scopes: deser_json::from_str(&self.scopes_json)?,
            created_at_ms: self.created_at_ms,
            revoked_at_ms: self.revoked_at_ms,
        })
    }
}

fn client_columns(row: &rusqlite::Row<'_>) -> rusqlite::Result<ClientColumns> {
    Ok(ClientColumns {
        client_id: row.get(0)?,
        name: row.get(1)?,
        scopes_json: row.get(2)?,
        created_at_ms: row.get(3)?,
        revoked_at_ms: row.get(4)?,
    })
}

fn secret_hash(secret: &str) -> String {
    blake3::hash(secret.as_bytes()).to_hex().to_string()
}
