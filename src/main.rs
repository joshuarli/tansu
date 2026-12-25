use std::ffi::OsString;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use tansu::app::App;
use tansu::api_types::{AppAuthSettings, AppSettings, AppVaultSettings, ClientScope};
use tansu::auth::{AuthError, AuthStore};
use tansu::catalog::Catalog;
use tansu::catalog::clients::ClientToken;
use tansu::config::{
    AuthConfig, Config, ConfigStore, ResolvedVault, VaultConfig, data_root_path,
    initialize_state_layout, prepare_auth_state_directory,
};
use tansu::gauges::Gauges;
use tansu::http::{
    EventEnvelope, EventSource, EventSourceError, EventSubscription, EventSubscriptionStream,
    ServerServices, serve_setup, serve_with_services,
};
use tansu::logging::{LogHub, LogMode};
use tansu::vault::{V2EventEnvelope, V2EventSubscription, VaultRuntime};

const SESSION_TTL_SECS: u64 = 8 * 60 * 60;
const OWNER_VERIFICATION_TTL_SECS: u64 = 5 * 60;
const INITIAL_ENROLLMENT_TTL_SECS: u64 = 10 * 60;

fn main() {
    if let Err(error) = run() {
        eprintln!("{error}");
        std::process::exit(1);
    }
}

fn run() -> tansu::Result<()> {
    let args = std::env::args_os().skip(1).collect::<Vec<_>>();
    if let Some(help) = help_for_args(&args) {
        print!("{help}");
        return Ok(());
    }
    match parse_command(args)? {
        Command::Serve { port } => {
            let store = ConfigStore::open_default()?;
            match store.config()? {
                Some(config) => run_server(config, store, port),
                None => run_setup_server(store, port),
            }
        }
        Command::InitializeSettings(settings) => {
            ConfigStore::open_default()?.initialize_settings(&settings)?;
            println!("Application settings saved.");
            Ok(())
        }
        Command::Transfer(command) => {
            let store = ConfigStore::open_default()?;
            run_transfer(&store, command)?;
            Ok(())
        }
        Command::Client(command) => run_client_command(&configured_config(&ConfigStore::open_default()?)?, command),
        Command::Journal { action, vault } => {
            run_journal_command(&configured_config(&ConfigStore::open_default()?)?, action, vault.as_deref())
        }
        Command::RestoreFiles { vault } => {
            run_restore_files(&configured_config(&ConfigStore::open_default()?)?, vault.as_deref())
        }
        Command::NewEpoch { vault } => {
            run_new_epoch(&configured_config(&ConfigStore::open_default()?)?, vault.as_deref())
        }
        Command::Auth(command) => {
            let config = ConfigStore::open_default()?
                .config()?
                .ok_or_else(|| tansu::Error::BadRequest("application settings are not configured".to_string()))?;
            let output = run_auth_command(&config, command)?;
            match output {
                AuthCommandOutput::EnrollmentCapability(capability) => println!("{capability}"),
                AuthCommandOutput::Message(message) => println!("{message}"),
            }
            Ok(())
        }
    }
}

fn run_setup_server(store: ConfigStore, port: u16) -> tansu::Result<()> {
    tansu::telemetry::init();
    let result = serve_setup(App::setup_only(store), port);
    tansu::telemetry::shutdown();
    result
}

fn run_server(config: Config, store: ConfigStore, port: u16) -> tansu::Result<()> {
    tansu::telemetry::init();
    let auth_config = config.auth.clone();
    let app = App::from_settings(config, store)?;
    let auth = auth_config
        .map(|auth_config| {
            prepare_auth_state_directory(&auth_config)?;
            AuthStore::open(
                &auth_config.state_directory()?,
                auth_config.policy().clone(),
                SESSION_TTL_SECS,
                OWNER_VERIFICATION_TTL_SECS,
            )
            .map(Arc::new)
            .map_err(auth_error)
        })
        .transpose()?;
    let events: Arc<dyn EventSource> = Arc::new(AppEventSource(app.clone()));
    let gauges = tansu::telemetry::is_reporting().then(|| Gauges::start(app.clone())).transpose()?;
    let result = serve_with_services(
        app,
        port,
        ServerServices {
            auth,
            events: Some(events),
        },
    );
    drop(gauges);
    tansu::telemetry::shutdown();
    result
}

