use crate::api_types::{BrowserEvent, BrowserKind, BrowserOutcome, BrowserReport};
use stats_producer::{OperationEvent, Producer, ProducerConfig, ProducerError, Trace};
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

const QUEUE_LIMIT: usize = 256;
const MAX_REPORT_EVENTS: usize = 64;
const MAX_BROWSER_RELEASES: usize = 8;
const MAX_DURATION_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_WORK: u64 = 1_000_000_000_000;
/// Stats refuses a whole batch for one event older than seven days.
const MAX_AGE_MS: u64 = 6 * 24 * 60 * 60 * 1000;
const FULL_QUEUE_RETRY_MS: u32 = 10_000;

pub struct Telemetry {
    service: Option<Service>,
}

struct Service {
    has_reported_loss: AtomicBool,
    config: ProducerConfig,
    server: Producer,
    /// One producer for each release that a browser runs, because a producer reports one release.
    /// Their queues keep a browser that was offline from pushing out the server's own events.
    browsers: Mutex<BTreeMap<String, Arc<Producer>>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BrowserReportError {
    Invalid(&'static str),
    Full { retry_after_ms: u32 },
}

impl Telemetry {
    pub fn from_env() -> Self {
        Self { service: config_from_env().and_then(|config| Service::new(config).ok()) }
    }

    pub fn new(config: ProducerConfig) -> Result<Self, ProducerError> {
        Ok(Self { service: Some(Service::new(config)?) })
    }

    pub fn record(&self, operation: &str, outcome: &str, duration_ms: u64, work: impl IntoIterator<Item = (&'static str, u64)>) {
        let Some(service) = &self.service else { return };
        service.record(event(operation, outcome, duration_ms, work));
    }

    fn record_failure(&self, operation: &str, error_code: &'static str, duration_ms: u64, work: impl IntoIterator<Item = (&'static str, u64)>) {
        let Some(service) = &self.service else { return };
        let mut event = event(operation, "failed", duration_ms, work);
        event.error_code = Some(error_code.to_owned());
        service.record(event);
    }

    pub fn record_response(&self, operation: &str, error_code: Option<&str>, duration_ms: u64, bytes: [u64; 2], trace: Option<Trace>) {
        let Some(service) = &self.service else { return };
        let [request_bytes, response_bytes] = bytes;
        let outcome = if error_code.is_none() { "ok" } else { "failed" };
        let mut event = event(operation, outcome, duration_ms, [("request_bytes", request_bytes), ("response_bytes", response_bytes)]);
        event.error_code = error_code.map(str::to_owned);
        event.trace = trace;
        service.record(event);
    }

    /// Passes on what a browser measured. False when this server reports to no Stats service.
    pub fn record_browser(&self, report: BrowserReport) -> Result<bool, BrowserReportError> {
        validate(&report).map_err(BrowserReportError::Invalid)?;
        let Some(service) = &self.service else { return Ok(false) };
        let mut browsers = service.browsers.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if !browsers.contains_key(&report.release) {
            if browsers.len() == MAX_BROWSER_RELEASES {
                return Err(BrowserReportError::Full { retry_after_ms: FULL_QUEUE_RETRY_MS });
            }
            let producer = Producer::new(ProducerConfig {
                release: report.release.clone(),
                instance: None,
                host: None,
                ..service.config.clone()
            })
            .map_err(|_| BrowserReportError::Invalid("unusable release"))?;
            browsers.insert(report.release.clone(), Arc::new(producer));
        }
        let producer = &browsers[&report.release];
        if producer.stats().queued + report.events.len() + 2 > QUEUE_LIMIT {
            return Err(BrowserReportError::Full { retry_after_ms: FULL_QUEUE_RETRY_MS });
        }
        let now = now_ms();
        let (fresh, expired): (Vec<_>, Vec<_>) = report.events.iter().partition(|event| event.age_ms <= MAX_AGE_MS);
        for event in fresh {
            producer.record(browser_event(event, report.browser, now));
        }
        if let Some(loss) = &report.lost {
            producer.record(loss_event(&loss.id, u64::from(loss.count), report.browser));
        }
        if let Some(first) = expired.first() {
            producer.record(loss_event(&first.id, expired.len() as u64, report.browser));
        }
        service.report_first_loss(producer);
        Ok(true)
    }

    pub fn flush(&self) {
        self.each_producer(|producer| {
            let _ = producer.flush();
        });
    }

    pub fn shutdown(&self) {
        self.each_producer(|producer| {
            let _ = producer.shutdown();
        });
        let dropped = self.dropped();
        if dropped > 0 {
            eprintln!("telemetry: Stats did not receive {dropped} events");
        }
    }

    fn each_producer(&self, act: impl Fn(&Producer)) {
        let Some(service) = &self.service else { return };
        act(&service.server);
        let browsers = service.browsers.lock().unwrap_or_else(|poisoned| poisoned.into_inner()).values().cloned().collect::<Vec<_>>();
        browsers.iter().for_each(|producer| act(producer));
    }

    /// The events of the server and of browsers that Stats did not receive.
    pub fn dropped(&self) -> u64 {
        let dropped = AtomicU64::new(0);
        self.each_producer(|producer| {
            dropped.fetch_add(producer.stats().dropped, Ordering::Relaxed);
        });
        dropped.into_inner()
    }

    pub fn last_error(&self) -> Option<String> {
        self.service.as_ref().and_then(|service| service.server.stats().last_error)
    }
}

impl Service {
    fn new(config: ProducerConfig) -> Result<Self, ProducerError> {
        let config = ProducerConfig { queue_limit: QUEUE_LIMIT, ..config };
        Ok(Self {
            has_reported_loss: AtomicBool::new(false),
            server: Producer::new(config.clone())?,
            config,
            browsers: Mutex::default(),
        })
    }

    fn record(&self, event: OperationEvent) {
        self.server.record(event);
        self.report_first_loss(&self.server);
    }

    fn report_first_loss(&self, producer: &Producer) {
        if self.has_reported_loss.load(Ordering::Relaxed) {
            return;
        }
        let stats = producer.stats();
        if stats.dropped > 0 && !self.has_reported_loss.swap(true, Ordering::Relaxed) {
            let reason = stats.last_error.as_deref().unwrap_or("the queue is full");
            eprintln!("telemetry: Stats is not receiving every event ({reason})");
        }
    }
}

static TELEMETRY: OnceLock<Telemetry> = OnceLock::new();

pub fn init() {
    let _ = TELEMETRY.set(Telemetry::from_env());
}

pub fn init_with(telemetry: Telemetry) -> bool {
    TELEMETRY.set(telemetry).is_ok()
}

pub fn is_reporting() -> bool {
    TELEMETRY.get().is_some_and(|telemetry| telemetry.service.is_some())
}

pub fn record(operation: &str, outcome: &str, duration_ms: u64, work: impl IntoIterator<Item = (&'static str, u64)>) {
    if let Some(telemetry) = TELEMETRY.get() {
        telemetry.record(operation, outcome, duration_ms, work);
    }
}

pub fn record_failure(operation: &str, error_code: &'static str, duration_ms: u64, work: impl IntoIterator<Item = (&'static str, u64)>) {
    if let Some(telemetry) = TELEMETRY.get() {
        telemetry.record_failure(operation, error_code, duration_ms, work);
    }
}

/// Records an answered API request. A refused one carries the code of its error, never its message.
/// `bytes` are those of the request and of the response.
pub fn record_response(operation: &str, error_code: Option<&str>, duration_ms: u64, bytes: [u64; 2], trace: Option<Trace>) {
    if let Some(telemetry) = TELEMETRY.get() {
        telemetry.record_response(operation, error_code, duration_ms, bytes, trace);
    }
}

pub fn record_browser(report: BrowserReport) -> Result<bool, BrowserReportError> {
    TELEMETRY.get().map_or(Ok(false), |telemetry| telemetry.record_browser(report))
}

pub fn flush() {
    if let Some(telemetry) = TELEMETRY.get() {
        telemetry.flush();
    }
}

pub fn shutdown() {
    if let Some(telemetry) = TELEMETRY.get() {
        telemetry.shutdown();
    }
}

pub fn dropped() -> u64 {
    TELEMETRY.get().map_or(0, Telemetry::dropped)
}

pub fn last_error() -> Option<String> {
    TELEMETRY.get().and_then(Telemetry::last_error)
}

/// The server's own span in the trace that a `traceparent` header names.
pub fn trace_from(traceparent: &str) -> Option<Trace> {
    let mut parts = traceparent.split('-');
    let (version, trace_id, parent, flags) = (parts.next()?, parts.next()?, parts.next()?, parts.next()?);
    if version != "00" || parts.next().is_some() || !is_hex_id(trace_id, 32) || !is_hex_id(parent, 16) || !is_hex(flags, 2) {
        return None;
    }
    let mut span = [0_u8; 8];
    getrandom::fill(&mut span).ok()?;
    span[0] |= 1;
    Some(Trace { trace_id: trace_id.to_owned(), span_id: format!("{:016x}", u64::from_be_bytes(span)) })
}

fn event(operation: &str, outcome: &str, duration_ms: u64, work: impl IntoIterator<Item = (&'static str, u64)>) -> OperationEvent {
    let mut event = OperationEvent::new(operation, outcome, duration_ms);
    event.work.extend(work.into_iter().map(|(key, value)| (key.to_owned(), value)));
    event
}

fn loss_event(id: &str, count: u64, browser: BrowserKind) -> OperationEvent {
    let mut event = event("web.telemetry", "failed", 0, [("lost", count)]);
    event.event_id = Some(id.to_owned());
    event.error_code = Some("telemetry.lost".to_owned());
    event.host = Some(browser.label().to_owned());
    event
}

fn browser_event(reported: &BrowserEvent, browser: BrowserKind, now: u64) -> OperationEvent {
    let work = reported.work.iter().map(|(measure, value)| (measure.label(), (*value).min(MAX_WORK)));
    let mut event = event(
        reported.operation.label(),
        reported.outcome.label(),
        reported.duration_ms.min(MAX_DURATION_MS),
        work,
    );
    event.event_id = Some(reported.id.clone());
    event.at_ms = Some(now.saturating_sub(reported.age_ms));
    event.host = Some(browser.label().to_owned());
    event.error_code = reported.code.map(|code| code.label().to_owned());
    event.trace = reported.trace.as_ref().map(|trace| Trace {
        trace_id: trace.trace_id.clone(),
        span_id: trace.span_id.clone(),
    });
    event
}

fn validate(report: &BrowserReport) -> Result<(), &'static str> {
    if !is_hex(&report.release, 12) {
        return Err("a release is 12 lowercase hexadecimal digits");
    }
    if report.events.len() > MAX_REPORT_EVENTS {
        return Err("a report has at most 64 events");
    }
    if report.lost.as_ref().is_some_and(|loss| !is_hex(&loss.id, 32)) {
        return Err("a loss id is 32 lowercase hexadecimal digits");
    }
    for event in &report.events {
        if !is_hex(&event.id, 32) {
            return Err("an event id is 32 lowercase hexadecimal digits");
        }
        if event.code.is_some() != (event.outcome == BrowserOutcome::Failed) {
            return Err("exactly the failed events have a code");
        }
        if event.work.len() > 16 {
            return Err("an event has at most 16 measurements");
        }
        if event.trace.as_ref().is_some_and(|trace| !is_hex_id(&trace.trace_id, 32) || !is_hex_id(&trace.span_id, 16)) {
            return Err("a trace has a 32-digit and a 16-digit hexadecimal id");
        }
    }
    Ok(())
}

fn is_hex_id(value: &str, digits: usize) -> bool {
    is_hex(value, digits) && value.bytes().any(|byte| byte != b'0')
}

fn is_hex(value: &str, digits: usize) -> bool {
    value.len() == digits && value.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |elapsed| elapsed.as_millis() as u64)
}

fn config_from_env() -> Option<ProducerConfig> {
    let endpoint = env_value("TANSU_STATS_ENDPOINT")?;
    let token = env_value("TANSU_STATS_TOKEN")?;
    let service = env_value("TANSU_STATS_SERVICE").unwrap_or_else(|| "tansu".to_owned());
    let release = env_value("TANSU_STATS_RELEASE").or_else(|| env_value("TANSU_RELEASE"))?;
    let mut config = ProducerConfig::new(endpoint, service, token, release);
    config.instance = env_value("TANSU_STATS_INSTANCE").or_else(|| env_value("HOSTNAME"));
    config.host = env_value("TANSU_STATS_HOST");
    Some(config)
}

fn env_value(name: &str) -> Option<String> {
    std::env::var(name).ok().map(|value| value.trim().to_owned()).filter(|value| !value.is_empty())
}
