use std::io::{Read, Write};
use std::net::{TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Output, Stdio};
use std::sync::atomic::{AtomicU16, Ordering};
use std::time::{Duration, Instant};

use deser_value::{Value, value};

struct Server {
    root: tempfile::TempDir,
    port: u16,
    child: Child,
}

impl Drop for Server {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn tansu(root: &Path) -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_tansu"));
    command.env_clear().env("HOME", root).env("XDG_CONFIG_HOME", root.join("config")).env("XDG_DATA_HOME", root.join("data"));
    command
}

// An ephemeral port is free for the next bind or connect until the server takes it, so a
// parallel test could receive the same one and talk to the wrong server.
fn unused_port() -> u16 {
    static NEXT: AtomicU16 = AtomicU16::new(0);
    let first = 20_000 + (std::process::id() % 1_000) as u16 * 10;
    loop {
        let port = first + NEXT.fetch_add(1, Ordering::Relaxed);
        if TcpListener::bind(("127.0.0.1", port)).is_ok() {
            return port;
        }
    }
}

fn stdout(output: Output) -> String {
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap()
}

impl Server {
    fn start() -> Self {
        let root = tempfile::tempdir().unwrap();
        let notes: PathBuf = root.path().join("notes");
        std::fs::create_dir(&notes).unwrap();
        std::fs::write(notes.join("butter.md"), "# Cultured Butter\n\nCream and time.\n").unwrap();
        stdout(tansu(root.path()).args(["config", "init", "--vault", "Notes"]).arg(&notes).output().unwrap());
        let port = unused_port();
        let child = tansu(root.path())
            .args(["--port", &port.to_string()])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let started = Instant::now();
        while TcpStream::connect(("127.0.0.1", port)).is_err() {
            assert!(started.elapsed() < Duration::from_secs(30), "server did not start");
            std::thread::sleep(Duration::from_millis(20));
        }
        Self { root, port, child }
    }

    fn cli(&self, args: &[&str]) -> Output {
        tansu(self.root.path()).args(args).output().unwrap()
    }

    fn add_client(&self, name: &str, scopes: &str) -> String {
        stdout(self.cli(&["client", "add", name, "--scopes", scopes])).trim().to_string()
    }

    fn send(&self, method: &str, path: &str, headers: &[(&str, &str)], body: &str) -> (u16, String) {
        let mut stream = TcpStream::connect(("127.0.0.1", self.port)).unwrap();
        let mut head = format!("{method} {path} HTTP/1.1\r\nConnection: close\r\nContent-Length: {}\r\n", body.len());
        if !headers.iter().any(|(name, _)| *name == "Host") {
            head.push_str(&format!("Host: 127.0.0.1:{}\r\n", self.port));
        }
        for (name, value) in headers {
            head.push_str(&format!("{name}: {value}\r\n"));
        }
        stream.write_all(format!("{head}\r\n{body}").as_bytes()).unwrap();
        let mut response = String::new();
        stream.read_to_string(&mut response).unwrap();
        let (head, body) = response.split_once("\r\n\r\n").unwrap();
        (head.split(' ').nth(1).unwrap().parse().unwrap(), body.to_string())
    }

    fn call(&self, token: &str, method: &str, path: &str, body: &Value) -> (u16, Value) {
        let bearer = format!("Bearer {token}");
        let (status, body) = self.send(method, path, &[("Authorization", &bearer)], &deser_json::to_string(body).unwrap());
        (status, deser_json::from_str(&body).unwrap_or_else(|_| value!(body)))
    }

    fn tool(&self, token: &str, name: &str, arguments: Value) -> Value {
        let request = value!({
            "jsonrpc": "2.0", "id": 7, "method": "tools/call",
            "params": { "name": name, "arguments": arguments },
        });
        let (status, body) = self.call(token, "POST", "/api/v2/client/mcp", &request);
        assert_eq!(status, 200, "{body:?}");
        body
    }
}

fn text(value: &Value) -> String {
    value.as_str().unwrap_or_else(|| panic!("expected text: {value:?}")).to_string()
}

