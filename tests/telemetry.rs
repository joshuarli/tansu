use deser::Deserialize;
use deser_value::{Value, value};
use stats_producer::ProducerConfig;
use std::collections::BTreeMap;
use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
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
    delivery: CapturedDelivery,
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
    producer: CapturedProducer,
}

#[derive(Deserialize)]
#[deser(deny_unknown_fields)]
struct CapturedProducer {
    name: String,
    version: String,
}

#[derive(Deserialize)]
#[deser(deny_unknown_fields)]
struct CapturedDelivery {
    id: String,
    sequence: u64,
    accepted: u64,
    dropped: u64,
    queued: u64,
    #[deser(rename = "startedAtMs")]
    started_at_ms: u64,
    #[deser(rename = "atMs")]
    at_ms: u64,
    #[deser(default, rename = "sampledOut")]
    sampled_out: Option<u64>,
}

#[test]
fn incoming_trace_preserves_parent_and_sampling_bit() {
    let trace_id = "d".repeat(32);
    let parent = "e".repeat(16);
    for (flags, sampled) in [("00", false), ("03", true)] {
        let trace = telemetry::trace_from(&format!("00-{trace_id}-{parent}-{flags}")).unwrap();
        assert_eq!(trace.trace_id, trace_id);
        assert_eq!(trace.parent_span_id.as_deref(), Some(parent.as_str()));
        assert_eq!(trace.sampled, Some(sampled));
    }
    assert!(telemetry::trace_from(&format!("00-{trace_id}-0000000000000000-01")).is_none());
}

fn read_request(stream: &mut TcpStream, stop: &CancellationToken) -> Option<Vec<u8>> {
    stream.set_read_timeout(Some(Duration::from_secs(2))).ok()?;
    let mut data = Vec::new();
    let mut buffer = [0_u8; 4096];
    while !stop.is_cancelled() {
        let read = stream.read(&mut buffer).ok()?;
        if read == 0 {
            return None;
        }
        data.extend_from_slice(&buffer[..read]);
        if data.len() > stats_producer::MAX_BATCH_BYTES + buffer.len() {
            return None;
        }
        if let Some(index) = data.windows(4).position(|window| window == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&data[..index + 4]).to_ascii_lowercase();
            let length = headers.lines().find_map(|line| line.strip_prefix("content-length:")).and_then(|value| value.trim().parse::<usize>().ok()).unwrap_or(0);
            if length > stats_producer::MAX_BATCH_BYTES {
                return None;
            }
            while data.len() < index + 4 + length && !stop.is_cancelled() {
                let read = stream.read(&mut buffer).ok()?;
                if read == 0 {
                    return None;
                }
                data.extend_from_slice(&buffer[..read]);
            }
            return Some(data.get(index + 4..index + 4 + length)?.to_vec());
        }
    }
    None
}

struct TestServer<T> {
    stop: CancellationToken,
    worker: Option<thread::JoinHandle<T>>,
}

impl<T: Send + 'static> TestServer<T> {
    fn start(run: impl FnOnce(CancellationToken) -> T + Send + 'static) -> Self {
        let stop = CancellationToken::new();
        let worker = thread::spawn({
            let token = stop.clone();
            move || run(token)
        });
        Self { stop, worker: Some(worker) }
    }

    fn finish(mut self) -> T {
        self.stop.cancel();
        self.worker.take().unwrap().join().unwrap()
    }
}

impl<T> Drop for TestServer<T> {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            self.stop.cancel();
            let _ = worker.join();
        }
    }
}

fn fake_stats() -> (String, TestServer<Vec<CapturedEvent>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let endpoint = format!("http://{}", listener.local_addr().unwrap());
    let listener = async_io::Async::new(listener).unwrap();
    let server = TestServer::start(move |stop| {
        let mut events = Vec::new();
        while !stop.is_cancelled() {
            let accepted = async_io::block_on(futures_lite::future::race(
                async { Some(listener.accept().await.unwrap()) },
                async { stop.cancelled().await; None },
            ));
            let Some((stream, _)) = accepted else { break };
            let mut stream = stream.into_inner().unwrap();
            stream.set_nonblocking(false).unwrap();
            stream.set_write_timeout(Some(Duration::from_secs(2))).unwrap();
            let Some(bytes) = read_request(&mut stream, &stop) else { continue };
            let text = String::from_utf8(bytes).unwrap();
            assert!(!text.contains("wine cellar"), "a refused report reached Stats");
            let batch = deser_json::from_str::<CapturedBatch>(&text).unwrap();
            assert_eq!(batch.producer.name, "stats-producer");
            assert_eq!(batch.producer.version, "0.4.0");
            let ack = format!(r#"{{"accepted":{},"duplicate":0}}"#, batch.events.len());
            events.extend(batch.events);
            let body = ack.as_bytes();
            let head = format!("HTTP/1.1 202 Accepted\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len());
            let _ = stream.write_all(head.as_bytes());
            let _ = stream.write_all(body);
        }
        events
    });
    (endpoint, server)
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
    let (endpoint, receiver) = fake_stats();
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
    let serving = TestServer::start(move |stop| serve_listener_with_shutdown(app, listener, ServerServices::default(), stop).unwrap());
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
    serving.finish();

    telemetry::flush();
    telemetry::shutdown();

    let events = receiver.finish();
    for event in &events {
        let delivery = &event.delivery;
        assert!(!delivery.id.is_empty());
        assert!((1..=delivery.accepted).contains(&delivery.sequence));
        assert!(delivery.started_at_ms <= delivery.at_ms);
        assert!(delivery.queued <= delivery.accepted);
        assert_eq!(delivery.dropped, 0);
        assert_eq!(delivery.sampled_out, None);
    }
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
    assert_eq!(traced.trace.as_ref().unwrap()["parentSpanId"].as_str(), Some("e".repeat(16).as_str()));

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
