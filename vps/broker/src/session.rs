use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use fsb_common::{AgentState, AppCallback, AppIdp, AppPrompt, AppSignIn, Handoff, Harvest, Site, AGENT_PORT, TOKEN_HEADER, TOKEN_LENGTH, VNC_PASSWORD_LENGTH};
use rand::distributions::Alphanumeric;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{mpsc, watch};
use tokio::time::{interval, sleep, Instant, MissedTickBehavior};

use crate::allow::Allowlist;
use crate::ctl::{CtlClient, Started};
use crate::worker::{AppCode, Redeemed, WorkerClient};

pub const HARD_CAP: Duration = Duration::from_secs(20 * 60);
pub const IDLE_LIMIT: Duration = Duration::from_secs(180);
pub const ABANDON_LIMIT: Duration = Duration::from_secs(45);
pub const REAP_AGE_SECONDS: u64 = 22 * 60;
pub const MAX_SESSIONS: usize = 24;
const KEEP_ENDED: Duration = Duration::from_secs(120);
const BUSY_RETRY: Duration = Duration::from_secs(3);
const AGENT_BOOT: Duration = Duration::from_secs(25);
const AGENT_CALL: Duration = Duration::from_secs(45);
const HARVEST_CALL: Duration = Duration::from_secs(50);
const DEAD_BROWSER_POLLS: u8 = 3;
const START_WIDTH: u32 = 1280;
const START_HEIGHT: u32 = 800;
pub const SPARE_POLL_HOLD: Duration = Duration::from_secs(5);
pub const SPARE_AGE_DEFAULT: u64 = 6 * 60 * 60;
pub const SPARE_AGE_MIN: u64 = 60;
pub const SPARE_AGE_MAX: u64 = 24 * 60 * 60;
const SPARE_STALE: Duration = Duration::from_secs(12);
const SPARE_BOOT: Duration = Duration::from_secs(45);
const SPARE_TICK: Duration = Duration::from_secs(1);
const SPARE_AFTER_CLAIM: Duration = Duration::from_secs(3);
const SPARE_RETRY: Duration = Duration::from_secs(5);
const SPARE_RETRY_MAX: Duration = Duration::from_secs(300);
const CLAIM_CONFIRM: Duration = Duration::from_secs(3);
const CLAIM_POLL: Duration = Duration::from_millis(25);
const QUEUE_POLL: Duration = Duration::from_millis(250);
const APP_PROBE_LIMIT: Duration = Duration::from_secs(12);
const APP_SIGN_IN_WAIT: Duration = Duration::from_secs(90);
const MAX_NOTED_ADDRESSES: usize = 32;
const APP_PROBE_NOTE: &str = "Your inbox is connected. Checking whether ImmoScout24 also allows first messages.";
const APP_CHOOSE_NOTE: &str = "Your inbox is connected. To also send first messages, continue with the sign-in you use for ImmoScout24. Skip keeps inbox and replies only.";
const APP_GOOGLE_NOTE: &str = "Your inbox is connected. Confirm your Google account in this window to also send first messages. Skip keeps inbox and replies only.";
const APP_APPLE_NOTE: &str = "Your inbox is connected. Confirm your Apple account in this window to also send first messages. Skip keeps inbox and replies only.";
const APP_PAGE_NOTE: &str = "Your inbox is connected. Enter your ImmoScout24 email and password in this window, or continue with Google or Apple. Skip keeps inbox and replies only.";

fn app_note(prompt: AppPrompt) -> &'static str {
    match prompt {
        AppPrompt::Silent => APP_PROBE_NOTE,
        AppPrompt::Page => APP_PAGE_NOTE,
        AppPrompt::Provider(AppIdp::Google) => APP_GOOGLE_NOTE,
        AppPrompt::Provider(AppIdp::Apple) => APP_APPLE_NOTE,
    }
}