#[test]
fn an_agent_saves_a_link_and_finds_the_note_after_the_extension_imports_it() {
    let server = Server::start();
    let extension = server.add_client("extension", "save,import");
    let agent = server.add_client("agent", "save,read");

    let saved = server.tool(&agent, "save_link", value!({ "url": "https://www.youtube.com/watch?v=abc" }));
    let import_id = text(&saved["result"]["structuredContent"]["importId"]);

    let hosts = value!({ "hosts": ["www.youtube.com"] });
    let (_, claimed) = server.call(&extension, "POST", "/api/v2/client/imports/claim", &hosts);
    assert_eq!(text(&claimed["claim"]["importId"]), import_id);
    let complete = value!({
        "leaseId": text(&claimed["claim"]["leaseId"]),
        "item": {
            "source": "youtube", "externalId": "abc", "title": "Crispy salmon",
            "url": "https://www.youtube.com/watch?v=abc", "capturedAtMs": 1,
            "markdown": "# Crispy salmon\n\nPat the fillet dry.\n",
        },
    });
    let path = format!("/api/v2/client/imports/{import_id}/complete");
    let (status, outcome) = server.call(&extension, "POST", &path, &complete);
    assert_eq!((status, text(&outcome["kind"]).as_str()), (200, "created"));

    let status = server.tool(&agent, "get_import", value!({ "importId": import_id }));
    let note_id = text(&status["result"]["structuredContent"]["state"]["outcome"]["noteId"]);
    let started = Instant::now();
    loop {
        let found = server.tool(&agent, "search_notes", value!({ "query": "fillet" }));
        let first = &found["result"]["structuredContent"]["notes"][0]["noteId"];
        if first.as_str() == Some(note_id.as_str()) {
            break;
        }
        assert!(started.elapsed() < Duration::from_secs(10), "{found:?}");
        std::thread::sleep(Duration::from_millis(50));
    }
    let note = server.tool(&agent, "get_note", value!({ "noteId": note_id }));
    assert!(text(&note["result"]["structuredContent"]["markdown"]).contains("Pat the fillet dry."));

    let again = server.tool(&agent, "save_link", value!({ "url": "https://www.youtube.com/watch?v=abc" }));
    assert_eq!(text(&again["result"]["structuredContent"]["state"]["kind"]), "done");
    let (_, claimed) = server.call(&extension, "POST", "/api/v2/client/imports/claim", &hosts);
    assert!(claimed["claim"].is_null());
}

#[test]
fn a_token_works_only_on_client_routes_within_its_scopes_until_it_is_revoked() {
    let server = Server::start();
    let agent = server.add_client("agent", "save,read");
    let info = "/api/v2/client";
    assert_eq!(server.call(&agent, "GET", info, &value!({})).0, 200);

    let duplicate = server.cli(&["client", "add", "agent", "--scopes", "read"]);
    assert!(!duplicate.status.success());
    let listing = stdout(server.cli(&["client", "list"]));
    let secret = agent.rsplit('_').next().unwrap();
    assert!(listing.contains("agent") && !listing.contains(secret), "{listing}");

    assert_eq!(server.send("GET", info, &[], "").0, 401);
    let forged = format!("{}{}", &agent[..agent.len() - 64], "0".repeat(64));
    for bad in ["", "tansu_", "x", forged.as_str()] {
        assert_eq!(server.call(bad, "GET", info, &value!({})).0, 401, "{bad}");
    }
    let bearer = format!("Bearer {agent}");
    let rebound = [("Host", "attacker.example"), ("Authorization", bearer.as_str())];
    assert_eq!(server.send("GET", info, &rebound, "").0, 403);
    assert_eq!(server.send("GET", "/api/v2/clientele", &[("Authorization", &bearer)], "").0, 409);

    let item = value!({ "items": [{ "source": "x", "externalId": "1", "title": "T", "url": null, "capturedAtMs": 1, "markdown": "t" }] });
    assert_eq!(server.call(&agent, "POST", "/api/v2/client/items", &item).0, 403);
    assert_eq!(server.call(&agent, "POST", "/api/v2/client/imports/claim", &value!({ "hosts": ["a"] })).0, 403);

    let writer = server.add_client("writer", "import");
    let list = value!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" });
    let (_, tools) = server.call(&writer, "POST", "/api/v2/client/mcp", &list);
    assert_eq!(tools["result"]["tools"], value!([]));
    let refused = server.tool(&writer, "search_notes", value!({ "query": "butter" }));
    assert!(!refused["error"].is_null(), "{refused:?}");
    let (_, tools) = server.call(&agent, "POST", "/api/v2/client/mcp", &list);
    assert_eq!(text(&tools["result"]["tools"][3]["name"]), "get_import");

    let client_id = agent.rsplit('_').nth(1).unwrap();
    stdout(server.cli(&["client", "revoke", client_id]));
    assert_eq!(server.call(&agent, "GET", info, &value!({})).0, 401);
    assert!(!server.cli(&["client", "revoke", client_id]).status.success());
}