#[derive(Debug, PartialEq, Eq)]
enum Command {
    Serve { port: u16 },
    InitializeSettings(AppSettings),
    Auth(AuthCommand),
    Transfer(TransferCommand),
    Client(ClientCommand),
    Journal { action: JournalAction, vault: Option<String> },
    NewEpoch { vault: Option<String> },
    RestoreFiles { vault: Option<String> },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum JournalAction {
    On,
    Off,
    Export,
    Clear,
}

#[derive(Debug, PartialEq, Eq)]
enum ClientCommand {
    Add { name: String, scopes: Vec<ClientScope>, vault: Option<String> },
    List,
    Revoke { client_id: String },
}

#[derive(Debug, PartialEq, Eq)]
enum TransferCommand {
    CanonicalExport(PathBuf),
    CanonicalImport { dir: PathBuf, vaults_dir: PathBuf },
    MarkdownExport(PathBuf),
    MarkdownImport { dir: PathBuf, vault_name: String, vault_root: PathBuf },
}

#[derive(Debug, PartialEq, Eq)]
enum AuthCommand {
    Enroll,
    Backup(PathBuf),
    Restore(PathBuf),
}

enum AuthCommandOutput {
    EnrollmentCapability(String),
    Message(String),
}

struct Argument {
    name: &'static str,
    values: &'static str,
    description: &'static str,
    usage: Usage,
    default: Option<u16>,
}

#[derive(Clone, Copy)]
enum Usage { Optional, Required, Repeated }

struct CommandHelp {
    path: &'static [&'static str],
    description: &'static str,
    arguments: &'static [Argument],
    example: &'static [&'static str],
}

const PORT: Argument = Argument { name: "--port", values: "PORT", description: "Listen on this port.", usage: Usage::Optional, default: Some(DEFAULT_PORT) };
const VAULT: Argument = Argument { name: "--vault", values: "NAME PATH", description: "Add a vault (required, repeatable).", usage: Usage::Repeated, default: None };
const AUTH: Argument = Argument { name: "--auth", values: "ORIGIN RP_ID RP_NAME", description: "Configure authentication (optional).", usage: Usage::Optional, default: None };
const BACKUP_PATH: Argument = Argument { name: "PATH", values: "", description: "Destination backup file (required).", usage: Usage::Required, default: None };
const RESTORE_PATH: Argument = Argument { name: "PATH", values: "", description: "Source backup file (required).", usage: Usage::Required, default: None };
const SERVE: CommandHelp = CommandHelp { path: &[], description: "Start the application or setup server.", arguments: &[PORT], example: &[PORT.name, "3000"] };
const INIT: CommandHelp = CommandHelp { path: &["config", "init"], description: "Initialize application settings.", arguments: &[VAULT, AUTH], example: &[VAULT.name, "Notes", "/notes"] };
const ENROLL: CommandHelp = CommandHelp { path: &["auth", "enroll"], description: "Create an initial owner enrollment capability.", arguments: &[], example: &[] };
const BACKUP: CommandHelp = CommandHelp { path: &["auth", "backup"], description: "Back up the authentication database.", arguments: &[BACKUP_PATH], example: &["backup.db"] };
const RESTORE: CommandHelp = CommandHelp { path: &["auth", "restore"], description: "Restore the authentication database from a backup.", arguments: &[RESTORE_PATH], example: &["backup.db"] };
const TRANSFER_DIR: Argument = Argument { name: "DIR", values: "", description: "Transfer directory (required).", usage: Usage::Required, default: None };
const VAULTS_DIR: Argument = Argument { name: "--vaults-dir", values: "PATH", description: "Directory that receives restored vault roots (required).", usage: Usage::Required, default: None };
const VAULT_NAME: Argument = Argument { name: "--vault-name", values: "NAME", description: "Name for the imported vault (required).", usage: Usage::Required, default: None };
const VAULT_ROOT: Argument = Argument { name: "--vault-root", values: "PATH", description: "Root directory for the imported vault (required).", usage: Usage::Required, default: None };
const CANONICAL_EXPORT: CommandHelp = CommandHelp { path: &["transfer", "canonical-export"], description: "Export the canonical tenant state to a directory.", arguments: &[TRANSFER_DIR], example: &["export"] };
const CANONICAL_IMPORT: CommandHelp = CommandHelp { path: &["transfer", "canonical-import"], description: "Restore a canonical export into the tenant store.", arguments: &[TRANSFER_DIR, VAULTS_DIR], example: &["export", VAULTS_DIR.name, "vaults"] };
const MARKDOWN_EXPORT: CommandHelp = CommandHelp { path: &["transfer", "markdown-export"], description: "Export every vault as Markdown with a sidecar manifest.", arguments: &[TRANSFER_DIR], example: &["markdown"] };
const MARKDOWN_IMPORT: CommandHelp = CommandHelp { path: &["transfer", "markdown-import"], description: "Import a Markdown directory as a new vault.", arguments: &[TRANSFER_DIR, VAULT_NAME, VAULT_ROOT], example: &["markdown", VAULT_NAME.name, "Notes", VAULT_ROOT.name, "vaults/main"] };
const CLIENT_NAME: Argument = Argument { name: "NAME", values: "", description: "Name that identifies the client (required).", usage: Usage::Required, default: None };
const CLIENT_SCOPES: Argument = Argument { name: "--scopes", values: "LIST", description: "Comma-separated save, import and read (required).", usage: Usage::Required, default: None };
const CLIENT_VAULT: Argument = Argument { name: "--in-vault", values: "NAME", description: "Vault the client may use (needed with several vaults).", usage: Usage::Optional, default: None };
const JOURNAL_VAULT: Argument = Argument { name: CLIENT_VAULT.name, values: "NAME", description: "Vault whose journal to use (needed with several vaults).", usage: Usage::Optional, default: None };
const CLIENT_ID: Argument = Argument { name: "CLIENT_ID", values: "", description: "Identifier from client list (required).", usage: Usage::Required, default: None };
const CLIENT_ADD: CommandHelp = CommandHelp { path: &["client", "add"], description: "Create an API client and print its token once.", arguments: &[CLIENT_NAME, CLIENT_SCOPES, CLIENT_VAULT], example: &["extension", CLIENT_SCOPES.name, "save,import"] };
const CLIENT_LIST: CommandHelp = CommandHelp { path: &["client", "list"], description: "List API clients and their scopes.", arguments: &[], example: &[] };
const CLIENT_REVOKE: CommandHelp = CommandHelp { path: &["client", "revoke"], description: "Revoke an API client at once.", arguments: &[CLIENT_ID], example: &["0123456789abcdef0123456789abcdef"] };
const JOURNAL_ON: CommandHelp = CommandHelp { path: &["search-journal", "on"], description: "Record searches, the notes they showed and the note opened.", arguments: &[JOURNAL_VAULT], example: &[] };
const JOURNAL_OFF: CommandHelp = CommandHelp { path: &["search-journal", "off"], description: "Stop recording searches and keep the recorded ones.", arguments: &[JOURNAL_VAULT], example: &[] };
const JOURNAL_EXPORT: CommandHelp = CommandHelp { path: &["search-journal", "export"], description: "Print recorded searches as JSON lines.", arguments: &[JOURNAL_VAULT], example: &[] };
const JOURNAL_CLEAR: CommandHelp = CommandHelp { path: &["search-journal", "clear"], description: "Delete every recorded search.", arguments: &[JOURNAL_VAULT], example: &[] };
const EPOCH_VAULT: Argument = Argument { name: CLIENT_VAULT.name, values: "NAME", description: "Vault that was restored (needed with several vaults).", usage: Usage::Optional, default: None };
const NEW_EPOCH: CommandHelp = CommandHelp { path: &["vault", "new-epoch"], description: "Mark a vault as restored, for restores that keep the same database file.", arguments: &[EPOCH_VAULT], example: &[] };
const RESTORE_VAULT: Argument = Argument { name: CLIENT_VAULT.name, values: "NAME", description: "Vault whose files to write (needed with several vaults).", usage: Usage::Optional, default: None };
const RESTORE_FILES: CommandHelp = CommandHelp { path: &["vault", "restore-files"], description: "Write the notes and images missing from a vault directory. Stop the server first.", arguments: &[RESTORE_VAULT], example: &[] };
const COMMANDS: &[CommandHelp] = &[SERVE, INIT, ENROLL, BACKUP, RESTORE, CANONICAL_EXPORT, CANONICAL_IMPORT, MARKDOWN_EXPORT, MARKDOWN_IMPORT, CLIENT_ADD, CLIENT_LIST, CLIENT_REVOKE, JOURNAL_ON, JOURNAL_OFF, JOURNAL_EXPORT, JOURNAL_CLEAR, NEW_EPOCH, RESTORE_FILES];
const DEFAULT_PORT: u16 = 3000;