fn prompt_key(prompt: AppPrompt) -> &'static str {
    match prompt {
        AppPrompt::Silent => "silent",
        AppPrompt::Page => "password",
        AppPrompt::Provider(idp) => idp.key(),
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum AppStage {
    Idle,
    Probe(usize, Instant),
    Auto(usize, Instant),
    Choose(usize, Instant),
    SignIn(usize, Instant),
}

impl AppStage {
    fn step(self) -> Option<usize> {
        match self {
            AppStage::Idle => None,
            AppStage::Probe(at, _) | AppStage::Auto(at, _) | AppStage::Choose(at, _) | AppStage::SignIn(at, _) => Some(at),
        }
    }

    fn offers_choice(self) -> bool {
        match self {
            AppStage::Idle | AppStage::Probe(..) => false,
            AppStage::Auto(..) | AppStage::Choose(..) | AppStage::SignIn(..) => true,
        }
    }
}

#[derive(Debug, PartialEq)]
enum AppMove {
    Wait,
    Ask(&'static str),
    Save(Option<String>, String),
}

fn app_move(stage: AppStage, expected: &str, seen: Option<AppCallback>, now: Instant, last_input: Instant) -> AppMove {
    let seen = seen.filter(|callback| callback.state == expected);
    if let Some(AppCallback { code: Some(code), .. }) = seen {
        return if stage == AppStage::Idle { AppMove::Wait } else { AppMove::Save(Some(code), "code".to_string()) };
    }
    let waited = |since: Instant| now.duration_since(since.max(last_input)) > APP_SIGN_IN_WAIT;
    match (stage, seen) {
        (AppStage::Idle, _) => AppMove::Wait,
        (AppStage::Probe(..), Some(_)) => AppMove::Ask("sign_in_needed"),
        (AppStage::Probe(_, since), None) if now.duration_since(since) > APP_PROBE_LIMIT => AppMove::Ask("no_answer"),
        (AppStage::Auto(..), Some(_)) => AppMove::Ask("provider_refused"),
        (AppStage::SignIn(..), Some(callback)) => AppMove::Save(None, callback.error.unwrap_or_else(|| "refused".to_string())),
        (AppStage::Choose(_, since), _) if waited(since) => AppMove::Save(None, "no_choice".to_string()),
        (AppStage::Auto(_, since) | AppStage::SignIn(_, since), None) if waited(since) => AppMove::Save(None, "not_finished".to_string()),
        (AppStage::Probe(..) | AppStage::Auto(..) | AppStage::Choose(..) | AppStage::SignIn(..), _) => AppMove::Wait,
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum StepState {
    NotStarted,
    SigningIn,
    Saving,
    Connected,
    Skipped,
    Failed,
}

impl StepState {
    pub fn settled(self) -> bool {
        match self {
            StepState::Connected | StepState::Skipped | StepState::Failed => true,
            StepState::NotStarted | StepState::SigningIn | StepState::Saving => false,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
pub struct Step {
    pub site: Site,
    pub name: &'static str,
    pub state: StepState,
    pub message: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Outcome {
    Finished,
    Cancelled,
    Idle,
    Abandoned,
    Expired,
    Failed,
    Stopped,
}

impl Outcome {
    pub fn key(self) -> &'static str {
        match self {
            Outcome::Finished => "finished",
            Outcome::Cancelled => "cancelled",
            Outcome::Idle => "idle",
            Outcome::Abandoned => "abandoned",
            Outcome::Expired => "expired",
            Outcome::Failed => "failed",
            Outcome::Stopped => "stopped",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Phase {
    Waiting,
    Starting,
    Ready,
    Ended(Outcome),
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Action {
    Select,
    Signed,
    Skip,
    AppGoogle,
    AppApple,
    AppPassword,
    Done,
    Cancel,
}

impl Action {
    fn app_prompt(self) -> Option<AppPrompt> {
        match self {
            Action::AppGoogle => Some(AppPrompt::Provider(AppIdp::Google)),
            Action::AppApple => Some(AppPrompt::Provider(AppIdp::Apple)),
            Action::AppPassword => Some(AppPrompt::Page),
            Action::Select | Action::Signed | Action::Skip | Action::Done | Action::Cancel => None,
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub struct Command {
    pub action: Action,
    pub site: Option<Site>,
}

pub struct Session {
    pub id: String,
    pub secret: String,
    ticket: String,
    pub steps: Vec<Step>,
    pub active: Option<usize>,
    pub phase: Phase,
    pub slot_ip: Option<Ipv4Addr>,
    slot_id: Option<String>,
    handoff: bool,
    app: Option<AppSignIn>,
    app_stage: AppStage,
    app_hint: Option<AppIdp>,
    app_code: Option<AppCode>,
    agent_token: String,
    pub vnc_password: String,
    created: Instant,
    deadline: Instant,
    ready_at: Option<Instant>,
    pub last_input: Instant,
    pub viewers: u32,
    pub viewer_gone: Option<Instant>,
    pub next: Option<String>,
    ended_at: Option<Instant>,
    online: watch::Sender<bool>,
    commands: mpsc::UnboundedSender<Command>,
}

impl Session {
    pub fn view(&self) -> serde_json::Value {
        let (phase, outcome) = match self.phase {
            Phase::Waiting => ("waiting", None),
            Phase::Starting => ("starting", None),
            Phase::Ready => ("ready", None),
            Phase::Ended(outcome) => ("ended", Some(outcome)),
        };
        let ready = self.phase == Phase::Ready;
        let leave = matches!(self.phase, Phase::Ended(Outcome::Finished | Outcome::Cancelled));
        json!({
            "phase": phase,
            "outcome": outcome,
            "steps": self.steps,
            "active": self.active.map(|at| self.steps[at].site),
            "app_choice": ready && self.app_stage.offers_choice(),
            "password": ready.then_some(&self.vnc_password),
            "next": if leave { self.next.clone() } else { None },
            "seconds_left": self.deadline.saturating_duration_since(Instant::now()).as_secs(),
        })
    }

    fn holds_slot(&self) -> bool {
        matches!(self.phase, Phase::Starting | Phase::Ready)
    }
}

pub struct Config {
    pub public_host: String,
    pub max_slots: usize,
    pub min_free_mb: u64,
    pub log_refused_hosts: bool,
    pub warm_spares: usize,
    pub spare_max_age: Duration,
}

pub struct Spare {
    id: String,
    ip: Option<Ipv4Addr>,
    born: Instant,
    ready_at: Option<Instant>,
    last_seen: Instant,
    warm: bool,
}

impl Spare {
    fn claimable(&self, now: Instant, max_age: Duration) -> Option<Ipv4Addr> {
        let fresh = self.ready_at.is_some() && self.warm && now.duration_since(self.last_seen) <= SPARE_STALE && now.duration_since(self.born) < max_age;
        self.ip.filter(|_| fresh)
    }

    fn fault(&self, now: Instant, max_age: Duration) -> Option<(&'static str, bool)> {
        if self.ready_at.is_none() {
            return (now.duration_since(self.born) > SPARE_BOOT).then_some(("boot_timeout", true));
        }
        if now.duration_since(self.last_seen) > SPARE_STALE {
            return Some(("unresponsive", true));
        }
        if !self.warm {
            return Some(("browser_gone", true));
        }
        (now.duration_since(self.born) >= max_age).then_some(("aged", false))
    }
}

struct SpareGate {
    next_boot: Instant,
    failures: u32,
}

#[derive(Debug, PartialEq)]
enum Grant {
    Cold,
    Spare(String, Ipv4Addr),
}

#[derive(Debug, PartialEq)]
enum Chore {
    Nothing,
    Boot(String),
    Retire(String, &'static str, bool),
}

pub struct App {
    pub config: Config,
    pub sessions: Mutex<HashMap<String, Session>>,
    spare: Mutex<Option<Spare>>,
    spare_gate: Mutex<SpareGate>,
    claims: watch::Sender<u64>,
    stopping: AtomicBool,
    pub ctl: CtlClient,
    pub worker: WorkerClient,
    pub allow: Allowlist,
    agent: reqwest::Client,
    memory: fn() -> u64,
}

pub fn random_text(length: usize) -> String {
    rand::thread_rng().sample_iter(&Alphanumeric).take(length).map(char::from).collect()
}

pub fn random_hex(bytes: usize) -> String {
    let raw: Vec<u8> = (0..bytes).map(|_| rand::thread_rng().gen()).collect();
    hex::encode(raw)
}

pub fn available_mb() -> u64 {
    std::fs::read_to_string("/proc/meminfo")
        .ok()
        .and_then(|text| {
            text.lines()
                .find_map(|line| line.strip_prefix("MemAvailable:"))
                .and_then(|rest| rest.split_whitespace().next().and_then(|kb| kb.parse::<u64>().ok()))
        })
        .map_or(0, |kb| kb / 1024)
}

fn next_open(steps: &[Step]) -> Option<usize> {
    steps
        .iter()
        .position(|step| step.state == StepState::SigningIn)
        .or_else(|| steps.iter().position(|step| step.state == StepState::NotStarted))
}

impl App {
    pub fn new(config: Config, ctl: CtlClient, worker: WorkerClient, allow: Allowlist, memory: fn() -> u64) -> App {
        let agent = reqwest::Client::builder().no_proxy().build().expect("agent client");
        App {
            config,
            sessions: Mutex::new(HashMap::new()),
            spare: Mutex::new(None),
            spare_gate: Mutex::new(SpareGate { next_boot: Instant::now(), failures: 0 }),
            claims: watch::channel(0).0,
            stopping: AtomicBool::new(false),
            ctl,
            worker,
            allow,
            agent,
            memory,
        }
    }

    pub fn lock(&self) -> MutexGuard<'_, HashMap<String, Session>> {
        self.sessions.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn spare_lock(&self) -> MutexGuard<'_, Option<Spare>> {
        self.spare.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn gate_lock(&self) -> MutexGuard<'_, SpareGate> {
        self.spare_gate.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    pub fn claims(&self) -> watch::Receiver<u64> {
        self.claims.subscribe()
    }

    pub fn handoff(&self, peer: Ipv4Addr) -> Option<Handoff> {
        self.lock()
            .values()
            .find(|session| session.handoff && session.phase == Phase::Starting && session.slot_ip == Some(peer))
            .map(|session| Handoff { token: session.agent_token.clone(), vnc_password: session.vnc_password.clone() })
    }

    pub fn spare_peer(&self, peer: Ipv4Addr) -> bool {
        let unclaimed = self.spare_lock().as_ref().is_some_and(|held| held.ip == Some(peer));
        unclaimed || self.handoff(peer).is_some()
    }

    pub fn spare_seen(&self, peer: Ipv4Addr, warm: bool) -> bool {
        let mut spare = self.spare_lock();
        let Some(held) = spare.as_mut().filter(|held| held.ip == Some(peer)) else { return false };
        let now = Instant::now();
        held.last_seen = now;
        held.warm = warm;
        if warm && held.ready_at.is_none() {
            held.ready_at = Some(now);
            self.gate_lock().failures = 0;
            println!("spare={} ready after {:.1}s", &held.id[..8], now.duration_since(held.born).as_secs_f32());
        }
        true
    }

    fn spare_failed(&self) {
        let mut gate = self.gate_lock();
        gate.failures = gate.failures.saturating_add(1);
        let wait = SPARE_RETRY.saturating_mul(1u32 << (gate.failures - 1).min(8)).min(SPARE_RETRY_MAX);
        gate.next_boot = Instant::now() + wait;
    }

    fn spare_chore(&self) -> Chore {
        if self.config.warm_spares == 0 || self.stopping.load(Ordering::Relaxed) {
            return Chore::Nothing;
        }
        let sessions = self.lock();
        let mut spare = self.spare_lock();
        let now = Instant::now();
        if let Some(held) = spare.as_ref() {
            let short = held.ready_at.is_some() && (self.memory)() < self.config.min_free_mb / 2;
            let Some((reason, failure)) = held.fault(now, self.config.spare_max_age).or(short.then_some(("memory", false))) else { return Chore::Nothing };
            let id = spare.take().map(|held| held.id).unwrap_or_default();
            return Chore::Retire(id, reason, failure);
        }
        let queued = sessions.values().any(|session| matches!(session.phase, Phase::Waiting | Phase::Starting));
        let busy = sessions.values().filter(|session| session.holds_slot()).count();
        if queued || busy + 1 > self.config.max_slots || now < self.gate_lock().next_boot || (self.memory)() < self.config.min_free_mb {
            return Chore::Nothing;
        }
        let id = random_hex(8);
        *spare = Some(Spare { id: id.clone(), ip: None, born: now, ready_at: None, last_seen: now, warm: false });
        Chore::Boot(id)
    }

    fn forget_spare(&self, id: &str) -> bool {
        let mut spare = self.spare_lock();
        let held = spare.as_ref().is_some_and(|held| held.id == id);
        if held {
            *spare = None;
        }
        held
    }

    async fn boot_spare(&self, id: &str) {
        match self.ctl.spare(id, START_WIDTH, START_HEIGHT).await {
            Started::Ready(ip) => {
                let kept = self.spare_lock().as_mut().filter(|held| held.id == id).map(|held| held.ip = Some(ip)).is_some();
                if !kept {
                    self.ctl.destroy(id).await;
                }
            }
            Started::Busy => {
                self.forget_spare(id);
                self.gate_lock().next_boot = Instant::now() + SPARE_RETRY;
            }
            Started::Failed => {
                self.forget_spare(id);
                self.ctl.destroy(id).await;
                self.spare_failed();
                eprintln!("spare={} did not start", &id[..8]);
            }
        }
    }

    pub async fn tend_spare(&self) {
        loop {
            sleep(SPARE_TICK).await;
            match self.spare_chore() {
                Chore::Nothing => {}
                Chore::Boot(id) => self.boot_spare(&id).await,
                Chore::Retire(id, reason, failure) => {
                    self.ctl.destroy(&id).await;
                    if failure {
                        self.spare_failed();
                    }
                    println!("spare={} replaced reason={reason}", &id[..8.min(id.len())]);
                }
            }
        }
    }

    pub fn open(self: &Arc<Self>, ticket: String, redeemed: Redeemed) -> Option<(String, String)> {
        let id = random_hex(8);
        let secret = random_hex(32);
        let (commands, inbox) = mpsc::unbounded_channel();
        let (online, _) = watch::channel(false);
        let now = Instant::now();
        let life = HARD_CAP.min(Duration::from_secs(redeemed.expires_in_seconds.saturating_sub(30)));
        let mut seen = Vec::new();
        let steps: Vec<Step> = redeemed
            .sites
            .into_iter()
            .filter(|site| !seen.contains(site) && { seen.push(*site); true })
            .map(|site| Step { site, name: site.display(), state: StepState::NotStarted, message: None })
            .collect();
        let session = Session {
            id: id.clone(),
            secret: secret.clone(),
            ticket,
            steps,
            active: None,
            phase: Phase::Waiting,
            slot_ip: None,
            slot_id: None,
            handoff: false,
            app: redeemed.is24_app.filter(AppSignIn::valid),
            app_stage: AppStage::Idle,
            app_hint: None,
            app_code: None,
            agent_token: random_text(TOKEN_LENGTH),
            vnc_password: random_text(VNC_PASSWORD_LENGTH),
            created: now,
            deadline: now + life,
            ready_at: None,
            last_input: now,
            viewers: 0,
            viewer_gone: None,
            next: redeemed.next.filter(|url| self.worker.owns(url)),
            ended_at: None,
            online,
            commands,
        };
        {
            let mut sessions = self.lock();
            if sessions.len() >= MAX_SESSIONS {
                return None;
            }
            sessions.insert(id.clone(), session);
        }
        let app = Arc::clone(self);
        let driver = id.clone();
        tokio::spawn(async move { app.drive(driver, inbox).await });
        Some((id, secret))
    }

    pub fn command(&self, id: &str, command: Command) {
        if let Some(session) = self.lock().get(id) {
            let _ = session.commands.send(command);
        }
    }

    pub fn proxy_pass(&self, peer: Ipv4Addr) -> Option<watch::Receiver<bool>> {
        self.lock()
            .values()
            .find(|session| session.slot_ip == Some(peer) && session.holds_slot() && *session.online.borrow())
            .map(|session| session.online.subscribe())
    }

    fn reserve(&self, id: &str) -> Option<Grant> {
        let mut sessions = self.lock();
        let busy = sessions.values().filter(|session| session.holds_slot()).count();
        let first = sessions.values().filter(|session| session.phase == Phase::Waiting).min_by_key(|session| session.created).map(|session| session.id.clone());
        let booting = sessions.values().any(|session| session.phase == Phase::Starting);
        if first.as_deref() != Some(id) {
            return None;
        }
        let mut spare = self.spare_lock();
        if let Some(held) = spare.as_ref() {
            let now = Instant::now();
            let ip = held.claimable(now, self.config.spare_max_age)?;
            let taken = spare.take()?;
            let session = sessions.get_mut(id)?;
            session.phase = Phase::Starting;
            session.slot_id = Some(taken.id.clone());
            session.slot_ip = Some(ip);
            session.handoff = true;
            session.online.send_replace(true);
            self.gate_lock().next_boot = now + SPARE_AFTER_CLAIM;
            self.claims.send_modify(|count| *count += 1);
            return Some(Grant::Spare(taken.id, ip));
        }
        if booting || busy >= self.config.max_slots || (self.memory)() < self.config.min_free_mb {
            return None;
        }
        let session = sessions.get_mut(id)?;
        session.phase = Phase::Starting;
        session.slot_id = Some(id.to_string());
        Some(Grant::Cold)
    }

    fn release(&self, id: &str) {
        self.edit(id, |session| {
            if session.phase == Phase::Starting {
                session.phase = Phase::Waiting;
                session.online.send_replace(false);
            }
            session.slot_id = None;
            session.slot_ip = None;
            session.handoff = false;
        });
    }

    async fn confirm(&self, id: &str) -> bool {
        let until = Instant::now() + CLAIM_CONFIRM;
        loop {
            if self.agent::<AgentState>(id, "/state", None, Duration::from_millis(500)).await.is_some() {
                self.edit(id, |session| session.handoff = false);
                return true;
            }
            if Instant::now() >= until {
                return false;
            }
            sleep(CLAIM_POLL).await;
        }
    }

    pub async fn destroy(&self, id: &str, outcome: Outcome) {
        let held = {
            let mut sessions = self.lock();
            let Some(session) = sessions.get_mut(id) else { return };
            if matches!(session.phase, Phase::Ended(_)) {
                return;
            }
            let held = session.slot_id.take().filter(|_| session.holds_slot());
            session.handoff = false;
            session.online.send_replace(false);
            session.phase = Phase::Ended(outcome);
            session.ended_at = Some(Instant::now());
            session.slot_ip = None;
            session.active = None;
            session.app_stage = AppStage::Idle;
            session.app_hint = None;
            session.app_code = None;
            session.app = None;
            session.ticket.clear();
            let sites: Vec<&str> = session.steps.iter().filter(|step| step.state == StepState::Connected).map(|step| step.site.key()).collect();
            println!(
                "session={} sites={} outcome={} duration={}s",
                &session.id[..8],
                if sites.is_empty() { "none".to_string() } else { sites.join("+") },
                outcome.key(),
                session.created.elapsed().as_secs()
            );
            held
        };
        if let Some(slot) = held {
            if !self.ctl.destroy(&slot).await {
                eprintln!("slot={} destroy not confirmed", &slot[..8.min(slot.len())]);
            }
        }
    }

    async fn agent<T: serde::de::DeserializeOwned>(&self, id: &str, path: &str, body: Option<serde_json::Value>, limit: Duration) -> Option<T> {
        let (ip, token) = {
            let sessions = self.lock();
            let session = sessions.get(id)?;
            (session.slot_ip?, session.agent_token.clone())
        };
        let url = format!("http://{ip}:{AGENT_PORT}{path}");
        let request = match body {
            Some(body) => self.agent.post(url).json(&body),
            None => self.agent.get(url),
        };
        let response = request.header(TOKEN_HEADER, token).timeout(limit).send().await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        response.json().await.ok()
    }

    fn edit<T>(&self, id: &str, change: impl FnOnce(&mut Session) -> T) -> Option<T> {
        self.lock().get_mut(id).map(change)
    }

    async fn select(&self, id: &str, at: usize) {
        let Some(site) = self.edit(id, |session| session.steps.get(at).filter(|step| !step.state.settled()).map(|step| step.site)).flatten() else { return };
        let opened: Option<serde_json::Value> = self.agent(id, "/select", Some(json!({ "site": site })), AGENT_CALL).await;
        self.edit(id, |session| {
            let step = &mut session.steps[at];
            if opened.is_some() {
                step.state = StepState::SigningIn;
                session.active = Some(at);
            } else {
                step.state = StepState::Failed;
                step.message = Some("The sign-in page did not open.".to_string());
                session.active = None;
            }
            session.last_input = Instant::now();
        });
    }

    async fn advance(&self, id: &str) {
        if let Some(at) = self.edit(id, |session| next_open(&session.steps)).flatten() {
            self.select(id, at).await;
        }
    }

    async fn skip(&self, id: &str, at: usize) {
        let Some(site) = self.edit(id, |session| session.steps.get(at).filter(|step| !step.state.settled()).map(|step| step.site)).flatten() else { return };
        let _: Option<serde_json::Value> = self.agent(id, "/close", Some(json!({ "site": site })), AGENT_CALL).await;
        self.edit(id, |session| {
            session.steps[at].state = StepState::Skipped;
            session.steps[at].message = None;
            if session.app_stage.step() == Some(at) {
                session.app_stage = AppStage::Idle;
            }
            if session.active == Some(at) {
                session.active = None;
            }
        });
        self.advance(id).await;
    }

    async fn signed(&self, id: &str, at: usize) {
        let offer = self.edit(id, |session| {
            let open = session.steps.get(at).is_some_and(|step| step.site == Site::Immoscout && step.state == StepState::SigningIn);
            (open && session.app_stage == AppStage::Idle).then(|| session.app.clone()).flatten()
        });
        let opened = match offer.flatten() {
            Some(sign_in) => self.app_open(id, at, &sign_in, AppPrompt::Silent, false).await,
            None => false,
        };
        if !opened {
            self.harvest(id, at).await;
        }
    }

    async fn app_open(&self, id: &str, at: usize, sign_in: &AppSignIn, prompt: AppPrompt, auto: bool) -> bool {
        let idp = match prompt {
            AppPrompt::Provider(idp) => Some(idp),
            AppPrompt::Silent | AppPrompt::Page => None,
        };
        let body = json!({ "site": Site::Immoscout, "app": sign_in, "silent": prompt == AppPrompt::Silent, "idp": idp });
        let opened = self.agent::<serde_json::Value>(id, "/app", Some(body), AGENT_CALL).await.is_some();
        let now = Instant::now();
        self.edit(id, |session| {
            if opened && session.steps.get(at).is_some_and(|step| step.state == StepState::SigningIn) {
                session.app_stage = match prompt {
                    AppPrompt::Silent => AppStage::Probe(at, now),
                    AppPrompt::Provider(_) if auto => AppStage::Auto(at, now),
                    AppPrompt::Provider(_) | AppPrompt::Page => AppStage::SignIn(at, now),
                };
                session.steps[at].message = Some(app_note(prompt).to_string());
                session.last_input = now;
            }
        });
        opened
    }

    fn app_ask(&self, id: &str, at: usize) {
        let now = Instant::now();
        self.edit(id, |session| {
            if session.steps.get(at).is_some_and(|step| step.state == StepState::SigningIn) {
                session.app_stage = AppStage::Choose(at, now);
                session.steps[at].message = Some(APP_CHOOSE_NOTE.to_string());
                session.last_input = now;
            }
        });
    }

    async fn app_chosen(&self, id: &str, at: usize, prompt: AppPrompt) {
        let offer = self.edit(id, |session| (session.app_stage.step() == Some(at) && session.app_stage.offers_choice()).then(|| session.app.clone()).flatten());
        let Some(sign_in) = offer.flatten() else { return };
        println!("session={} immoscout app_provider={} auto=no", &id[..8.min(id.len())], prompt_key(prompt));
        if !self.app_open(id, at, &sign_in, prompt, false).await {
            self.harvest(id, at).await;
        }
    }

    async fn app_tick(&self, id: &str, stage: AppStage, seen: Option<AppCallback>) {
        let Some(at) = stage.step() else { return };
        let Some((sign_in, last_input, hint)) = self.edit(id, |session| session.app.clone().map(|sign_in| (sign_in, session.last_input, session.app_hint))).flatten() else { return };
        match app_move(stage, &sign_in.state, seen, Instant::now(), last_input) {
            AppMove::Wait => {}
            AppMove::Ask(reason) => {
                println!("session={} immoscout app_sign_in={reason}", &id[..8.min(id.len())]);
                match hint.filter(|_| matches!(stage, AppStage::Probe(..))) {
                    Some(idp) => {
                        println!("session={} immoscout app_provider={} auto=yes", &id[..8.min(id.len())], idp.key());
                        if !self.app_open(id, at, &sign_in, AppPrompt::Provider(idp), true).await {
                            self.app_ask(id, at);
                        }
                    }
                    None => self.app_ask(id, at),
                }
            }
            AppMove::Save(code, reason) => {
                println!("session={} immoscout app_sign_in={reason}", &id[..8.min(id.len())]);
                self.edit(id, |session| session.app_code = code.map(|code| AppCode { code, state: sign_in.state.clone() }));
                self.harvest(id, at).await;
            }
        }
    }

    async fn harvest(&self, id: &str, at: usize) {
        let found = self.edit(id, |session| {
            let step = session.steps.get_mut(at).filter(|step| step.state == StepState::SigningIn)?;
            step.state = StepState::Saving;
            step.message = None;
            let site = step.site;
            session.online.send_replace(false);
            session.app_stage = AppStage::Idle;
            Some((site, session.ticket.clone(), session.app_code.take()))
        });
        let Some((site, ticket, app)) = found.flatten() else { return };
        #[derive(Deserialize)]
        struct Reply {
            harvest: Harvest,
        }
        let reply: Option<Reply> = self.agent(id, "/harvest", Some(json!({ "site": site })), HARVEST_CALL).await;
        let (state, message, again) = match reply {
            None => (StepState::Failed, Some("The browser session could not be read.".to_string()), false),
            Some(reply) => {
                let stored = self.worker.store(&ticket, site, &reply.harvest, app.as_ref()).await;
                drop(reply);
                if stored.ok {
                    (StepState::Connected, stored.message, false)
                } else if stored.retry {
                    (StepState::SigningIn, stored.message, true)
                } else {
                    (StepState::Failed, stored.message, false)
                }
            }
        };
        self.edit(id, |session| {
            session.steps[at].state = state;
            session.steps[at].message = message;
            session.active = None;
            session.last_input = Instant::now();
            if session.holds_slot() {
                session.online.send_replace(true);
            }
        });
        if again {
            self.select(id, at).await;
        } else {
            self.advance(id).await;
        }
    }

    async fn drive(self: Arc<Self>, id: String, mut inbox: mpsc::UnboundedReceiver<Command>) {
        let outcome = self.run(&id, &mut inbox).await;
        self.destroy(&id, outcome).await;
        sleep(KEEP_ENDED).await;
        self.lock().remove(&id);
    }

    async fn queued(&self, inbox: &mut mpsc::UnboundedReceiver<Command>, deadline: Instant, pause: Duration) -> Option<Outcome> {
        tokio::select! {
            command = inbox.recv() => match command.map(|command| command.action) {
                Some(Action::Cancel | Action::Done) | None => return Some(Outcome::Cancelled),
                Some(Action::Select | Action::Signed | Action::Skip | Action::AppGoogle | Action::AppApple | Action::AppPassword) => {}
            },
            () = sleep(pause) => {}
        }
        (Instant::now() >= deadline).then_some(Outcome::Expired)
    }

    async fn run(&self, id: &str, inbox: &mut mpsc::UnboundedReceiver<Command>) -> Outcome {
        let Some(deadline) = self.edit(id, |session| session.deadline) else { return Outcome::Failed };
        let Some((token, password, opened)) = self.edit(id, |session| (session.agent_token.clone(), session.vnc_password.clone(), session.created)) else { return Outcome::Failed };
        let mut handed = None;
        let ip = loop {
            let grant = loop {
                match self.edit(id, |session| session.phase) {
                    Some(Phase::Ended(outcome)) => return outcome,
                    None => return Outcome::Failed,
                    Some(_) => {}
                }
                if let Some(grant) = self.reserve(id) {
                    break grant;
                }
                if let Some(outcome) = self.queued(inbox, deadline, QUEUE_POLL).await {
                    return outcome;
                }
            };
            match grant {
                Grant::Spare(spare, ip) => {
                    let (claimed, confirmed) = {
                        let record = self.ctl.claim(&spare);
                        let answer = self.confirm(id);
                        tokio::pin!(record, answer);
                        tokio::select! {
                            claimed = &mut record => (claimed, claimed && answer.await),
                            confirmed = &mut answer => (confirmed && record.await, confirmed),
                        }
                    };
                    if claimed && confirmed {
                        handed = Some(opened.elapsed());
                        break ip;
                    }
                    self.release(id);
                    self.ctl.destroy(&spare).await;
                    self.spare_failed();
                    eprintln!("spare={} claim failed recorded={claimed} answered={confirmed}", &spare[..8.min(spare.len())]);
                }
                Grant::Cold => match self.ctl.start(id, START_WIDTH, START_HEIGHT, &token, &password).await {
                    Started::Ready(ip) => break ip,
                    Started::Failed => return Outcome::Failed,
                    Started::Busy => {
                        self.release(id);
                        if let Some(outcome) = self.queued(inbox, deadline, BUSY_RETRY).await {
                            return outcome;
                        }
                    }
                },
            }
        };
        self.edit(id, |session| {
            session.slot_ip = Some(ip);
            session.online.send_replace(true);
        });
        let boot = Instant::now() + AGENT_BOOT;
        loop {
            if self.agent::<AgentState>(id, "/state", None, Duration::from_secs(2)).await.is_some() {
                break;
            }
            if Instant::now() >= boot {
                return Outcome::Failed;
            }
            if let Ok(command) = inbox.try_recv() {
                if matches!(command.action, Action::Cancel | Action::Done) {
                    return Outcome::Cancelled;
                }
            }
            sleep(Duration::from_millis(300)).await;
        }
        self.advance(id).await;
        self.edit(id, |session| {
            session.phase = Phase::Ready;
            session.ready_at = Some(Instant::now());
            session.last_input = Instant::now();
        });
        match handed {
            Some(handed) => println!("session={} start=spare handoff_ms={} ready_ms={}", &id[..8], handed.as_millis(), opened.elapsed().as_millis()),
            None => println!("session={} start=cold ready_ms={}", &id[..8], opened.elapsed().as_millis()),
        }
        let mut ticker = interval(Duration::from_secs(1));
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let (mut ticks, mut stable, mut dead) = (0u64, 0u8, 0u8);
        let mut noted: std::collections::BTreeSet<String> = std::collections::BTreeSet::new();
        loop {
            tokio::select! {
                command = inbox.recv() => {
                    let Some(command) = command else { return Outcome::Stopped };
                    let target = self.edit(id, |session| match command.site {
                        Some(site) => session.steps.iter().position(|step| step.site == site),
                        None => session.active,
                    }).flatten();
                    match (command.action, target) {
                        (Action::Cancel, _) => return Outcome::Cancelled,
                        (Action::Done, _) => return self.closing(id),
                        (Action::Select, Some(at)) => match self.edit(id, |session| session.app_stage.step()).flatten() {
                            Some(open) if open != at => self.harvest(id, open).await,
                            _ => self.select(id, at).await,
                        },
                        (Action::Signed, Some(at)) => self.signed(id, at).await,
                        (Action::Skip, Some(at)) => match self.edit(id, |session| session.app_stage.step()).flatten() {
                            Some(open) if open == at => self.harvest(id, at).await,
                            _ => self.skip(id, at).await,
                        },
                        (Action::AppGoogle | Action::AppApple | Action::AppPassword, Some(at)) => {
                            if let Some(prompt) = command.action.app_prompt() {
                                self.app_chosen(id, at, prompt).await;
                            }
                        }
                        (Action::Select | Action::Signed | Action::Skip | Action::AppGoogle | Action::AppApple | Action::AppPassword, None) => {}
                    }
                    stable = 0;
                }
                _ = ticker.tick() => {
                    ticks += 1;
                    let now = Instant::now();
                    let verdict = self.edit(id, |session| {
                        if let Phase::Ended(outcome) = session.phase {
                            return Some(outcome);
                        }
                        if now >= session.deadline {
                            return Some(Outcome::Expired);
                        }
                        let since = session.viewer_gone.or(session.ready_at).unwrap_or(now);
                        if session.viewers == 0 && now.duration_since(since) > ABANDON_LIMIT {
                            return Some(Outcome::Abandoned);
                        }
                        (now.duration_since(session.last_input) > IDLE_LIMIT).then_some(Outcome::Idle)
                    }).flatten();
                    if let Some(outcome) = verdict {
                        return outcome;
                    }
                    if ticks % 2 == 0 {
                        let active = self.edit(id, |session| session.active.map(|at| (at, session.steps[at].site))).flatten();
                        let state: Option<AgentState> = self.agent(id, "/state", None, Duration::from_secs(4)).await;
                        let stage = self.edit(id, |session| session.app_stage).unwrap_or(AppStage::Idle);
                        match (active, state) {
                            (Some((at, site)), Some(state)) => {
                                dead = if state.chrome { 0 } else { dead + 1 };
                                if self.config.log_refused_hosts {
                                    for host in &state.addresses {
                                        let Some(by) = crate::allow::blocked_by(&self.allow, host) else { continue };
                                        if noted.len() < MAX_NOTED_ADDRESSES && noted.insert(host.clone()) {
                                            println!("session={} site={} page_blocked host={host} by={by}", &id[..8.min(id.len())], site.key());
                                        }
                                    }
                                }
                                if stage == AppStage::Idle {
                                    if site == Site::Immoscout {
                                        if let Some(idp) = state.titles.get(site.key()).and_then(|title| AppIdp::in_title(title)) {
                                            self.edit(id, |session| session.app_hint = Some(idp));
                                        }
                                    }
                                    let signed = state.titles.get(site.key()).is_some_and(|title| site.signed_in_title(title));
                                    stable = if signed { stable + 1 } else { 0 };
                                    if stable >= site.title_stable_polls() {
                                        stable = 0;
                                        self.signed(id, at).await;
                                    }
                                } else {
                                    stable = 0;
                                    self.app_tick(id, stage, state.app).await;
                                }
                            }
                            (_, None) => dead += 1,
                            (None, Some(_)) => {}
                        }
                        if dead >= DEAD_BROWSER_POLLS {
                            return Outcome::Failed;
                        }
                    }
                }
            }
            let settled = self.edit(id, |session| session.steps.iter().all(|step| step.state.settled())).unwrap_or(true);
            if settled {
                return self.closing(id);
            }
        }
    }

    fn closing(&self, id: &str) -> Outcome {
        let stored = self.edit(id, |session| session.steps.iter().any(|step| step.state == StepState::Connected)).unwrap_or(false);
        if stored { Outcome::Finished } else { Outcome::Cancelled }
    }

    pub async fn reap(&self, everything: bool) {
        let Some(slots) = self.ctl.list().await else { return };
        for slot in slots {
            let (owner, spare) = {
                let sessions = self.lock();
                let owner = sessions.values().find(|session| session.holds_slot() && session.slot_id.as_deref() == Some(slot.id.as_str())).map(|session| session.id.clone());
                (owner, self.spare_lock().as_ref().is_some_and(|held| held.id == slot.id))
            };
            let aged = !slot.spare && !spare && slot.age_seconds > REAP_AGE_SECONDS;
            if everything || aged || (owner.is_none() && !spare) {
                if let Some(owner) = owner {
                    self.destroy(&owner, Outcome::Expired).await;
                }
                self.forget_spare(&slot.id);
                self.ctl.destroy(&slot.id).await;
                println!("slot={} reaped", &slot.id[..8.min(slot.id.len())]);
            }
        }
    }

    pub async fn shutdown(&self) {
        self.stopping.store(true, Ordering::Relaxed);
        let ids: Vec<String> = self.lock().keys().cloned().collect();
        for id in ids {
            self.destroy(&id, Outcome::Stopped).await;
        }
        let spare = self.spare_lock().take();
        if let Some(held) = spare {
            self.ctl.destroy(&held.id).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(max_slots: usize, memory: fn() -> u64) -> Arc<App> {
        with_spares(max_slots, memory, 0)
    }

    fn with_spares(max_slots: usize, memory: fn() -> u64, warm_spares: usize) -> Arc<App> {
        Arc::new(App::new(
            Config { public_host: "login.example".into(), max_slots, min_free_mb: 500, log_refused_hosts: false, warm_spares, spare_max_age: Duration::from_secs(600) },
            CtlClient::new("/nonexistent/ctl.sock".into()),
            WorkerClient::new("https://flatsearch.example".into(), "k".into(), "s".into()),
            Allowlist::parse("wg-gesucht.de"),
            memory,
        ))
    }

    fn redeemed(sites: Vec<Site>) -> Redeemed {
        Redeemed { sites, next: Some("https://flatsearch.example/authorize/finish/x".into()), expires_in_seconds: 1500, is24_app: None }
    }

    fn phase(app: &App, id: &str) -> Option<Phase> {
        app.lock().get(id).map(|session| session.phase)
    }

    async fn settle() {
        for _ in 0..20 {
            tokio::task::yield_now().await;
        }
        sleep(Duration::from_millis(50)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_whose_browser_cannot_start_ends_as_failed_and_is_forgotten() {
        let app = app(4, || 4000);
        let (id, secret) = app.open("t".repeat(43), redeemed(vec![Site::Wggesucht, Site::Wggesucht, Site::Immoscout])).unwrap();
        assert_eq!(secret.len(), 64);
        assert_eq!(app.lock().get(&id).unwrap().steps.len(), 2);
        settle().await;
        assert_eq!(phase(&app, &id), Some(Phase::Ended(Outcome::Failed)));
        assert_eq!(app.lock().get(&id).unwrap().view()["next"], serde_json::Value::Null);
        sleep(KEEP_ENDED + Duration::from_secs(1)).await;
        assert_eq!(phase(&app, &id), None);
    }

    #[tokio::test(start_paused = true)]
    async fn sessions_wait_in_order_when_memory_is_short_and_a_waiting_one_can_cancel_or_expire() {
        let app = app(4, || 100);
        let (first, _) = app.open("a".repeat(43), redeemed(vec![Site::Wggesucht])).unwrap();
        sleep(Duration::from_millis(10)).await;
        let (second, _) = app.open("b".repeat(43), redeemed(vec![Site::Kleinanzeigen])).unwrap();
        sleep(Duration::from_secs(5)).await;
        assert_eq!(phase(&app, &first), Some(Phase::Waiting));
        assert_eq!(phase(&app, &second), Some(Phase::Waiting));
        assert!(app.reserve(&second).is_none());
        app.command(&second, Command { action: Action::Cancel, site: None });
        settle().await;
        assert_eq!(phase(&app, &second), Some(Phase::Ended(Outcome::Cancelled)));
        sleep(HARD_CAP).await;
        assert_eq!(phase(&app, &first), Some(Phase::Ended(Outcome::Expired)));
    }

    #[tokio::test(start_paused = true)]
    async fn only_one_browser_boots_at_a_time() {
        let app = app(5, || 4000);
        let (first, _) = app.open("a".repeat(43), redeemed(vec![Site::Wggesucht])).unwrap();
        assert_eq!(app.reserve(&first), Some(Grant::Cold));
        let (second, _) = app.open("b".repeat(43), redeemed(vec![Site::Wggesucht])).unwrap();
        assert!(app.reserve(&second).is_none());
        app.edit(&first, |session| session.phase = Phase::Ready);
        assert_eq!(app.reserve(&second), Some(Grant::Cold));
        assert_eq!(phase(&app, &second), Some(Phase::Starting));
        assert_eq!(app.spare_chore(), Chore::Nothing);
    }

    const SPARE_IP: Ipv4Addr = Ipv4Addr::new(172, 31, 250, 100);

    fn booted(app: &App) -> String {
        let Chore::Boot(id) = app.spare_chore() else { panic!("no spare was booted") };
        assert_eq!(app.spare_chore(), Chore::Nothing);
        app.spare_lock().as_mut().unwrap().ip = Some(SPARE_IP);
        id
    }

    #[tokio::test(start_paused = true)]
    async fn a_spare_is_booted_only_when_nobody_waits_and_memory_and_slots_allow_it() {
        assert_eq!(app(5, || 4000).spare_chore(), Chore::Nothing);
        assert_eq!(with_spares(5, || 499, 1).spare_chore(), Chore::Nothing);
        assert_eq!(with_spares(0, || 4000, 1).spare_chore(), Chore::Nothing);
        let full = with_spares(1, || 4000, 1);
        let (busy, _) = full.open("a".repeat(43), redeemed(vec![Site::Wggesucht])).unwrap();
        assert_eq!(full.spare_chore(), Chore::Nothing);
        full.edit(&busy, |session| session.phase = Phase::Ready);
        assert_eq!(full.spare_chore(), Chore::Nothing);
        let queued = with_spares(5, || 100, 1);
        queued.open("a".repeat(43), redeemed(vec![Site::Wggesucht])).unwrap();
        assert_eq!(queued.spare_chore(), Chore::Nothing);
        let idle = with_spares(5, || 4000, 1);
        let id = booted(&idle);
        assert_eq!(id.len(), 16);
        assert!(idle.spare_lock().as_ref().unwrap().claimable(Instant::now(), Duration::from_secs(600)).is_none());
        idle.stopping.store(true, Ordering::Relaxed);
        idle.forget_spare(&id);
        assert_eq!(idle.spare_chore(), Chore::Nothing);
    }

    #[tokio::test(start_paused = true)]
    async fn the_first_session_takes_the_ready_spare_and_only_that_browser_gets_its_token() {
        let app = with_spares(5, || 4000, 1);
        let spare = booted(&app);
        assert!(app.spare_peer(SPARE_IP));
        assert!(app.handoff(SPARE_IP).is_none());
        assert!(app.proxy_pass(SPARE_IP).is_none());
        assert!(!app.spare_seen("172.31.250.101".parse().unwrap(), true));
        assert!(app.spare_seen(SPARE_IP, false));
        assert!(app.spare_lock().as_ref().unwrap().claimable(Instant::now(), Duration::from_secs(600)).is_none());
        assert!(app.spare_seen(SPARE_IP, true));
        let claims = app.claims();
        let id = {
            let (commands, _inbox) = mpsc::unbounded_channel();
            let now = Instant::now();
            let session = Session {
                id: "f".repeat(16), secret: "s".repeat(64), ticket: "t".repeat(43), steps: Vec::new(), active: None, phase: Phase::Waiting, slot_ip: None, slot_id: None,
                handoff: false, app: None, app_stage: AppStage::Idle, app_hint: None, app_code: None, agent_token: random_text(TOKEN_LENGTH), vnc_password: random_text(VNC_PASSWORD_LENGTH), created: now, deadline: now + HARD_CAP,
                ready_at: None, last_input: now, viewers: 0, viewer_gone: None, next: None, ended_at: None, online: watch::channel(false).0, commands,
            };
            app.lock().insert(session.id.clone(), session);
            "f".repeat(16)
        };
        assert_eq!(app.reserve(&id), Some(Grant::Spare(spare.clone(), SPARE_IP)));
        assert!(claims.has_changed().unwrap());
        assert!(app.spare_lock().is_none());
        assert!(!app.spare_seen(SPARE_IP, true));
        let handoff = app.handoff(SPARE_IP).unwrap();
        assert!(handoff.valid());
        assert_eq!(handoff.token, app.lock().get(&id).unwrap().agent_token);
        assert!(app.handoff("172.31.250.101".parse().unwrap()).is_none());
        assert!(app.proxy_pass(SPARE_IP).is_some());
        assert_eq!(app.spare_chore(), Chore::Nothing);
        app.edit(&id, |session| session.handoff = false);
        assert!(app.handoff(SPARE_IP).is_none());
        assert!(!app.spare_peer(SPARE_IP));
        app.release(&id);
        assert_eq!(phase(&app, &id), Some(Phase::Waiting));
        assert!(app.proxy_pass(SPARE_IP).is_none());
        app.destroy(&id, Outcome::Cancelled).await;
        app.release(&id);
        assert_eq!(phase(&app, &id), Some(Phase::Ended(Outcome::Cancelled)));
    }

    #[tokio::test(start_paused = true)]
    async fn a_spare_that_is_old_silent_or_without_a_browser_is_replaced_and_never_handed_out() {
        let app = with_spares(5, || 4000, 1);
        let slow = booted(&app);
        sleep(SPARE_BOOT + Duration::from_secs(1)).await;
        assert_eq!(app.spare_chore(), Chore::Retire(slow, "boot_timeout", true));
        let silent = booted(&app);
        assert!(app.spare_seen(SPARE_IP, true));
        sleep(SPARE_STALE + Duration::from_secs(1)).await;
        assert!(app.spare_lock().as_ref().unwrap().claimable(Instant::now(), Duration::from_secs(600)).is_none());
        assert_eq!(app.spare_chore(), Chore::Retire(silent, "unresponsive", true));
        let broken = booted(&app);
        assert!(app.spare_seen(SPARE_IP, true));
        assert!(app.spare_seen(SPARE_IP, false));
        assert_eq!(app.spare_chore(), Chore::Retire(broken, "browser_gone", true));
        let old = booted(&app);
        for _ in 0..60 {
            assert!(app.spare_seen(SPARE_IP, true));
            assert_eq!(app.spare_lock().as_ref().unwrap().claimable(Instant::now(), Duration::from_secs(600)), Some(SPARE_IP));
            assert_eq!(app.spare_chore(), Chore::Nothing);
            sleep(Duration::from_secs(9)).await;
        }
        sleep(Duration::from_secs(61)).await;
        assert!(app.spare_seen(SPARE_IP, true));
        assert!(app.spare_lock().as_ref().unwrap().claimable(Instant::now(), Duration::from_secs(600)).is_none());
        assert_eq!(app.spare_chore(), Chore::Retire(old, "aged", false));
        assert!(app.spare_lock().is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn failed_spares_back_off_and_low_memory_gives_the_spare_back() {
        static FREE: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(4000);
        let app = with_spares(5, || FREE.load(Ordering::Relaxed), 1);
        let first = booted(&app);
        app.forget_spare(&first);
        app.spare_failed();
        assert_eq!(app.spare_chore(), Chore::Nothing);
        sleep(SPARE_RETRY + Duration::from_secs(1)).await;
        let second = booted(&app);
        app.forget_spare(&second);
        app.spare_failed();
        sleep(SPARE_RETRY + Duration::from_secs(1)).await;
        assert_eq!(app.spare_chore(), Chore::Nothing);
        sleep(SPARE_RETRY).await;
        let third = booted(&app);
        assert!(app.spare_seen(SPARE_IP, true));
        assert_eq!(app.gate_lock().failures, 0);
        FREE.store(300, Ordering::Relaxed);
        assert_eq!(app.spare_chore(), Chore::Nothing);
        FREE.store(249, Ordering::Relaxed);
        assert_eq!(app.spare_chore(), Chore::Retire(third, "memory", false));
        assert_eq!(app.spare_chore(), Chore::Nothing);
        FREE.store(4000, Ordering::Relaxed);
        assert!(matches!(app.spare_chore(), Chore::Boot(_)));
    }

    #[tokio::test(start_paused = true)]
    async fn the_slot_cap_holds_back_only_the_sessions_beyond_it() {
        let app = app(0, || 4000);
        let (id, _) = app.open("a".repeat(43), redeemed(vec![Site::Wggesucht])).unwrap();
        sleep(Duration::from_secs(3)).await;
        assert_eq!(phase(&app, &id), Some(Phase::Waiting));
        assert_eq!(app.lock().get(&id).unwrap().view()["phase"], "waiting");
    }

    #[tokio::test(start_paused = true)]
    async fn the_proxy_serves_only_the_address_of_a_live_online_slot() {
        let app = app(0, || 4000);
        let (id, _) = app.open("a".repeat(43), redeemed(vec![Site::Wggesucht])).unwrap();
        let ip: Ipv4Addr = "172.31.250.9".parse().unwrap();
        assert!(app.proxy_pass(ip).is_none());
        app.edit(&id, |session| {
            session.phase = Phase::Ready;
            session.slot_ip = Some(ip);
            session.online.send_replace(true);
        });
        assert!(app.proxy_pass(ip).is_some());
        assert!(app.proxy_pass("172.31.250.10".parse().unwrap()).is_none());
        app.edit(&id, |session| session.online.send_replace(false));
        assert!(app.proxy_pass(ip).is_none());
        app.edit(&id, |session| session.online.send_replace(true));
        let mut pass = app.proxy_pass(ip).unwrap();
        app.destroy(&id, Outcome::Cancelled).await;
        assert!(pass.changed().await.is_ok());
        assert!(!*pass.borrow());
        assert!(app.proxy_pass(ip).is_none());
        assert_eq!(app.lock().get(&id).unwrap().view()["password"], serde_json::Value::Null);
    }

    #[tokio::test(start_paused = true)]
    async fn the_session_table_is_bounded_and_a_foreign_next_url_is_dropped() {
        let app = app(0, || 4000);
        for at in 0..MAX_SESSIONS {
            assert!(app.open(format!("{at:043}"), redeemed(vec![Site::Wggesucht])).is_some());
        }
        assert!(app.open("z".repeat(43), redeemed(vec![Site::Wggesucht])).is_none());
        let other = self::app(0, || 4000);
        let (id, _) = other.open("a".repeat(43), Redeemed { sites: vec![Site::Wggesucht], next: Some("https://evil.example/x".into()), expires_in_seconds: 1500, is24_app: None }).unwrap();
        assert!(other.lock().get(&id).unwrap().next.is_none());
    }

    #[tokio::test(start_paused = true)]
    async fn the_app_sign_in_asks_silently_first_then_shows_the_page_and_never_holds_the_cookies_back_for_long() {
        let expected = "s".repeat(24);
        let code = || Some(AppCallback { state: "s".repeat(24), code: Some("c".repeat(43)), error: None });
        let refused = |error: &str| Some(AppCallback { state: "s".repeat(24), code: None, error: Some(error.into()) });
        let start = Instant::now();
        assert_eq!(app_move(AppStage::Idle, &expected, code(), start, start), AppMove::Wait);
        let probe = AppStage::Probe(2, start);
        assert_eq!(app_move(probe, &expected, None, start, start), AppMove::Wait);
        assert_eq!(app_move(probe, &expected, code(), start, start), AppMove::Save(Some("c".repeat(43)), "code".into()));
        assert_eq!(app_move(probe, &expected, refused("login_required"), start, start), AppMove::Ask("sign_in_needed"));
        let foreign = Some(AppCallback { state: "x".repeat(24), code: Some("c".repeat(43)), error: None });
        assert_eq!(app_move(probe, &expected, foreign, start, start), AppMove::Wait);
        sleep(APP_PROBE_LIMIT + Duration::from_secs(1)).await;
        assert_eq!(app_move(probe, &expected, None, Instant::now(), start), AppMove::Ask("no_answer"));
        let shown = AppStage::SignIn(2, Instant::now());
        assert_eq!(shown.step(), Some(2));
        assert_eq!(app_move(shown, &expected, code(), Instant::now(), start), AppMove::Save(Some("c".repeat(43)), "code".into()));
        assert_eq!(app_move(shown, &expected, refused("access_denied"), Instant::now(), start), AppMove::Save(None, "access_denied".into()));
        sleep(APP_SIGN_IN_WAIT - Duration::from_secs(1)).await;
        assert_eq!(app_move(shown, &expected, None, Instant::now(), start), AppMove::Wait);
        let typed = Instant::now();
        sleep(Duration::from_secs(5)).await;
        assert_eq!(app_move(shown, &expected, None, Instant::now(), typed), AppMove::Wait);
        assert_eq!(app_move(shown, &expected, None, Instant::now(), start), AppMove::Save(None, "not_finished".into()));
        assert!(APP_SIGN_IN_WAIT < IDLE_LIMIT);
    }

    #[tokio::test(start_paused = true)]
    async fn after_a_refused_silent_request_the_user_picks_google_apple_or_a_password_and_a_refused_provider_asks_again() {
        let expected = "s".repeat(24);
        let code = || Some(AppCallback { state: "s".repeat(24), code: Some("c".repeat(43)), error: None });
        let refused = |error: &str| Some(AppCallback { state: "s".repeat(24), code: None, error: Some(error.into()) });
        let start = Instant::now();
        let auto = AppStage::Auto(2, start);
        assert_eq!(app_move(auto, &expected, None, start, start), AppMove::Wait);
        assert_eq!(app_move(auto, &expected, code(), start, start), AppMove::Save(Some("c".repeat(43)), "code".into()));
        assert_eq!(app_move(auto, &expected, refused("access_denied"), start, start), AppMove::Ask("provider_refused"));
        let choose = AppStage::Choose(2, start);
        assert_eq!(app_move(choose, &expected, refused("login_required"), start, start), AppMove::Wait);
        assert_eq!(app_move(choose, &expected, None, start, start), AppMove::Wait);
        sleep(APP_SIGN_IN_WAIT + Duration::from_secs(1)).await;
        assert_eq!(app_move(choose, &expected, refused("login_required"), Instant::now(), start), AppMove::Save(None, "no_choice".into()));
        assert_eq!(app_move(choose, &expected, None, Instant::now(), Instant::now()), AppMove::Wait);
        assert_eq!(app_move(auto, &expected, None, Instant::now(), start), AppMove::Save(None, "not_finished".into()));
        for (stage, offers) in [(AppStage::Idle, false), (AppStage::Probe(2, start), false), (auto, true), (choose, true), (AppStage::SignIn(2, start), true)] {
            assert_eq!(stage.offers_choice(), offers);
        }
        assert_eq!(Action::AppGoogle.app_prompt(), Some(AppPrompt::Provider(AppIdp::Google)));
        assert_eq!(Action::AppApple.app_prompt(), Some(AppPrompt::Provider(AppIdp::Apple)));
        assert_eq!(Action::AppPassword.app_prompt(), Some(AppPrompt::Page));
        assert_eq!(Action::Skip.app_prompt(), None);
        assert_eq!(serde_json::from_str::<Action>("\"app_google\"").unwrap(), Action::AppGoogle);
        for prompt in [AppPrompt::Silent, AppPrompt::Page, AppPrompt::Provider(AppIdp::Google), AppPrompt::Provider(AppIdp::Apple)] {
            let note = app_note(prompt).to_lowercase();
            assert!(!note.contains("vergessen") && !note.contains("reset") && !note.contains("once more"), "{note}");
        }
        assert!(!APP_CHOOSE_NOTE.to_lowercase().contains("password"));
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_offers_the_app_sign_in_only_with_a_well_formed_challenge_and_drops_it_when_it_ends() {
        let app = app(0, || 4000);
        let good = AppSignIn { challenge: "c".repeat(43), state: "s".repeat(24) };
        let offered = Redeemed { sites: vec![Site::Immoscout], next: None, expires_in_seconds: 1500, is24_app: Some(good.clone()) };
        let (id, _) = app.open("a".repeat(43), offered).unwrap();
        assert_eq!(app.lock().get(&id).unwrap().app, Some(good));
        app.edit(&id, |session| session.app_code = Some(AppCode { code: "c".repeat(43), state: "s".repeat(24) }));
        app.destroy(&id, Outcome::Cancelled).await;
        assert!(app.lock().get(&id).is_some_and(|session| session.app.is_none() && session.app_code.is_none() && session.app_stage == AppStage::Idle));
        let bad = Redeemed { sites: vec![Site::Immoscout], next: None, expires_in_seconds: 1500, is24_app: Some(AppSignIn { challenge: "short".into(), state: "s".repeat(24) }) };
        let (other, _) = app.open("b".repeat(43), bad).unwrap();
        assert!(app.lock().get(&other).unwrap().app.is_none());
    }

    #[test]
    fn the_next_tab_prefers_one_already_signing_in() {
        let step = |site, state| Step { site, name: "x", state, message: None };
        let steps = vec![step(Site::Kleinanzeigen, StepState::Connected), step(Site::Wggesucht, StepState::NotStarted), step(Site::Immoscout, StepState::SigningIn)];
        assert_eq!(next_open(&steps), Some(2));
        assert_eq!(next_open(&steps[..2]), Some(1));
        assert_eq!(next_open(&steps[..1]), None);
    }
}