#[test]
fn a_scheduled_source_is_claimed_resumed_and_reported() {
    let server = Server::start();
    let laptop = server.add_client("laptop", "import");
    let post = |path: &str, body: Value| server.call(&laptop, "POST", &format!("/api/v2/client/sources/{path}"), &body);
    let claim = || post("claim", value!({ "sources": ["x-bookmarks"] })).1;
    let status = || server.call(&laptop, "GET", "/api/v2/client/sources", &value!({})).1;

    let claimed = claim();
    let lease = text(&claimed["claim"]["leaseId"]);
    assert!(claimed["claim"]["cursor"].is_null() && claim()["claim"].is_null());
    let checkpoint = post("x-bookmarks/checkpoint", value!({ "leaseId": lease.as_str(), "cursor": "page 2" }));
    assert_eq!(checkpoint.0, 200, "{checkpoint:?}");
    let failure = |action: &str| value!({ "leaseId": lease.as_str(), "error": "signed out", "action": action, "retryInMinutes": 60 });
    assert_eq!(post("x-bookmarks/fail", failure(" ")).0, 400);
    assert_eq!(post("x-bookmarks/fail", failure("Sign in to X in your browser.")).0, 200);
    let failing = status();
    assert_eq!(text(&failing["sources"][0]["health"]["action"]), "Sign in to X in your browser.");
    assert_eq!(text(&failing["sources"][0]["lastClient"]), "laptop");
    assert!(claim()["claim"].is_null());

    let stale = post("x-bookmarks/finish", value!({ "leaseId": lease.as_str(), "cursor": null, "nextInMinutes": 60 }));
    assert_eq!((stale.0, text(&stale.1["error"]["code"]).as_str()), (409, "source_lease_lost"));
    assert_eq!(server.call(&laptop, "DELETE", "/api/v2/client/sources/x-bookmarks", &value!({})).0, 200);
    let lease = text(&claim()["claim"]["leaseId"]);
    let finish = |minutes: u32| value!({ "leaseId": lease.as_str(), "cursor": "newest", "nextInMinutes": minutes });
    assert_eq!(post("x-bookmarks/finish", finish(0)).0, 400);
    assert_eq!(post("x-bookmarks/finish", finish(60)).0, 200);
    assert_eq!(text(&status()["sources"][0]["health"]["kind"]), "healthy");

    assert_eq!(post("claim", value!({ "sources": ["Not A Name"] })).0, 400);
    let agent = server.add_client("agent", "save,read");
    assert_eq!(server.call(&agent, "GET", "/api/v2/client/sources", &value!({})).0, 403);
}

#[test]
fn a_client_learns_which_items_were_imported_before() {
    let server = Server::start();
    let client = server.add_client("laptop", "import");
    let items = value!({ "items": [{
        "source": "x-bookmarks", "externalId": "1", "title": "Post", "url": null, "capturedAtMs": 1, "markdown": "# Post\n",
    }] });
    assert_eq!(server.call(&client, "POST", "/api/v2/client/items", &items).0, 200);
    let known = |source: &str, ids: Value| {
        server.call(&client, "POST", "/api/v2/client/items/known", &value!({ "source": source, "externalIds": ids }))
    };
    assert_eq!(known("x-bookmarks", value!(["2", "1"])).1, value!({ "externalIds": ["1"] }));
    assert_eq!(known("youtube", value!(["1"])).1, value!({ "externalIds": [] }));
    assert_eq!(known("x-bookmarks", value!([])).0, 400);
    let agent = server.add_client("agent", "save,read");
    let refused = value!({ "source": "x-bookmarks", "externalIds": ["1"] });
    assert_eq!(server.call(&agent, "POST", "/api/v2/client/items/known", &refused).0, 403);
}