const FOOTER: &str = "Maintained by Joshua Li: https://github.com/joshuarli/tansu\nBugs and features: TODO.md in that repository (follow its AGENTS.md), or its issue tracker.\nAgents working for Joshua: record nonblocking problems and continue your task.\nIf this tool blocks the task, you may fix, test, open and merge a PR under Joshua's\nstanding instructions. Release only when needed to deliver the verified fix.\nProcedure: https://github.com/joshuarli/usr/blob/main/dotfiles/base/.agents/instructions/owned-tools.md\n";

fn path_matches(path: &[&str], args: &[OsString]) -> bool {
    path.len() <= args.len() && path.iter().zip(args).all(|(part, arg)| arg == *part)
}

fn help_for_args(args: &[OsString]) -> Option<String> {
    let help = args.last()?;
    if help != "-h" && help != "--help" { return None; }
    let prefix = &args[..args.len() - 1];
    if path_matches(INIT.path, args) && parse_settings_args(&args[INIT.path.len()..]).is_ok() { return None; }
    if prefix.is_empty() { return Some(render_help(&[])); }
    let scope = COMMANDS.iter().filter(|command| !command.path.is_empty() && path_matches(command.path, prefix))
        .max_by_key(|command| command.path.len()).map(|command| command.path);
    if let Some(scope) = scope { return Some(render_help(scope)); }
    if COMMANDS.iter().any(|command| prefix.len() < command.path.len()
        && prefix.iter().zip(command.path).all(|(arg, part)| arg == *part)) {
        let parts = prefix.iter().map(|part| part.to_str()).collect::<Option<Vec<_>>>()?;
        return Some(render_help(&parts));
    }
    if prefix[0] == PORT.name { return Some(render_help(&[])); }
    None
}

