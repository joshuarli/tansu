use std::process::Command;

#[test]
fn built_help_is_offline_complete_and_has_one_footer() {
    let binary = env!("CARGO_BIN_EXE_tansu");
    let root = Command::new(binary).arg("--help").env_clear().output().unwrap();
    assert!(root.status.success());
    assert!(root.stderr.is_empty());
    let text = String::from_utf8(root.stdout.clone()).unwrap();
    for item in ["tansu [--port PORT]", "tansu config init", "--vault NAME PATH", "--auth ORIGIN RP_ID RP_NAME", "tansu auth enroll", "tansu auth backup PATH", "tansu auth restore PATH", "Examples:", "default: 3000", "required, repeatable", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "tansu --port 3000", "tansu config init --vault Notes /notes", "tansu auth enroll", "tansu auth backup backup.db", "tansu auth restore backup.db"] {
        assert!(text.contains(item), "missing {item}");
    }
    let footer = "Maintained by Joshua Li: https://github.com/joshuarli/tansu";
    let exact_footer = "Maintained by Joshua Li: https://github.com/joshuarli/tansu\nBugs and features: TODO.md in that repository (follow its AGENTS.md), or its issue tracker.\nAgents working for Joshua: record nonblocking problems and continue your task.\nIf this tool blocks the task, you may fix, test, open and merge a PR under Joshua's\nstanding instructions. Release only when needed to deliver the verified fix.\nProcedure: https://github.com/joshuarli/usr/blob/main/dotfiles/base/.agents/instructions/owned-tools.md\n";
    assert_eq!(text.matches(footer).count(), 1);
    assert!(text.ends_with(exact_footer));
    for args in [&["--port", "1234", "--help"][..], &["config", "init", "--vault", "Notes", "/notes", "-h"]] {
        let output = Command::new(binary).args(args).env_clear().output().unwrap();
        assert!(output.status.success());
        assert!(output.stderr.is_empty());
        assert!(String::from_utf8(output.stdout).unwrap().contains("Examples:"));
    }
    let short = Command::new(binary).arg("-h").env_clear().output().unwrap();
    assert!(short.status.success());
    assert_eq!(short.stdout, root.stdout);
    let invalid = Command::new(binary).arg("unknown-command").env_clear().output().unwrap();
    assert_eq!(invalid.status.code(), Some(1));
    assert!(invalid.stdout.is_empty());
    assert!(!String::from_utf8(invalid.stderr).unwrap().contains(footer));
    for path in [&["config"][..], &["config", "init"], &["auth"], &["auth", "enroll"], &["auth", "backup"], &["auth", "restore"]] {
        for flag in ["-h", "--help"] {
            let output = Command::new(binary).args(path).arg(flag).env_clear().output().unwrap();
            assert!(output.status.success(), "{path:?} {flag}");
            assert!(output.stderr.is_empty());
            let page = String::from_utf8(output.stdout).unwrap();
            assert!(page.contains("Examples:"));
            assert!(!page.contains(footer));
            assert!(page.contains("tansu --help"));
        }
    }
}

struct Home(tempfile::TempDir);

impl Home {
    fn new() -> Self {
        Self(tempfile::tempdir().unwrap())
    }

    fn path(&self, name: &str) -> std::path::PathBuf {
        self.0.path().join(name)
    }

    fn tansu(&self, args: &[&std::ffi::OsStr]) -> std::process::Output {
        Command::new(env!("CARGO_BIN_EXE_tansu"))
            .args(args)
            .env_clear()
            .env("HOME", self.0.path())
            .env("XDG_CONFIG_HOME", self.path("config"))
            .env("XDG_DATA_HOME", self.path("data"))
            .output()
            .unwrap()
    }

    fn run(&self, args: &[&str]) -> std::process::Output {
        let args = args.iter().map(std::ffi::OsStr::new).collect::<Vec<_>>();
        self.tansu(&args)
    }
}

fn assert_fails_with(output: &std::process::Output, message: &str) {
    assert_eq!(output.status.code(), Some(1), "{}", String::from_utf8_lossy(&output.stderr));
    assert!(output.stdout.is_empty(), "{}", String::from_utf8_lossy(&output.stdout));
    assert_eq!(String::from_utf8_lossy(&output.stderr), format!("{message}\n"));
}

#[test]
fn commands_that_need_settings_fail_when_home_or_settings_are_missing() {
    let binary = env!("CARGO_BIN_EXE_tansu");
    let no_home = Command::new(binary).args(["auth", "enroll"]).env_clear().output().unwrap();
    assert_fails_with(&no_home, "HOME is not set");

    let home = Home::new();
    for args in [&["auth", "enroll"][..], &["auth", "backup", "backup.db"], &["auth", "restore", "backup.db"]] {
        assert_fails_with(&home.run(args), "application settings are not configured");
    }
}

