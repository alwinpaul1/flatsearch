use std::collections::HashMap;
use std::net::Ipv4Addr;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use fsb_common::{AgentState, Harvest, Site, AGENT_PORT, TOKEN_HEADER};
use rand::distributions::Alphanumeric;
use rand::Rng;
use serde::{Deserialize, Serialize};
use serde_json::json;
use tokio::sync::{mpsc, watch};
use tokio::time::{interval, sleep, Instant, MissedTickBehavior};

use crate::allow::Allowlist;
use crate::ctl::{CtlClient, Started};
use crate::worker::{Redeemed, WorkerClient};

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
const TITLE_STABLE_POLLS: u8 = 2;
const DEAD_BROWSER_POLLS: u8 = 3;
const START_WIDTH: u32 = 1280;
const START_HEIGHT: u32 = 800;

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
    Done,
    Cancel,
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
}

pub struct App {
    pub config: Config,
    pub sessions: Mutex<HashMap<String, Session>>,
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
        App { config, sessions: Mutex::new(HashMap::new()), ctl, worker, allow, agent, memory }
    }

    pub fn lock(&self) -> MutexGuard<'_, HashMap<String, Session>> {
        self.sessions.lock().unwrap_or_else(|poisoned| poisoned.into_inner())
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
            agent_token: random_text(32),
            vnc_password: random_text(8),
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

    fn reserve(&self, id: &str) -> bool {
        let mut sessions = self.lock();
        let busy = sessions.values().filter(|session| session.holds_slot()).count();
        let first = sessions.values().filter(|session| session.phase == Phase::Waiting).min_by_key(|session| session.created).map(|session| session.id.clone());
        let booting = sessions.values().any(|session| session.phase == Phase::Starting);
        if first.as_deref() != Some(id) || booting || busy >= self.config.max_slots || (self.memory)() < self.config.min_free_mb {
            return false;
        }
        if let Some(session) = sessions.get_mut(id) {
            session.phase = Phase::Starting;
        }
        true
    }

    pub async fn destroy(&self, id: &str, outcome: Outcome) {
        let held = {
            let mut sessions = self.lock();
            let Some(session) = sessions.get_mut(id) else { return };
            if matches!(session.phase, Phase::Ended(_)) {
                return;
            }
            let held = session.holds_slot();
            session.online.send_replace(false);
            session.phase = Phase::Ended(outcome);
            session.ended_at = Some(Instant::now());
            session.slot_ip = None;
            session.active = None;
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
        if held && !self.ctl.destroy(id).await {
            eprintln!("slot={} destroy not confirmed", &id[..8]);
        }
    }

    async fn agent<T: serde::de::DeserializeOwned>(&self, id: &str, path: &str, site: Option<Site>, limit: Duration) -> Option<T> {
        let (ip, token) = {
            let sessions = self.lock();
            let session = sessions.get(id)?;
            (session.slot_ip?, session.agent_token.clone())
        };
        let url = format!("http://{ip}:{AGENT_PORT}{path}");
        let request = match site {
            Some(site) => self.agent.post(url).json(&json!({ "site": site })),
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
        let opened: Option<serde_json::Value> = self.agent(id, "/select", Some(site), AGENT_CALL).await;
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
        let _: Option<serde_json::Value> = self.agent(id, "/close", Some(site), AGENT_CALL).await;
        self.edit(id, |session| {
            session.steps[at].state = StepState::Skipped;
            session.steps[at].message = None;
            if session.active == Some(at) {
                session.active = None;
            }
        });
        self.advance(id).await;
    }

    async fn harvest(&self, id: &str, at: usize) {
        let found = self.edit(id, |session| {
            let step = session.steps.get_mut(at).filter(|step| step.state == StepState::SigningIn)?;
            step.state = StepState::Saving;
            step.message = None;
            session.online.send_replace(false);
            Some((step.site, session.ticket.clone()))
        });
        let Some((site, ticket)) = found.flatten() else { return };
        #[derive(Deserialize)]
        struct Reply {
            harvest: Harvest,
        }
        let reply: Option<Reply> = self.agent(id, "/harvest", Some(site), HARVEST_CALL).await;
        let (state, message, again) = match reply {
            None => (StepState::Failed, Some("The browser session could not be read.".to_string()), false),
            Some(reply) => {
                let stored = self.worker.store(&ticket, site, &reply.harvest).await;
                drop(reply);
                if stored.ok {
                    (StepState::Connected, None, false)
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
                Some(Action::Select | Action::Signed | Action::Skip) => {}
            },
            () = sleep(pause) => {}
        }
        (Instant::now() >= deadline).then_some(Outcome::Expired)
    }

    async fn run(&self, id: &str, inbox: &mut mpsc::UnboundedReceiver<Command>) -> Outcome {
        let Some(deadline) = self.edit(id, |session| session.deadline) else { return Outcome::Failed };
        let Some((token, password)) = self.edit(id, |session| (session.agent_token.clone(), session.vnc_password.clone())) else { return Outcome::Failed };
        let ip = loop {
            while !self.reserve(id) {
                if let Some(outcome) = self.queued(inbox, deadline, Duration::from_secs(1)).await {
                    return outcome;
                }
            }
            match self.ctl.start(id, START_WIDTH, START_HEIGHT, &token, &password).await {
                Started::Ready(ip) => break ip,
                Started::Failed => return Outcome::Failed,
                Started::Busy => {
                    self.edit(id, |session| session.phase = Phase::Waiting);
                    if let Some(outcome) = self.queued(inbox, deadline, BUSY_RETRY).await {
                        return outcome;
                    }
                }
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
        let mut ticker = interval(Duration::from_secs(1));
        ticker.set_missed_tick_behavior(MissedTickBehavior::Delay);
        let (mut ticks, mut stable, mut dead) = (0u64, 0u8, 0u8);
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
                        (Action::Select, Some(at)) => self.select(id, at).await,
                        (Action::Signed, Some(at)) => self.harvest(id, at).await,
                        (Action::Skip, Some(at)) => self.skip(id, at).await,
                        (Action::Select | Action::Signed | Action::Skip, None) => {}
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
                        match (active, state) {
                            (Some((at, site)), Some(state)) => {
                                dead = if state.chrome { 0 } else { dead + 1 };
                                let signed = state.titles.get(site.key()).is_some_and(|title| site.signed_in_title(title));
                                stable = if signed { stable + 1 } else { 0 };
                                if stable >= TITLE_STABLE_POLLS {
                                    stable = 0;
                                    self.harvest(id, at).await;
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
            let owned = self.lock().get(&slot.id).is_some_and(Session::holds_slot);
            if everything || !owned || slot.age_seconds > REAP_AGE_SECONDS {
                self.destroy(&slot.id, Outcome::Expired).await;
                self.ctl.destroy(&slot.id).await;
                println!("slot={} reaped", &slot.id[..8.min(slot.id.len())]);
            }
        }
    }

    pub async fn shutdown(&self) {
        let ids: Vec<String> = self.lock().keys().cloned().collect();
        for id in ids {
            self.destroy(&id, Outcome::Stopped).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn app(max_slots: usize, memory: fn() -> u64) -> Arc<App> {
        Arc::new(App::new(
            Config { public_host: "login.example".into(), max_slots, min_free_mb: 500, log_refused_hosts: false },
            CtlClient::new("/nonexistent/ctl.sock".into()),
            WorkerClient::new("https://flatsearch.example".into(), "k".into(), "s".into()),
            Allowlist::parse("wg-gesucht.de"),
            memory,
        ))
    }

    fn redeemed(sites: Vec<Site>) -> Redeemed {
        Redeemed { sites, next: Some("https://flatsearch.example/authorize/finish/x".into()), expires_in_seconds: 1500 }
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
        assert!(!app.reserve(&second));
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
        assert!(app.reserve(&first));
        let (second, _) = app.open("b".repeat(43), redeemed(vec![Site::Wggesucht])).unwrap();
        assert!(!app.reserve(&second));
        app.edit(&first, |session| session.phase = Phase::Ready);
        assert!(app.reserve(&second));
        assert_eq!(phase(&app, &second), Some(Phase::Starting));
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
        let (id, _) = other.open("a".repeat(43), Redeemed { sites: vec![Site::Wggesucht], next: Some("https://evil.example/x".into()), expires_in_seconds: 1500 }).unwrap();
        assert!(other.lock().get(&id).unwrap().next.is_none());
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