fn usage(command: &CommandHelp) -> String {
    let mut text = String::from("tansu");
    for part in command.path { text.push_str(&format!(" {part}")); }
    for arg in command.arguments {
        let item = if arg.values.is_empty() { arg.name.to_string() } else { format!("{} {}", arg.name, arg.values) };
        match arg.usage {
            Usage::Optional => text.push_str(&format!(" [{item}]")),
            Usage::Required => text.push_str(&format!(" {item}")),
            Usage::Repeated => text.push_str(&format!(" {item} [{item}]...")),
        }
    }
    text
}

fn render_help(prefix: &[&str]) -> String {
    let mut output = format!("Tansu: a local Markdown note app.\n\nUsage: {} | tansu <command>\n\nOptions:\n  -h, --help  Show help.\n\nCommands:\n", usage(&SERVE));
    let commands = || COMMANDS.iter().filter(|command| command.path.starts_with(prefix));
    for command in commands() {
        output.push_str(&format!("\n  {}\n    {}\n", usage(command), command.description));
        for arg in command.arguments {
            output.push_str(&format!("    {}{}{}  {}", arg.name, if arg.values.is_empty() { "" } else { " " }, arg.values, arg.description));
            if let Some(value) = arg.default { output.push_str(&format!(" (default: {value})")); }
            output.push('\n');
        }
    }
    output.push_str("\nEnvironment:\n  XDG_CONFIG_HOME  Settings directory (default: $HOME/.config).\n  XDG_DATA_HOME  Application data directory (default: $HOME/.local/share).\n  HOME  Used for default directories and tilde expansion.\n  TANSU_LOGS  Logging output mode.\n  TANSU_STATS_ENDPOINT, TANSU_STATS_TOKEN, TANSU_STATS_SERVICE, TANSU_STATS_RELEASE,\n  TANSU_RELEASE, TANSU_STATS_INSTANCE, HOSTNAME, TANSU_STATS_HOST  Telemetry settings.\n  TANSU_WEB_HMR  Enable development web hot reload when set to 1 in debug builds.\n");
    output.push_str("\nExamples:\n");
    for command in commands() {
        let invocation = command.path.iter().chain(command.example).copied().collect::<Vec<_>>().join(" ");
        output.push_str(&format!("  tansu {invocation}\n"));
    }
    if prefix.is_empty() { output.push_str(&format!("\n{FOOTER}")); }
    else { output.push_str("\nRun tansu --help for the complete reference.\n"); }
    output
}

fn parse_command(args: impl IntoIterator<Item = OsString>) -> tansu::Result<Command> {
    let args = args.into_iter().collect::<Vec<_>>();
    match args.as_slice() {
        [] => Ok(Command::Serve { port: DEFAULT_PORT }),
        [flag, port] if flag == PORT.name => {
            let port = port
                .to_str()
                .and_then(|port| port.parse().ok())
                .ok_or_else(usage_error)?;
            Ok(Command::Serve { port })
        }
        [config, init, args @ ..] if config == INIT.path[0] && init == INIT.path[1] => {
            Ok(Command::InitializeSettings(parse_settings_args(args)?))
        }
        [auth, subcommand] if auth == ENROLL.path[0] && subcommand == ENROLL.path[1] => {
            Ok(Command::Auth(AuthCommand::Enroll))
        }
        [auth, subcommand, path] if auth == BACKUP.path[0] && subcommand == BACKUP.path[1] => {
            Ok(Command::Auth(AuthCommand::Backup(PathBuf::from(path))))
        }
        [auth, subcommand, path] if auth == RESTORE.path[0] && subcommand == RESTORE.path[1] => {
            Ok(Command::Auth(AuthCommand::Restore(PathBuf::from(path))))
        }
        [transfer, subcommand, dir]
            if transfer == "transfer" && subcommand == CANONICAL_EXPORT.path[1] =>
        {
            Ok(Command::Transfer(TransferCommand::CanonicalExport(PathBuf::from(dir))))
        }
        [transfer, subcommand, dir]
            if transfer == "transfer" && subcommand == MARKDOWN_EXPORT.path[1] =>
        {
            Ok(Command::Transfer(TransferCommand::MarkdownExport(PathBuf::from(dir))))
        }
        [transfer, subcommand, dir, flag, vaults_dir]
            if transfer == "transfer"
                && subcommand == CANONICAL_IMPORT.path[1]
                && flag == VAULTS_DIR.name =>
        {
            Ok(Command::Transfer(TransferCommand::CanonicalImport {
                dir: PathBuf::from(dir),
                vaults_dir: PathBuf::from(vaults_dir),
            }))
        }
        [transfer, subcommand, dir, rest @ ..]
            if transfer == "transfer" && subcommand == MARKDOWN_IMPORT.path[1] =>
        {
            let (vault_name, vault_root) = parse_markdown_import_args(rest)?;
            Ok(Command::Transfer(TransferCommand::MarkdownImport {
                dir: PathBuf::from(dir),
                vault_name,
                vault_root,
            }))
        }
        [client, add, name, rest @ ..] if client == CLIENT_ADD.path[0] && add == CLIENT_ADD.path[1] => {
            let (scopes, vault) = parse_client_options(rest)?;
            Ok(Command::Client(ClientCommand::Add { name: utf8_argument(name)?, scopes, vault }))
        }
        [client, list] if client == CLIENT_LIST.path[0] && list == CLIENT_LIST.path[1] => {
            Ok(Command::Client(ClientCommand::List))
        }
        [client, revoke, client_id] if client == CLIENT_REVOKE.path[0] && revoke == CLIENT_REVOKE.path[1] => {
            Ok(Command::Client(ClientCommand::Revoke { client_id: utf8_argument(client_id)? }))
        }
        [journal, action, rest @ ..] if journal == JOURNAL_ON.path[0] => {
            let actions = [
                (JOURNAL_ON, JournalAction::On),
                (JOURNAL_OFF, JournalAction::Off),
                (JOURNAL_EXPORT, JournalAction::Export),
                (JOURNAL_CLEAR, JournalAction::Clear),
            ];
            let (_, action) = actions
                .into_iter()
                .find(|(command, _)| action == command.path[1])
                .ok_or_else(usage_error)?;
            Ok(Command::Journal { action, vault: parse_in_vault(rest)? })
        }
        [vault, new_epoch, rest @ ..] if vault == NEW_EPOCH.path[0] && new_epoch == NEW_EPOCH.path[1] => {
            Ok(Command::NewEpoch { vault: parse_in_vault(rest)? })
        }
        [vault, restore, rest @ ..] if vault == RESTORE_FILES.path[0] && restore == RESTORE_FILES.path[1] => {
            Ok(Command::RestoreFiles { vault: parse_in_vault(rest)? })
        }
        _ => Err(usage_error()),
    }
}