#[test]
fn an_uploaded_image_is_stored_once_for_its_bytes() {
    let server = Server::start();
    let importer = format!("Bearer {}", server.add_client("extension", "import"));
    let agent = format!("Bearer {}", server.add_client("agent", "save,read"));
    let upload = |bearer: &str, kind: &str, body: &str| {
        let headers = [("Authorization", bearer), ("Content-Type", kind)];
        server.send("POST", "/api/v2/client/images", &headers, body)
    };

    let (status, first) = upload(&importer, "image/webp", "picture");
    assert_eq!(status, 201, "{first}");
    assert_eq!(upload(&importer, "image/webp", "picture"), (201, first.clone()));
    let first: Value = deser_json::from_str(&first).unwrap();
    let name = text(&first["name"]);
    assert_eq!(text(&first["markdown"]), format!("![[{name}]]"));
    assert_eq!(std::fs::read(server.root.path().join("notes").join(&name)).unwrap(), b"picture");
    let (_, second) = upload(&importer, "image/webp", "another picture");
    assert!(!second.contains(&name));

    assert_eq!(upload(&agent, "image/webp", "picture").0, 403);
    assert_eq!(upload(&importer, "image/png", "picture").0, 400);
    assert_eq!(upload(&importer, "image/webp", "").0, 400);
}

#[test]
fn a_server_fault_is_not_reported_as_a_bad_token() {
    let server = Server::start();
    let token = stdout(server.cli(&["client", "add", "agent", "--in-vault=Notes", "--scopes=read"])).trim().to_string();
    let database = walk(server.root.path()).into_iter().find(|path| path.ends_with("vault.db")).unwrap();
    rusqlite::Connection::open(database).unwrap().execute_batch("ALTER TABLE api_clients RENAME TO broken").unwrap();
    let (status, body) = server.call(&token, "GET", "/api/v2/client", &value!({}));
    assert_eq!((status, text(&body["error"]["code"]).as_str()), (500, "internal"));
}

fn walk(dir: &Path) -> Vec<PathBuf> {
    std::fs::read_dir(dir).unwrap().flat_map(|entry| {
        let path = entry.unwrap().path();
        if path.is_dir() { walk(&path) } else { vec![path] }
    }).collect()
}

#[test]
fn mcp_answers_the_handshake_and_reports_protocol_errors() {
    let server = Server::start();
    let agent = server.add_client("agent", "read");
    let mcp = "/api/v2/client/mcp";
    for (asked, answered) in [("2025-06-18", "2025-06-18"), ("1999-01-01", "2025-11-25")] {
        let hello = value!({
            "jsonrpc": "2.0", "id": "a", "method": "initialize",
            "params": { "protocolVersion": asked, "capabilities": {}, "clientInfo": { "name": "t", "version": "1" } },
        });
        let (status, body) = server.call(&agent, "POST", mcp, &hello);
        assert_eq!(status, 200, "{body:?}");
        assert_eq!(text(&body["result"]["protocolVersion"]), answered);
        assert_eq!(text(&body["id"]), "a");
    }
    let ready = value!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
    assert_eq!(server.call(&agent, "POST", mcp, &ready).0, 202);
    assert_eq!(server.call(&agent, "GET", mcp, &value!({})).0, 405);
    assert_eq!(server.call(&agent, "POST", mcp, &value!([1])).0, 400);
    let missing = server.tool(&agent, "get_note", value!({ "noteId": "nope" }));
    assert_eq!(missing["result"]["isError"].as_bool(), Some(true));
    let malformed = server.tool(&agent, "search_notes", value!({ "q": "butter" }));
    assert!(!malformed["error"].is_null(), "{malformed:?}");
}

