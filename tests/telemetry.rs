use deser::Deserialize;
use deser_value::Value;
use stats_producer::{Producer, ProducerConfig};
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;
use tansu::api_types::V2NotePrecondition;
use tansu::app::App;
use tansu::config::{Config, VaultConfig};
use tansu::http::{serve_listener_with_shutdown, ServerServices};
use tansu::telemetry::{self, Telemetry};
use tansu::CancellationToken;

#[derive(Deserialize)]
#[deser(deny_unknown_fields)]
struct CapturedEvent {
    #[deser(rename = "schemaVersion")]
    schema_version: u8,
    #[deser(rename = "eventId")]
    event_id: String,
    #[deser(rename = "atMs")]
    at_ms: u64,
    operation: String,
    outcome: String,
    #[deser(rename = "durationMs")]
    duration_ms: u64,
    work: BTreeMap<String, u64>,
    release: String,
    service: String,
    #[deser(default)]
    instance: Option<String>,
    #[deser(default)]
    host: Option<String>,
    #[deser(default)]
    trace: Option<Value>,
    #[deser(default)]
    error: Option<CapturedError>,
}

#[derive(Deserialize)]
#[deser(deny_unknown_fields)]
struct CapturedError {
    code: String,
}

#[derive(Deserialize)]
#[deser(deny_unknown_fields)]
struct CapturedBatch {
    events: Vec<CapturedEvent>,
}

fn read_request(stream: &mut TcpStream) -> Option<Vec<u8>> {
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    let mut data = Vec::new();
    let mut buffer = [0_u8; 4096];
    loop {
        let read = stream.read(&mut buffer).ok()?;
        if read == 0 {
            return None;
        }
        data.extend_from_slice(&buffer[..read]);
        if let Some(index) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&data[..index + 4]).to_ascii_lowercase();
            let length = headers.lines().find_map(|line| line.strip_prefix("content-length:")).and_then(|value| value.trim().parse::<usize>().ok()).unwrap_or(0);
            while data.len() < index + 4 + length {
                let read = stream.read(&mut buffer).ok()?;
                if read == 0 {
                    break;
                }
                data.extend_from_slice(&buffer[..read]);
            }
            return Some(data[index + 4..].to_vec());
        }
    }
}

fn fake_stats() -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let bodies = Arc::new(Mutex::new(Vec::new()));
    let stored = Arc::clone(&bodies);
    thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { break };
            if let Some(body) = read_request(&mut stream) {
                stored.lock().unwrap().push(String::from_utf8_lossy(&body).into_owned());
            }
            let body = br#"{"accepted":4,"duplicate":0}"#;
            let head = format!("HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(body);
        }
    });
    (endpoint, bodies)
}

fn send(address: SocketAddr, method: &str, path: &str, headers: &str, body: &str) -> String {
    let mut stream = TcpStream::connect(address).unwrap();
    write!(
        stream,
        "{method} {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n{headers}\r\n{body}",
        body.len(),
    )
    .unwrap();
    let mut response = String::new();
    stream.read_to_string(&mut response).unwrap();
    response
}

#[test]
fn requests_publish_operation_records_with_the_release_and_the_reason_for_a_refusal() {
    let (endpoint, bodies) = fake_stats();
    let producer = Producer::new(ProducerConfig::new(endpoint, "tansu", "test-token", "test-release")).unwrap();
    assert!(telemetry::init_with(Telemetry::new(producer)));

    let root = tempfile::tempdir().unwrap();
    let vault_root = root.path().join("vault");
    fs::create_dir_all(&vault_root).unwrap();
    fs::write(vault_root.join("one.md"), "# One\n\nalpha\n").unwrap();
    let app = App::new(Config {
        data_root: root.path().join("data"),
        vaults: vec![VaultConfig { name: "Notes".to_string(), path: vault_root }],
        auth: None,
    })
    .unwrap();
    let server = app.server_instance_id().to_string();
    let vault_id = app.v2_bootstrap().vaults[0].vault_id.clone();
    let vault = app.vault_by_id(&vault_id).unwrap();
    let note_id = vault.v2_notes().unwrap()[0].note_id.clone();
    let original = vault.v2_open_note(&note_id).unwrap();

    let content = "# One\n\nalpha changed\n";
    let precondition = V2NotePrecondition {
        base_revision: original.meta.revision,
        base_source_hash: original.meta.source_hash.clone(),
        base_disk_hash: original.meta.disk_hash.clone(),
    };
    let save_body = deser_json::to_string(&deser_value::value!({
        "mutationId": "telemetry-save",
        "precondition": deser_value::to_value(&precondition).unwrap(),
        "content": content,
        "sourceHash": tansu_note_core::source_hash(content)
    }))
    .unwrap();
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let address = listener.local_addr().unwrap();
    let shutdown = CancellationToken::new();
    let stop = shutdown.clone();
    let serving = thread::spawn(move || serve_listener_with_shutdown(app, listener, ServerServices::default(), stop).unwrap());
    let instance = format!("X-Tansu-Server-Instance: {server}\r\n");
    let own_origin = format!("{instance}Origin: http://localhost\r\n");
    let saved = send(address, "PUT", &format!("/api/v2/vaults/{vault_id}/notes/{note_id}"), &own_origin, &save_body);
    assert!(saved.starts_with("HTTP/1.1 200"), "{saved}");
    let search_path = format!("/api/v2/vaults/{vault_id}/search");
    let search_body = r#"{"query":"alpha","mode":"default","limit":10,"overlays":[]}"#;
    let search = send(address, "POST", &search_path, &own_origin, search_body);
    assert!(search.starts_with("HTTP/1.1 200"), "{search}");
    let refused = send(address, "POST", &search_path, &format!("{instance}Origin: https://elsewhere.example\r\n"), search_body);
    assert!(refused.starts_with("HTTP/1.1 403"), "{refused}");
    shutdown.cancel();
    serving.join().unwrap();

    telemetry::flush();
    telemetry::shutdown();

    let bodies = bodies.lock().unwrap();
    let events = bodies.iter()
        .flat_map(|body| deser_json::from_str::<CapturedBatch>(body).unwrap().events)
        .collect::<Vec<_>>();
    assert!(events.iter().all(|event| event.schema_version == 1 && event.release == "test-release" && event.service == "tansu"));
    let save = events.iter().find(|event| event.operation == "note.save").expect("note.save record");
    assert_eq!(save.outcome, "ok");
    assert!(save.work.get("content_bytes").is_some_and(|bytes| *bytes > 0));
    let search = events.iter().find(|event| event.operation == "note.search").expect("note.search record");
    assert_eq!(search.outcome, "ok");
    assert!(search.work.contains_key("results"));
    assert!(events.iter().any(|event| event.operation == "http.vaults.notes.save" && event.outcome == "ok"));
    let mut searches = events.iter()
        .filter(|event| event.operation == "http.vaults.search")
        .map(|event| (event.outcome.as_str(), event.error.as_ref().map(|error| error.code.as_str())))
        .collect::<Vec<_>>();
    searches.sort_unstable();
    assert_eq!(searches, [("failed", Some("origin_rejected")), ("ok", None)]);
}