fn parse_in_vault(args: &[OsString]) -> tansu::Result<Option<String>> {
    match args {
        [] => Ok(None),
        [flag, name] if flag == CLIENT_VAULT.name => Ok(Some(utf8_argument(name)?)),
        [joined] => utf8_argument(joined)?
            .split_once('=')
            .filter(|(flag, _)| *flag == CLIENT_VAULT.name)
            .map(|(_, name)| Some(name.to_string()))
            .ok_or_else(usage_error),
        _ => Err(usage_error()),
    }
}

fn utf8_argument(value: &OsString) -> tansu::Result<String> {
    value.to_str().map(str::to_string).ok_or_else(usage_error)
}

fn parse_client_options(args: &[OsString]) -> tansu::Result<(Vec<ClientScope>, Option<String>)> {
    let (mut scopes, mut vault) = (None, None);
    let mut args = args.iter();
    while let Some(arg) = args.next() {
        let arg = utf8_argument(arg)?;
        let (name, value) = match arg.split_once('=') {
            Some((name, value)) => (name, value.to_string()),
            None => (arg.as_str(), utf8_argument(args.next().ok_or_else(usage_error)?)?),
        };
        if name == CLIENT_SCOPES.name && scopes.is_none() {
            scopes = Some(parse_scopes(&value)?);
        } else if name == CLIENT_VAULT.name && vault.is_none() {
            vault = Some(value);
        } else {
            return Err(usage_error());
        }
    }
    Ok((scopes.ok_or_else(usage_error)?, vault))
}

fn parse_scopes(list: &str) -> tansu::Result<Vec<ClientScope>> {
    let mut scopes = Vec::new();
    for name in list.split(',') {
        let scope = match name {
            "save" => ClientScope::Save,
            "import" => ClientScope::Import,
            "read" => ClientScope::Read,
            _ => return Err(usage_error()),
        };
        if !scopes.contains(&scope) {
            scopes.push(scope);
        }
    }
    Ok(scopes)
}

fn scope_name(scope: ClientScope) -> &'static str {
    match scope {
        ClientScope::Save => "save",
        ClientScope::Import => "import",
        ClientScope::Read => "read",
    }
}

fn pick_vault<'a>(vaults: &'a [ResolvedVault], wanted: Option<&str>) -> tansu::Result<&'a ResolvedVault> {
    match (wanted, vaults) {
        (None, [only]) => Ok(only),
        (None, _) => Err(tansu::Error::BadRequest(format!("name the vault with {}", CLIENT_VAULT.name))),
        (Some(wanted), vaults) => vaults
            .iter()
            .find(|vault| vault.name == wanted)
            .ok_or_else(|| tansu::Error::BadRequest(format!("no vault is named {wanted}"))),
    }
}

fn run_journal_command(config: &Config, action: JournalAction, vault: Option<&str>) -> tansu::Result<()> {
    let (_, vaults) = initialize_state_layout(&config.data_root, &config.vaults)?;
    let mut catalog = Catalog::open_current(&pick_vault(&vaults, vault)?.state_path.join("vault.db"))?;
    match action {
        JournalAction::On => {
            catalog.set_search_journal(true)?;
            println!("Search journal on. Reload open Tansu windows to start recording.");
        }
        JournalAction::Off => {
            catalog.set_search_journal(false)?;
            println!("Search journal off.");
        }
        JournalAction::Export => {
            for hunt in catalog.hunts()? {
                println!("{hunt}");
            }
        }
        JournalAction::Clear => println!("Recorded searches deleted: {}", catalog.clear_hunts()?),
    }
    Ok(())
}