#[test]
fn the_search_journal_records_hunts_only_while_it_is_on() {
    let server = Server::start();
    let host = format!("http://127.0.0.1:{}", server.port);
    let web = |method: &str, path: &str, instance: &str, body: &Value| {
        let headers = [("Origin", host.as_str()), ("X-Tansu-Server-Instance", instance), ("Content-Type", "application/json")];
        let (status, body) = server.send(method, path, &headers, &deser_json::to_string(body).unwrap());
        (status, deser_json::from_str::<Value>(&body).unwrap_or_else(|_| value!(body)))
    };
    let (_, bootstrap) = web("GET", "/api/v2/bootstrap", "", &value!({}));
    let instance = text(&bootstrap["serverInstanceId"]);
    let path = format!("/api/v2/vaults/{}/search/hunts", text(&bootstrap["vaults"][0]["vaultId"]));
    let hunt = value!({
        "startedAtMs": 1,
        "queries": [
            { "query": "buttr", "atMs": 1, "shown": [], "close": [], "dropped": [], "offline": false },
            { "query": "butter", "atMs": 2, "shown": ["n1", "n2"], "close": ["n4"], "dropped": ["n3"], "offline": true },
        ],
        "looked": [{ "noteId": "n1", "atMs": 2 }],
        "opened": { "noteId": "n2", "atMs": 3 },
    });
    let record = |hunt: &Value| web("POST", &path, &instance, hunt);
    let journal = |action: &str| stdout(server.cli(&["search-journal", action]));

    assert_eq!(record(&hunt), (200, value!({ "recorded": false })));
    journal("on");
    for _ in 0..2 {
        assert_eq!(record(&hunt), (200, value!({ "recorded": true })), "a repeated hunt is recorded once");
    }
    let vault = path.strip_suffix("/search/hunts").unwrap();
    let (_, opened) = web("GET", &format!("{vault}/bootstrap"), &instance, &value!({}));
    let mut stale = opened["settings"].clone();
    stale["searchJournal"] = value!(false);
    let save = value!({ "mutationId": "stale-tab", "settings": stale });
    let (status, saved) = web("PUT", &format!("{vault}/settings"), &instance, &save);
    assert_eq!((status, saved["settings"]["searchJournal"].as_bool()), (200, Some(true)), "{saved:?}");
    let query = |text: &str| value!({ "query": text, "atMs": 1, "shown": [], "close": [], "dropped": [], "offline": false });
    assert_eq!(record(&value!({ "startedAtMs": 1, "queries": [query("a")], "looked": [], "opened": null })).0, 200);
    let judged = |list: &str| {
        let mut judged = query("a");
        judged[list] = value!(vec!["n"; 65]);
        value!({ "queries": [judged], "opened": null })
    };
    let refuse = |mut hunt: Value| {
        hunt["startedAtMs"] = value!(1);
        hunt["looked"] = value!([]);
        assert_eq!(record(&hunt).0, 400, "{hunt:?}");
    };
    for refused in [
        value!({ "queries": [], "opened": null }),
        value!({ "queries": [query("")], "opened": null }),
        value!({ "queries": [query(&"a".repeat(1025))], "opened": null }),
        value!({ "queries": vec![query("a"); 65], "opened": null }),
        judged("shown"),
        judged("close"),
        judged("dropped"),
        value!({ "queries": [query("a")], "opened": { "noteId": "n".repeat(65), "atMs": 1 } }),
        value!({ "queries": [query("a")], "opened": null, "content": "x" }),
    ] {
        refuse(refused);
    }
    journal("off");
    assert_eq!(record(&hunt), (200, value!({ "recorded": false })));

    let exported = journal("export");
    assert_eq!(exported.lines().count(), 2, "{exported}");
    assert_eq!(deser_json::from_str::<Value>(exported.lines().next().unwrap()).unwrap(), hunt);
    assert!(journal("clear").contains("2"));
    assert_eq!(journal("export"), "");
}
