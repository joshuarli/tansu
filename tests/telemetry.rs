use deser::Deserialize;
use deser_value::{Value, value};
use stats_producer::ProducerConfig;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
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

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as u64
}

#[test]
fn requests_publish_operation_records_with_the_release_and_the_reason_for_a_refusal() {
    let (endpoint, bodies) = fake_stats();
    let telemetry = Telemetry::new(ProducerConfig::new(endpoint, "tansu", "test-token", "test-release")).unwrap();
    assert!(telemetry::init_with(telemetry));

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

    let random = |digit: &str, digits: usize| digit.repeat(digits);
    let event = value!({
        "id": random("a", 32), "ageMs": 3_600_000, "operation": "web.search", "outcome": "ok", "code": null, "durationMs": 87,
        "work": [["candidates", 10], ["offline", 0]], "trace": null,
    });
    let report = |release: &str, events: Vec<Value>| value!({
        "release": release, "browser": "web-webkit-phone", "lost": null, "events": events,
    });
    let changed = |field: &str, value: Value| {
        let mut changed = event.clone();
        changed[field] = value;
        changed
    };
    let post = |report: &Value, headers: &str| {
        send(address, "POST", "/api/v2/telemetry", &format!("Origin: http://localhost\r\n{headers}"), &deser_json::to_string(report).unwrap())
    };
    let secret = "the wine cellar code is 4711";
    let refusals = [
        report(secret, vec![event.clone()]),
        report("0123456789ab", vec![changed("id", value!(secret))]),
        report("0123456789ab", vec![changed("operation", value!(secret))]),
        report("0123456789ab", vec![changed("outcome", value!(secret))]),
        report("0123456789ab", vec![{
            let mut failed = changed("outcome", value!("failed"));
            failed["code"] = value!(secret);
            failed
        }]),
        report("0123456789ab", vec![changed("outcome", value!("failed"))]),
        report("0123456789ab", vec![changed("work", value!([[secret, 1]]))]),
        report("0123456789ab", vec![changed("work", value!([["candidates", secret]]))]),
        report("0123456789ab", vec![changed("trace", value!({ "traceId": secret, "spanId": random("b", 16) }))]),
        report("0123456789ab", vec![changed("message", value!(secret))]),
        report("0123456789ab", vec![event.clone(); 65]),
        {
            let mut lossy = report("0123456789ab", Vec::new());
            lossy["lost"] = value!({ "id": secret, "count": 1 });
            lossy
        },
    ];
    for refused in &refusals {
        let answer = post(refused, "");
        assert!(answer.starts_with("HTTP/1.1 400"), "{answer}");
    }
    let mut accepted = report("0123456789ab", vec![event.clone(), {
        let mut expired = changed("id", value!(random("c", 32)));
        expired["ageMs"] = value!(8_u64 * 24 * 3_600_000);
        expired
    }]);
    accepted["lost"] = value!({ "id": random("f", 32), "count": 4 });
    let traceparent = format!("traceparent: 00-{}-{}-00\r\n", random("d", 32), random("e", 16));
    let answer = post(&accepted, &traceparent);
    assert!(answer.starts_with("HTTP/1.1 200") && answer.contains(r#""accepted":true"#), "{answer}");
    let mut many = Vec::new();
    for index in 0..5 {
        let events = (0..64).map(|event| changed("id", value!(format!("{:032x}", index * 64 + event + 1)))).collect();
        many.push(post(&report("ba9876543210", events), ""));
    }
    assert!(many.iter().all(|answer| answer.starts_with("HTTP/1.1 200") || answer.starts_with("HTTP/1.1 429")), "{many:?}");
    shutdown.cancel();
    serving.join().unwrap();

    telemetry::flush();
    telemetry::shutdown();

    let bodies = bodies.lock().unwrap();
    let events = bodies.iter()
        .flat_map(|body| deser_json::from_str::<CapturedBatch>(body).unwrap().events)
        .collect::<Vec<_>>();
    assert!(!bodies.iter().any(|body| body.contains("wine cellar")), "a refused report reached Stats");
    let (browser, events): (Vec<_>, Vec<_>) = events.into_iter().partition(|event| event.release != "test-release");
    assert!(events.iter().all(|event| event.schema_version == 1 && event.service == "tansu"));
    let phone = browser.iter().filter(|event| event.release == "0123456789ab").collect::<Vec<_>>();
    let [search, lost, expired] = phone[..] else { panic!("one fresh event and two losses, got {}", phone.len()) };
    assert_eq!((search.operation.as_str(), search.duration_ms, search.event_id.as_str()), ("web.search", 87, "a".repeat(32).as_str()));
    assert_eq!((search.host.as_deref(), search.work["candidates"]), (Some("web-webkit-phone"), 10));
    assert!(now_ms().abs_diff(search.at_ms + 3_600_000) < 60_000);
    assert_eq!((lost.operation.as_str(), lost.work["lost"], lost.event_id.as_str()), ("web.telemetry", 4, "f".repeat(32).as_str()));
    assert_eq!((expired.operation.as_str(), expired.work["lost"], expired.event_id.as_str()), ("web.telemetry", 1, "c".repeat(32).as_str()));
    let traced = events.iter().find(|event| event.trace.is_some()).expect("a traced request");
    assert_eq!(traced.operation, "http.telemetry");
    assert_eq!(traced.trace.as_ref().unwrap()["traceId"].as_str(), Some("d".repeat(32).as_str()));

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