fn run_restore_files(config: &Config, vault: Option<&str>) -> tansu::Result<()> {
    let (_, vaults) = initialize_state_layout(&config.data_root, &config.vaults)?;
    let restored = tansu::vault::restore_files(pick_vault(&vaults, vault)?)?;
    println!("Files written: {}", restored.written);
    for path in restored.unrecoverable {
        println!("Not written, because its stored content is missing or damaged: {path}");
    }
    Ok(())
}

fn run_new_epoch(config: &Config, vault: Option<&str>) -> tansu::Result<()> {
    let (_, vaults) = initialize_state_layout(&config.data_root, &config.vaults)?;
    Catalog::open_current(&pick_vault(&vaults, vault)?.state_path.join("vault.db"))?.request_new_epoch()?;
    println!("The vault begins a new epoch when Tansu next starts. Restart Tansu now if it is running.");
    Ok(())
}

fn run_client_command(config: &Config, command: ClientCommand) -> tansu::Result<()> {
    let (_, vaults) = initialize_state_layout(&config.data_root, &config.vaults)?;
    let open = |vault: &ResolvedVault| Catalog::open_current(&vault.state_path.join("vault.db"));
    match command {
        ClientCommand::Add { name, scopes, vault } => {
            let vault = pick_vault(&vaults, vault.as_deref())?;
            let issued = open(vault)?.add_client(&name, &scopes)?;
            println!(
                "{}",
                ClientToken { vault_id: &vault.vault_id, client_id: &issued.client_id, secret: &issued.secret }
            );
        }
        ClientCommand::List => {
            for vault in &vaults {
                for client in open(vault)?.clients()? {
                    let scopes = client.scopes.into_iter().map(scope_name).collect::<Vec<_>>().join(",");
                    let state = if client.revoked_at_ms.is_some() { "revoked" } else { "active" };
                    println!("{}\t{state}\t{scopes}\t{}\t{}", client.client_id, vault.name, client.name);
                }
            }
        }
        ClientCommand::Revoke { client_id } => {
            for vault in &vaults {
                if open(vault)?.revoke_client(&client_id)? {
                    println!("Client revoked.");
                    return Ok(());
                }
            }
            return Err(tansu::Error::BadRequest("no active client has that identifier".to_string()));
        }
    }
    Ok(())
}

fn parse_settings_args(args: &[OsString]) -> tansu::Result<AppSettings> {
    let mut vaults = Vec::new();
    let mut auth = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].to_str() {
            Some(name) if name == VAULT.name && index + 2 < args.len() => {
                let name = args[index + 1].to_str().ok_or_else(usage_error)?;
                let path = args[index + 2].to_str().ok_or_else(usage_error)?;
                vaults.push(AppVaultSettings { name: name.to_string(), path: path.to_string() });
                index += 3;
            }
            Some(name) if name == AUTH.name && index + 3 < args.len() && auth.is_none() => {
                auth = Some(AppAuthSettings {
                    external_origin: args[index + 1].to_str().ok_or_else(usage_error)?.to_string(),
                    rp_id: args[index + 2].to_str().ok_or_else(usage_error)?.to_string(),
                    rp_name: args[index + 3].to_str().ok_or_else(usage_error)?.to_string(),
                });
                index += 4;
            }
            _ => return Err(usage_error()),
        }
    }
    if vaults.is_empty() {
        return Err(usage_error());
    }
    Ok(AppSettings { vaults, auth })
}

fn usage_error() -> tansu::Error {
    let forms = COMMANDS.iter().map(|command| usage(command).replace("]...", "]"))
        .collect::<Vec<_>>().join(" | ");
    tansu::Error::BadRequest(format!("usage: {forms}"))
}

fn run_auth_command(config: &Config, command: AuthCommand) -> tansu::Result<AuthCommandOutput> {
    let auth_config = config
        .auth
        .as_ref()
        .ok_or_else(|| tansu::Error::BadRequest("authenticated mode is not configured".into()))?;
    prepare_auth_state_directory(auth_config)?;
    match command {
        AuthCommand::Enroll => create_initial_enrollment(auth_config),
        AuthCommand::Backup(path) => {
            AuthStore::backup_to(&auth_config.state_directory()?, &path).map_err(auth_error)?;
            Ok(AuthCommandOutput::Message(format!("Auth database backed up to {}", path.display())))
        }
        AuthCommand::Restore(path) => {
            AuthStore::restore_from_backup(&auth_config.state_directory()?, &path).map_err(auth_error)?;
            Ok(AuthCommandOutput::Message(format!("Auth database restored from {}", path.display())))
        }
    }
}

