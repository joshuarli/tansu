use stats_producer::ProducerConfig;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};
use tansu::api::handle_v2_api;
use tansu::api_types::V2NotePrecondition;
use tansu::app::App;
use tansu::config::{Config, VaultConfig};
use tansu::http::HttpRequest;
use tansu::telemetry::{self, Telemetry};

#[test]
fn a_server_says_that_events_were_lost_and_how_many() {
    let root = tempfile::tempdir().unwrap();
    let port = TcpListener::bind(("127.0.0.1", 0)).unwrap().local_addr().unwrap().port();
    let mut server = Command::new(env!("CARGO_BIN_EXE_tansu"))
        .args(["--port", &port.to_string()])
        .env_clear()
        .envs(["HOME", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME"].map(|name| (name, root.path())))
        .env("TANSU_STATS_ENDPOINT", "http://127.0.0.1:1")
        .env("TANSU_STATS_TOKEN", "test-token")
        .env("TANSU_STATS_RELEASE", "test-release")
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut output = BufReader::new(server.stderr.take().unwrap()).lines().map_while(Result::ok);
    let (sender, first_line) = mpsc::channel();
    let reader = thread::spawn(move || {
        let mut lines = Vec::new();
        for line in output.by_ref() {
            let _ = sender.send(());
            lines.push(line);
        }
        lines
    });
    let deadline = Instant::now() + Duration::from_secs(60);
    while first_line.recv_timeout(Duration::from_millis(100)).is_err() {
        assert!(Instant::now() < deadline, "the server reports the first loss");
        if let Ok(mut stream) = TcpStream::connect(("127.0.0.1", port)) {
            let _ = write!(stream, "GET /api/v2/app/settings HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
            let _ = stream.read_to_string(&mut String::new());
        }
    }
    let pid = server.id().to_string();
    assert!(Command::new("kill").args(["-TERM", &pid]).status().unwrap().success());
    server.wait().unwrap();
    let lines = reader.join().unwrap();
    assert_eq!(lines.len(), 2, "{lines:?}");
    assert_eq!(lines[0], "telemetry: Stats is not receiving every event (timeout_or_network)");
    let count = lines[1].strip_prefix("telemetry: Stats did not receive ").and_then(|rest| rest.strip_suffix(" events"));
    assert!(count.unwrap().parse::<u64>().unwrap() > 0, "{lines:?}");
}

#[test]
fn a_save_succeeds_when_stats_is_unreachable_and_drops_stay_bounded() {
    let telemetry = Telemetry::new(ProducerConfig::new("http://127.0.0.1:1", "tansu", "test-token", "test-release")).unwrap();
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
    let body = deser_json::to_string(&deser_value::value!({
        "mutationId": "degraded-save",
        "precondition": deser_value::to_value(&precondition).unwrap(),
        "content": content,
        "sourceHash": tansu_note_core::source_hash(content)
    }))
    .unwrap();
    let saved = handle_v2_api(
        &app,
        &HttpRequest {
            method: "PUT".to_string(),
            path: format!("/api/v2/vaults/{vault_id}/notes/{note_id}"),
            headers: vec![("X-Tansu-Server-Instance".to_string(), server)],
            body: body.into_bytes(),
        },
        "save",
    );
    assert_eq!(saved.status(), 200, "{}", String::from_utf8_lossy(saved.body()));

    telemetry::flush();
    let dropped = telemetry::dropped();
    assert!(dropped > 0, "the unreachable endpoint should drop at least one event");
    assert!(dropped <= 1024, "drops must stay within the bounded queue, got {dropped}");
    assert!(telemetry::last_error().is_some());
    telemetry::shutdown();
}