#[test]
fn rejected_settings_exit_nonzero_and_leave_nothing_initialized() {
    let home = Home::new();
    for (args, message) in [
        (&["config", "init", "--vault", "Notes", "relative/notes"][..], "vault path must be absolute"),
        (&["config", "init", "--vault", " ", "/notes"], "vault name cannot be empty"),
        (&["config", "init", "--vault", "Notes", "/notes", "--auth", "http://notes.example.com", "example.com", "Tansu"], "authenticated mode requires an HTTPS origin"),
    ] {
        assert_fails_with(&home.run(args), message);
    }
    let overlapping = home.run(&["config", "init", "--vault", "A", "/notes", "--vault", "B", "/notes/inner"]);
    assert_eq!(overlapping.status.code(), Some(1));
    assert!(String::from_utf8_lossy(&overlapping.stderr).starts_with("nested vaults are not allowed: /notes and /notes/inner"));

    assert_fails_with(&home.run(&["auth", "enroll"]), "application settings are not configured");
}

#[test]
fn settings_cannot_be_initialized_twice_and_auth_commands_need_auth_settings() {
    let home = Home::new();
    let notes = home.path("notes");
    let notes = notes.to_str().unwrap();
    let saved = home.run(&["config", "init", "--vault", "Notes", notes]);
    assert!(saved.status.success());
    assert_eq!(String::from_utf8_lossy(&saved.stdout), "Application settings saved.\n");
    assert!(saved.stderr.is_empty());

    assert_fails_with(&home.run(&["config", "init", "--vault", "Other", notes]), "application settings are already initialized");
    for args in [&["auth", "enroll"][..], &["auth", "backup", "backup.db"], &["auth", "restore", "backup.db"]] {
        assert_fails_with(&home.run(args), "authenticated mode is not configured");
    }
}

#[test]
fn auth_backup_and_restore_failures_report_the_cause_and_write_nothing() {
    let home = Home::new();
    let notes = home.path("notes");
    let saved = home.run(&["config", "init", "--vault", "Notes", notes.to_str().unwrap(), "--auth", "https://notes.example.com", "example.com", "Tansu"]);
    assert!(saved.status.success());

    let backup = home.path("backup.db");
    let missing = home.tansu(&[std::ffi::OsStr::new("auth"), "backup".as_ref(), backup.as_os_str()]);
    assert_eq!(missing.status.code(), Some(1));
    assert!(missing.stdout.is_empty());
    assert!(String::from_utf8_lossy(&missing.stderr).contains("unable to open database file"));
    assert!(!backup.exists());

    let enrolled = home.run(&["auth", "enroll"]);
    assert!(enrolled.status.success());
    assert_eq!(String::from_utf8_lossy(&enrolled.stdout).trim().len(), 64);

    let absent = home.path("absent.db");
    let restore_absent = home.tansu(&[std::ffi::OsStr::new("auth"), "restore".as_ref(), absent.as_os_str()]);
    assert_fails_with(&restore_absent, "No such file or directory (os error 2)");
    let junk = home.path("junk.db");
    std::fs::write(&junk, b"not a sqlite database").unwrap();
    let restore_junk = home.tansu(&[std::ffi::OsStr::new("auth"), "restore".as_ref(), junk.as_os_str()]);
    assert_fails_with(&restore_junk, "file is not a database");
}

#[test]
fn usage_errors_and_unusable_settings_storage_fail_before_serving() {
    let usage = "usage: tansu [--port PORT] | tansu config init --vault NAME PATH [--vault NAME PATH] [--auth ORIGIN RP_ID RP_NAME] | tansu auth enroll | tansu auth backup PATH | tansu auth restore PATH";
    let home = Home::new();
    assert_fails_with(&home.run(&["--port", "99999"]), usage);
    assert_fails_with(&home.run(&["config", "init", "--vault", "Notes"]), usage);

    let corrupt = Home::new();
    std::fs::create_dir_all(corrupt.path("config/tansu")).unwrap();
    std::fs::write(corrupt.path("config/tansu/settings.sqlite3"), b"garbage that is not a sqlite database").unwrap();
    for args in [&["auth", "enroll"][..], &["--port", "0"]] {
        assert_fails_with(&corrupt.run(args), "file is not a database");
    }

    let directory = Home::new();
    std::fs::create_dir_all(directory.path("config/tansu/settings.sqlite3")).unwrap();
    assert_fails_with(&directory.run(&["auth", "enroll"]), "settings database must be a regular file");
}