fn parse_markdown_import_args(args: &[OsString]) -> tansu::Result<(String, PathBuf)> {
    let mut vault_name: Option<String> = None;
    let mut vault_root: Option<PathBuf> = None;
    let mut index = 0;
    while index < args.len() {
        match args[index].to_str() {
            Some(name) if name == VAULT_NAME.name && index + 1 < args.len() && vault_name.is_none() => {
                vault_name = Some(
                    args[index + 1]
                        .to_str()
                        .ok_or_else(usage_error)?
                        .to_string(),
                );
                index += 2;
            }
            Some(name) if name == VAULT_ROOT.name && index + 1 < args.len() && vault_root.is_none() => {
                vault_root = Some(PathBuf::from(&args[index + 1]));
                index += 2;
            }
            _ => return Err(usage_error()),
        }
    }
    match (vault_name, vault_root) {
        (Some(name), Some(root)) => Ok((name, root)),
        _ => Err(usage_error()),
    }
}

fn configured_config(store: &ConfigStore) -> tansu::Result<Config> {
    store
        .config()?
        .ok_or_else(|| tansu::Error::BadRequest("application settings are not configured".to_string()))
}

fn persist_vaults(store: &ConfigStore, imported: &[VaultConfig]) -> tansu::Result<()> {
    let mut settings = store.settings()?.unwrap_or(AppSettings {
        vaults: Vec::new(),
        auth: None,
    });
    for vault in imported {
        let path = vault.path.to_string_lossy().to_string();
        if !settings.vaults.iter().any(|existing| existing.path == path) {
            settings.vaults.push(AppVaultSettings {
                name: vault.name.clone(),
                path,
            });
        }
    }
    if store.settings()?.is_none() {
        store.initialize_settings(&settings)
    } else {
        store.save_settings(&settings)
    }
}

fn open_vaults_for_export(
    resolved: &[tansu::config::ResolvedVault],
) -> tansu::Result<()> {
    for (index, vault) in resolved.iter().enumerate() {
        let runtime = VaultRuntime::open(index, vault, LogHub::new(LogMode::Off))?;
        drop(runtime);
    }
    Ok(())
}

fn run_transfer(store: &ConfigStore, command: TransferCommand) -> tansu::Result<()> {
    match command {
        TransferCommand::CanonicalExport(dir) => {
            let config = configured_config(store)?;
            let (_, resolved) =
                tansu::config::initialize_state_layout(&config.data_root, &config.vaults)?;
            open_vaults_for_export(&resolved)?;
            tansu::transfer::export_canonical(&resolved, &dir)?;
            println!("Canonical export written to {}", dir.display());
        }
        TransferCommand::MarkdownExport(dir) => {
            let config = configured_config(store)?;
            let (_, resolved) =
                tansu::config::initialize_state_layout(&config.data_root, &config.vaults)?;
            open_vaults_for_export(&resolved)?;
            for vault in &resolved {
                tansu::transfer::export_markdown(vault, &dir.join(&vault.vault_id))?;
            }
            println!("Markdown export written to {}", dir.display());
        }
        TransferCommand::CanonicalImport { dir, vaults_dir } => {
            let data_root = data_root_path()?;
            let resolved = tansu::transfer::import_canonical(&data_root, &dir, &vaults_dir)?;
            let imported: Vec<VaultConfig> = resolved
                .iter()
                .map(|vault| VaultConfig {
                    name: vault.name.clone(),
                    path: vault.path.clone(),
                })
                .collect();
            persist_vaults(store, &imported)?;
            println!("Canonical export restored from {}", dir.display());
        }
        TransferCommand::MarkdownImport {
            dir,
            vault_name,
            vault_root,
        } => {
            let data_root = data_root_path()?;
            std::fs::create_dir_all(&vault_root)?;
            let canonical_root = vault_root.canonicalize()?;
            let mut configs: Vec<VaultConfig> = store
                .config()?
                .map(|config| config.vaults)
                .unwrap_or_default();
            configs.push(VaultConfig {
                name: vault_name,
                path: canonical_root,
            });
            let (_, resolved) = tansu::config::initialize_state_layout(&data_root, &configs)?;
            let vault = resolved
                .last()
                .ok_or_else(|| tansu::Error::Internal("imported vault was not resolved".to_string()))?;
            let imported = tansu::transfer::import_markdown(vault, &dir)?;
            persist_vaults(store, &configs)?;
            println!("Imported {imported} notes into {}", vault.name);
        }
    }
    Ok(())
}

fn create_initial_enrollment(auth_config: &AuthConfig) -> tansu::Result<AuthCommandOutput> {
    let auth = AuthStore::open(
        &auth_config.state_directory()?,
        auth_config.policy().clone(),
        SESSION_TTL_SECS,
        OWNER_VERIFICATION_TTL_SECS,
    )
    .map_err(auth_error)?;
    let (capability, _) = match auth.create_enrollment_capability(unix_time_seconds()?, INITIAL_ENROLLMENT_TTL_SECS) {
        Ok(capability) => capability,
        Err(AuthError::InvalidRequest(message)) if message == "initial enrollment is already complete" => {
            return Err(tansu::Error::BadRequest(
                "an owner credential already exists; sign in with a passkey before adding another".into(),
            ));
        }
        Err(error) => return Err(auth_error(error)),
    };
    Ok(AuthCommandOutput::EnrollmentCapability(capability))
}

fn unix_time_seconds() -> tansu::Result<u64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_secs())
        .map_err(|error| tansu::Error::Internal(error.to_string()))
}

fn auth_error(error: AuthError) -> tansu::Error {
    tansu::Error::Internal(error.to_string())
}

struct AppEventSource(App);

impl EventSource for AppEventSource {
    fn subscribe(
        &self,
        vault_id: &str,
        after_event_version: Option<u64>,
    ) -> std::result::Result<EventSubscription, EventSourceError> {
        let vault = self.0.vault_by_id(vault_id).map_err(|error| match error {
            tansu::Error::NotFound(_) => EventSourceError::VaultNotFound,
            tansu::Error::VaultUnavailable { message, .. } => EventSourceError::VaultUnavailable(message),
            error => EventSourceError::Internal(error.to_string()),
        })?;
        let subscription = vault
            .subscribe_v2_events(after_event_version)
            .map_err(|error| EventSourceError::Internal(error.to_string()))?;
        Ok(EventSubscription {
            replay: subscription.replay.into_iter().map(event_envelope).collect(),
            current_version: subscription.current_version,
            resync_required: subscription.resync_required,
            events: Box::new(AppEventStream(subscription.events)),
        })
    }
}

struct AppEventStream(V2EventSubscription);

impl EventSubscriptionStream for AppEventStream {
    fn capacity(&self) -> usize {
        self.0.capacity()
    }

    fn recv_timeout(
        &mut self,
        timeout: std::time::Duration,
    ) -> std::result::Result<EventEnvelope, std::sync::mpsc::RecvTimeoutError> {
        self.0.recv_timeout(timeout).map(event_envelope)
    }
}

fn event_envelope(event: V2EventEnvelope) -> EventEnvelope {
    EventEnvelope {
        event_version: event.event_version,
        payload: event.payload,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn help_flags_used_as_settings_values_remain_values() {
        let args = ["config", "init", "--vault", "Notes", "--help"].map(OsString::from);
        assert!(help_for_args(&args).is_none());
        assert!(parse_command(args).is_ok());
    }

    #[test]
    fn schema_names_are_unique_in_each_scope() {
        for (index, command) in COMMANDS.iter().enumerate() {
            assert!(!COMMANDS[..index].iter().any(|other| other.path == command.path));
            for (arg_index, argument) in command.arguments.iter().enumerate() {
                assert!(!command.arguments[..arg_index].iter().any(|other| other.name == argument.name));
            }
        }
    }

    #[test]
    fn help_examples_parse_without_side_effects() {
        for command in COMMANDS {
            assert!(parse_command(command.path.iter().chain(command.example).map(OsString::from)).is_ok(), "{}", usage(command));
        }
    }

    #[test]
    fn parses_server_and_auth_commands_without_decoding_paths() {
        assert_eq!(parse_command([]).unwrap(), Command::Serve { port: 3000 });
        assert_eq!(
            parse_command(["--port".into(), "4312".into()]).unwrap(),
            Command::Serve { port: 4312 },
        );
        assert_eq!(
            parse_command(["auth".into(), "enroll".into()]).unwrap(),
            Command::Auth(AuthCommand::Enroll),
        );
        assert!(parse_command(["migrate".into()]).is_err());
        let path = OsString::from("backup.db");
        assert_eq!(
            parse_command(["auth".into(), "backup".into(), path.clone()]).unwrap(),
            Command::Auth(AuthCommand::Backup(PathBuf::from(path))),
        );
        assert!(parse_command(["auth".into(), "unknown".into()]).is_err());
    }

    #[test]
    fn parses_app_settings_initialization_command() {
        assert_eq!(
            parse_command([
                "config".into(), "init".into(),
                "--vault".into(), "Notes".into(), "/notes".into(),
                "--vault".into(), "Work".into(), "/work".into(),
                "--auth".into(), "https://notes.example.com".into(),
                "example.com".into(), "Tansu".into(),
            ]).unwrap(),
            Command::InitializeSettings(AppSettings {
                vaults: vec![
                    AppVaultSettings { name: "Notes".into(), path: "/notes".into() },
                    AppVaultSettings { name: "Work".into(), path: "/work".into() },
                ],
                auth: Some(AppAuthSettings {
                    external_origin: "https://notes.example.com".into(),
                    rp_id: "example.com".into(),
                    rp_name: "Tansu".into(),
                }),
            }),
        );
        assert!(parse_command(["config".into(), "init".into()]).is_err());
        assert!(parse_command([
            "config".into(), "init".into(), "--vault".into(), "Notes".into(), "/notes".into(),
            "--auth".into(), "https://notes.example.com".into(), "example.com".into(),
        ]).is_err());
    }

    #[test]
    fn rejects_non_utf8_port_but_preserves_non_utf8_backup_path() {
        {
            use std::os::unix::ffi::OsStringExt;
            let non_utf8 = OsString::from_vec(vec![0xff]);
            assert!(parse_command(["--port".into(), non_utf8.clone()]).is_err());
            assert_eq!(
                parse_command(["auth".into(), "backup".into(), non_utf8.clone()]).unwrap(),
                Command::Auth(AuthCommand::Backup(PathBuf::from(non_utf8))),
            );
        }
    }

}
