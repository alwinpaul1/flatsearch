use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::os::fd::OwnedFd;
use std::os::unix::fs::OpenOptionsExt;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc, OnceLock};
use std::thread;
use std::time::{Duration, Instant};

use command_fds::{CommandFdExt, FdMapping};
use fsb_common::{address_host, valid_secret, valid_size, AgentState, AppCallback, AppIdp, AppPrompt, AppSignIn, ExportCookie, Handoff, Harvest, Site, AGENT_PORT, SPARE_POLL_PATH, TOKEN_HEADER, TOKEN_LENGTH};
use nix::sys::signal::{kill, killpg, Signal};
use nix::unistd::Pid;
use serde::Deserialize;
use serde_json::{json, Value};
use subtle::ConstantTimeEq;
use tiny_http::{Header, Method, Request, Response, Server};

const CHROME: &str = "google-chrome-stable";
const PROFILE: &str = "/profile";
const STOP_GRACE: Duration = Duration::from_secs(10);
const DRAIN_GRACE: Duration = Duration::from_secs(3);
const CDP_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_BODY: u64 = 1024;
const MAX_COOKIES: usize = 400;
const DEAD_PROXY: &str = "http://127.0.0.1:9";

const WINDOW_WAIT: Duration = Duration::from_secs(35);
const LAUNCHER_WAIT: Duration = Duration::from_secs(5);
const WINDOW_POLL: Duration = Duration::from_millis(50);
const BLANK_PAGE: &str = "about:blank";
const VNC_PASSWORD_FILE: &str = "/tmp/vncpw";
const SERVE_TICK: Duration = Duration::from_millis(500);
const POLL_DIAL: Duration = Duration::from_secs(3);
const POLL_READ: Duration = Duration::from_secs(20);
const POLL_RETRY: Duration = Duration::from_secs(1);
const MAX_POLL_REPLY: u64 = 2048;
const MAX_TITLE: usize = 1024;
const MAX_SHOWN_TITLE: usize = 200;

#[derive(Deserialize)]
struct Target {
    site: Site,
    #[serde(default)]
    app: Option<AppSignIn>,
    #[serde(default)]
    silent: bool,
    #[serde(default)]
    idp: Option<AppIdp>,
}

fn app_prompt(silent: bool, idp: Option<AppIdp>) -> AppPrompt {
    match (idp, silent) {
        (Some(idp), _) => AppPrompt::Provider(idp),
        (None, true) => AppPrompt::Silent,
        (None, false) => AppPrompt::Page,
    }
}

#[derive(Clone, Debug, PartialEq)]
struct Listed {
    id: String,
    title: String,
}

struct Owned {
    id: String,
    site: Site,
    main: bool,
    app: bool,
}

fn parse_windows(text: &str) -> Vec<Listed> {
    text.lines()
        .filter_map(|line| {
            let mut rest = line.trim_start();
            let mut fields = Vec::new();
            for _ in 0..3 {
                let end = rest.find(char::is_whitespace)?;
                fields.push(&rest[..end]);
                rest = rest[end..].trim_start();
            }
            let id = fields[0];
            let hex = id.strip_prefix("0x")?;
            if hex.is_empty() || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                return None;
            }
            Some(Listed { id: id.to_string(), title: rest.trim().chars().take(MAX_TITLE).collect() })
        })
        .collect()
}

fn list_windows() -> Vec<Listed> {
    match Command::new("wmctrl").arg("-l").stderr(Stdio::null()).output() {
        Ok(found) if found.status.success() => parse_windows(&String::from_utf8_lossy(&found.stdout)),
        _ => Vec::new(),
    }
}

fn window_command(flag: &str, id: &str) {
    let _ = Command::new("wmctrl").args(["-i", flag, id]).stdout(Stdio::null()).stderr(Stdio::null()).status();
}

struct Config {
    proxy: String,
    width: u32,
    height: u32,
}

fn common_args() -> Vec<String> {
    [
        "--no-first-run", "--no-default-browser-check", "--password-store=basic", "--lang=de-DE", "--window-position=0,0",
        "--renderer-process-limit=1", "--disable-background-networking", "--disable-component-update", "--disable-sync",
        "--disable-extensions", "--disable-default-apps", "--disable-breakpad", "--no-pings",
        "--disable-features=Translate,MediaRouter,OptimizationHints,InterestFeedContentSuggestions,AutofillServerCommunication",
        "--disk-cache-size=16777216", "--media-cache-size=1048576",
    ]
    .iter()
    .map(|flag| flag.to_string())
    .chain([format!("--user-data-dir={PROFILE}")])
    .collect()
}

fn window_args(page: String, config: &Config) -> Vec<String> {
    let mut args = common_args();
    args.push(format!("--proxy-server=http://{}", config.proxy));
    args.push(format!("--window-size={},{}", config.width, config.height));
    args.push(page);
    args
}

fn login_args(site: Site, config: &Config) -> Vec<String> {
    window_args(format!("--app={}", site.login_url()), config)
}

fn app_args(sign_in: &AppSignIn, prompt: AppPrompt, config: &Config) -> Vec<String> {
    window_args(format!("--app={}", sign_in.authorize_url(prompt)), config)
}

fn warm_args(config: &Config) -> Vec<String> {
    window_args(BLANK_PAGE.to_string(), config)
}

fn harvest_args() -> Vec<String> {
    let mut args = common_args();
    args.push(format!("--proxy-server={DEAD_PROXY}"));
    args.push("--remote-debugging-pipe".to_string());
    args.push("--window-size=320,320".to_string());
    args.push("about:blank".to_string());
    args
}

fn export_cookies(site: Site, raw: &Value) -> Vec<ExportCookie> {
    let Some(items) = raw.as_array() else { return Vec::new() };
    items
        .iter()
        .filter_map(|item| {
            let domain = item.get("domain")?.as_str()?;
            if !site.owns_cookie_domain(domain) {
                return None;
            }
            let expires = item.get("expires").and_then(Value::as_f64).filter(|at| *at > 0.0);
            Some(ExportCookie {
                domain: domain.to_string(),
                name: item.get("name")?.as_str()?.to_string(),
                value: item.get("value")?.as_str()?.to_string(),
                path: item.get("path").and_then(Value::as_str).unwrap_or("/").to_string(),
                expiration_date: expires,
                host_only: !domain.starts_with('.'),
                http_only: item.get("httpOnly").and_then(Value::as_bool).unwrap_or(false),
                secure: item.get("secure").and_then(Value::as_bool).unwrap_or(false),
                session: expires.is_none(),
            })
        })
        .take(MAX_COOKIES)
        .collect()
}

struct Browser {
    child: Option<Child>,
    windows: Vec<Owned>,
    warm: Vec<String>,
    selected: Option<Site>,
    expected: Option<String>,
    callback: Option<AppCallback>,
}

impl Browser {
    fn alive(&mut self) -> bool {
        match self.child.as_mut() {
            Some(child) => matches!(child.try_wait(), Ok(None)),
            None => false,
        }
    }

    fn refresh(&mut self) -> Vec<Listed> {
        let listed = list_windows();
        self.windows.retain(|window| listed.iter().any(|found| found.id == window.id));
        if let Some(site) = self.selected {
            for found in &listed {
                if !self.windows.iter().any(|window| window.id == found.id) && !self.warm.contains(&found.id) {
                    self.windows.push(Owned { id: found.id.clone(), site, main: false, app: false });
                }
            }
        }
        listed
    }

    fn titles(&mut self) -> BTreeMap<String, String> {
        let listed = self.refresh();
        self.windows
            .iter()
            .filter(|window| window.main)
            .filter_map(|window| listed.iter().find(|found| found.id == window.id).map(|found| (window.site.key().to_string(), found.title.chars().take(MAX_SHOWN_TITLE).collect())))
            .collect()
    }

    fn addresses(&mut self) -> Vec<String> {
        let listed = self.refresh();
        let mut hosts: Vec<String> = self
            .windows
            .iter()
            .filter_map(|window| listed.iter().find(|found| found.id == window.id))
            .filter_map(|found| address_host(&found.title))
            .collect();
        hosts.sort();
        hosts.dedup();
        hosts
    }

    fn app_callback(&mut self) -> Option<AppCallback> {
        let listed = self.refresh();
        let expected = self.expected.clone()?;
        let seen = self.windows.iter().filter(|window| window.app).find_map(|window| {
            let title = &listed.iter().find(|found| found.id == window.id)?.title;
            AppCallback::parse(title).filter(|callback| callback.state == expected).map(|callback| (window.id.clone(), callback))
        });
        if let Some((id, callback)) = seen {
            window_command("-c", &id);
            self.windows.retain(|window| window.id != id);
            self.callback = Some(callback);
        }
        self.callback.clone()
    }

    fn raise(&self, site: Site) {
        for main in [true, false] {
            for window in self.windows.iter().filter(|window| window.site == site && window.main == main) {
                window_command("-a", &window.id);
            }
        }
    }

    fn warm_up(&mut self, config: &Config) -> bool {
        let before: Vec<String> = list_windows().into_iter().map(|found| found.id).collect();
        let mut command = Command::new(CHROME);
        command.args(warm_args(config)).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
        let Ok(spawned) = command.spawn() else { return false };
        self.child = Some(spawned);
        let deadline = Instant::now() + WINDOW_WAIT;
        while Instant::now() < deadline && self.alive() {
            self.warm = list_windows().into_iter().map(|found| found.id).filter(|id| !before.contains(id)).collect();
            if !self.warm.is_empty() {
                return true;
            }
            thread::sleep(WINDOW_POLL);
        }
        self.stop();
        false
    }

    fn drop_warm(&mut self) {
        for id in std::mem::take(&mut self.warm) {
            window_command("-c", &id);
        }
    }

    fn launch(&mut self, args: Vec<String>) -> Result<String, String> {
        let running = self.alive();
        if !running {
            self.stop();
        }
        let before: Vec<String> = list_windows().into_iter().map(|found| found.id).collect();
        let mut command = Command::new(CHROME);
        command.args(args).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
        let mut spawned = command.spawn().map_err(|_| "browser did not start".to_string())?;
        if running {
            let deadline = Instant::now() + LAUNCHER_WAIT;
            while matches!(spawned.try_wait(), Ok(None)) && Instant::now() < deadline {
                thread::sleep(Duration::from_millis(50));
            }
            if matches!(spawned.try_wait(), Ok(None)) {
                end(&mut spawned);
            }
        } else {
            self.child = Some(spawned);
        }
        let deadline = Instant::now() + WINDOW_WAIT;
        while Instant::now() < deadline {
            if let Some(found) = list_windows().into_iter().find(|found| !before.contains(&found.id)) {
                return Ok(found.id);
            }
            thread::sleep(WINDOW_POLL);
        }
        Err("the browser window did not open".to_string())
    }

    fn select(&mut self, site: Site, config: &Config) -> Result<(), String> {
        self.refresh();
        if self.alive() && self.windows.iter().any(|window| window.site == site && window.main) {
            self.selected = Some(site);
            self.raise(site);
            return Ok(());
        }
        let opened = self.launch(login_args(site, config));
        self.drop_warm();
        self.windows.push(Owned { id: opened?, site, main: true, app: false });
        self.selected = Some(site);
        self.raise(site);
        Ok(())
    }

    fn app(&mut self, site: Site, sign_in: &AppSignIn, prompt: AppPrompt, config: &Config) -> Result<(), String> {
        self.refresh();
        if !self.alive() || !self.windows.iter().any(|window| window.site == site && window.main) {
            return Err("the site window is not open".to_string());
        }
        for window in self.windows.iter().filter(|window| window.app) {
            window_command("-c", &window.id);
        }
        self.windows.retain(|window| !window.app);
        self.callback = None;
        self.expected = Some(sign_in.state.clone());
        let id = self.launch(app_args(sign_in, prompt, config))?;
        window_command("-a", &id);
        self.windows.push(Owned { id, site, main: false, app: true });
        Ok(())
    }

    fn close(&mut self, site: Site) {
        self.refresh();
        for window in self.windows.iter().filter(|window| window.site == site) {
            window_command("-c", &window.id);
        }
        self.windows.retain(|window| window.site != site);
        if self.selected == Some(site) {
            self.selected = None;
        }
    }

    fn stop(&mut self) {
        if let Some(mut child) = self.child.take() {
            end(&mut child);
        }
        self.windows.clear();
        self.warm.clear();
        self.selected = None;
        self.expected = None;
        self.callback = None;
        for name in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
            let _ = fs::remove_file(format!("{PROFILE}/{name}"));
        }
    }

    fn harvest(&mut self, site: Site) -> Result<Harvest, String> {
        self.stop();
        let (to_chrome_read, to_chrome_write) = pipe()?;
        let (from_chrome_read, from_chrome_write) = pipe()?;
        let mut to_chrome_write = fs::File::from(to_chrome_write);
        let from_chrome_read = fs::File::from(from_chrome_read);
        let mut command = Command::new(CHROME);
        command.args(harvest_args()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0);
        command
            .fd_mappings(vec![
                FdMapping { parent_fd: to_chrome_read, child_fd: 3 },
                FdMapping { parent_fd: from_chrome_write, child_fd: 4 },
            ])
            .map_err(|_| "fd mapping failed".to_string())?;
        let mut child = command.spawn().map_err(|_| "browser did not start".to_string())?;
        drop(command);
        let (sender, receiver) = mpsc::channel::<Value>();
        thread::spawn(move || {
            let mut reader = BufReader::new(from_chrome_read);
            loop {
                let mut frame = Vec::new();
                match reader.read_until(0, &mut frame) {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        frame.pop();
                        if let Ok(value) = serde_json::from_slice::<Value>(&frame) {
                            if sender.send(value).is_err() {
                                break;
                            }
                        }
                    }
                }
            }
        });
        let mut call = |id: u64, method: &str| -> Result<Value, String> {
            let mut frame = serde_json::to_vec(&json!({ "id": id, "method": method })).map_err(|_| "encode failed".to_string())?;
            frame.push(0);
            to_chrome_write.write_all(&frame).map_err(|_| "browser pipe closed".to_string())?;
            let deadline = Instant::now() + CDP_TIMEOUT;
            loop {
                let left = deadline.saturating_duration_since(Instant::now());
                let message = receiver.recv_timeout(left).map_err(|_| format!("{method} timed out"))?;
                if message.get("id").and_then(Value::as_u64) == Some(id) {
                    return message.get("result").cloned().ok_or_else(|| format!("{method} failed"));
                }
            }
        };
        let outcome = (|| {
            let version = call(1, "Browser.getVersion")?;
            let user_agent = version.get("userAgent").and_then(Value::as_str).ok_or("no user agent")?.to_string();
            let cookies = call(2, "Storage.getCookies")?;
            let _ = call(3, "Browser.close");
            Ok(Harvest { user_agent, cookies: export_cookies(site, cookies.get("cookies").unwrap_or(&Value::Null)) })
        })();
        end(&mut child);
        for name in ["SingletonLock", "SingletonSocket", "SingletonCookie"] {
            let _ = fs::remove_file(format!("{PROFILE}/{name}"));
        }
        outcome
    }
}

fn pipe() -> Result<(OwnedFd, OwnedFd), String> {
    nix::unistd::pipe().map_err(|_| "pipe failed".to_string())
}

fn end(child: &mut Child) {
    let group = Pid::from_raw(child.id() as i32);
    let _ = kill(group, Signal::SIGTERM);
    let deadline = Instant::now() + STOP_GRACE;
    while Instant::now() < deadline && matches!(child.try_wait(), Ok(None)) {
        thread::sleep(Duration::from_millis(100));
    }
    let drained = Instant::now() + DRAIN_GRACE;
    while Instant::now() < drained && killpg(group, None).is_ok() {
        thread::sleep(Duration::from_millis(50));
    }
    let _ = killpg(group, Signal::SIGKILL);
    let _ = child.wait();
}
fn authorized(request: &Request, token: Option<&String>) -> bool {
    let Some(token) = token else { return false };
    request
        .headers()
        .iter()
        .find(|header| header.field.as_str().as_str().eq_ignore_ascii_case(TOKEN_HEADER))
        .map(|header| bool::from(header.value.as_str().as_bytes().ct_eq(token.as_bytes())))
        .unwrap_or(false)
}

fn poll_request(warm: bool) -> String {
    format!("GET {SPARE_POLL_PATH}?warm={} HTTP/1.1\r\nHost: broker\r\nConnection: close\r\n\r\n", u8::from(warm))
}

fn poll_reply(text: &str) -> Result<Option<Handoff>, ()> {
    let (head, body) = text.split_once("\r\n\r\n").ok_or(())?;
    match head.split(' ').nth(1) {
        Some("204") => Ok(None),
        Some("200") => serde_json::from_str::<Handoff>(body).ok().filter(Handoff::valid).map(Some).ok_or(()),
        _ => Err(()),
    }
}

fn ask_broker(proxy: &str, warm: bool) -> Result<Option<Handoff>, ()> {
    let address: SocketAddr = proxy.parse().map_err(|_| ())?;
    let mut stream = TcpStream::connect_timeout(&address, POLL_DIAL).map_err(|_| ())?;
    stream.set_read_timeout(Some(POLL_READ)).map_err(|_| ())?;
    stream.set_write_timeout(Some(POLL_DIAL)).map_err(|_| ())?;
    stream.write_all(poll_request(warm).as_bytes()).map_err(|_| ())?;
    let mut text = String::new();
    stream.take(MAX_POLL_REPLY).read_to_string(&mut text).map_err(|_| ())?;
    poll_reply(&text)
}

fn set_vnc_password(password: &str) -> bool {
    let Ok(mut child) = Command::new("vncpasswd").arg("-f").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::null()).spawn() else { return false };
    let fed = child.stdin.take().is_some_and(|mut input| input.write_all(format!("{password}\n").as_bytes()).is_ok());
    let Ok(output) = child.wait_with_output() else { return false };
    if !fed || !output.status.success() || output.stdout.len() < 8 {
        return false;
    }
    let fresh = format!("{VNC_PASSWORD_FILE}.new");
    let _ = fs::remove_file(&fresh);
    let written = fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&fresh).and_then(|mut file| file.write_all(&output.stdout));
    written.is_ok() && fs::rename(&fresh, VNC_PASSWORD_FILE).is_ok()
}

fn await_claim(proxy: String, warm: Arc<AtomicBool>, token: Arc<OnceLock<String>>) {
    loop {
        match ask_broker(&proxy, warm.load(Ordering::Relaxed)) {
            Ok(Some(handoff)) => {
                if set_vnc_password(&handoff.vnc_password) {
                    let _ = token.set(handoff.token);
                    return;
                }
                thread::sleep(POLL_RETRY);
            }
            Ok(None) => {}
            Err(()) => thread::sleep(POLL_RETRY),
        }
    }
}

fn answer(request: Request, status: u16, body: &Value) {
    let header = Header::from_bytes("Content-Type", "application/json").expect("static header");
    let _ = request.respond(Response::from_string(body.to_string()).with_status_code(status).with_header(header));
}

fn target(request: &mut Request) -> Option<Target> {
    let mut text = String::new();
    request.as_reader().take(MAX_BODY).read_to_string(&mut text).ok()?;
    serde_json::from_str::<Target>(&text).ok()
}

fn main() {
    let read = |name: &str| std::env::var(name).unwrap_or_default();
    let config = Config {
        proxy: read("FSB_PROXY"),
        width: read("FSB_WIDTH").parse().unwrap_or(1280),
        height: read("FSB_HEIGHT").parse().unwrap_or(800),
    };
    let given = read("FSB_TOKEN");
    let spare = given.is_empty() && matches!(read("FSB_MODE").as_str(), "spare" | "verifyspare");
    if !(spare || valid_secret(&given, TOKEN_LENGTH)) || !valid_size(config.width, config.height) || config.proxy.is_empty() {
        eprintln!("fsb-agent: invalid configuration");
        std::process::exit(2);
    }
    let token: Arc<OnceLock<String>> = Arc::new(OnceLock::new());
    let warm = Arc::new(AtomicBool::new(false));
    let server = Server::http(("0.0.0.0", AGENT_PORT)).expect("bind agent port");
    let mut browser = Browser { child: None, windows: Vec::new(), warm: Vec::new(), selected: None, expected: None, callback: None };
    if spare {
        warm.store(browser.warm_up(&config), Ordering::Relaxed);
        let (proxy, flag, slot) = (config.proxy.clone(), Arc::clone(&warm), Arc::clone(&token));
        thread::spawn(move || await_claim(proxy, flag, slot));
    } else {
        let _ = token.set(given);
    }
    loop {
        let mut request = match server.recv_timeout(SERVE_TICK) {
            Ok(Some(request)) => request,
            Ok(None) => {
                if token.get().is_none() {
                    warm.store(browser.alive(), Ordering::Relaxed);
                }
                continue;
            }
            Err(_) => break,
        };
        if !authorized(&request, token.get()) {
            answer(request, 401, &json!({ "error": "unauthorized" }));
            continue;
        }
        let path = request.url().to_string();
        let method = request.method().clone();
        if method == Method::Get && path == "/state" {
            let state = AgentState { chrome: browser.alive(), titles: browser.titles(), app: browser.app_callback(), addresses: browser.addresses() };
            answer(request, 200, &serde_json::to_value(state).expect("state"));
            continue;
        }
        if method != Method::Post || !["/select", "/close", "/harvest", "/app"].contains(&path.as_str()) {
            answer(request, 404, &json!({ "error": "not found" }));
            continue;
        }
        let Some(Target { site, app, silent, idp }) = target(&mut request) else {
            answer(request, 400, &json!({ "error": "bad request" }));
            continue;
        };
        let outcome = match path.as_str() {
            "/select" => browser.select(site, &config).map(|()| json!({ "ok": true })),
            "/app" => match app.filter(AppSignIn::valid) {
                Some(sign_in) => browser.app(site, &sign_in, app_prompt(silent, idp), &config).map(|()| json!({ "ok": true })),
                None => Err("bad request".to_string()),
            },
            "/close" => {
                browser.close(site);
                Ok(json!({ "ok": true }))
            }
            _ => browser.harvest(site).map(|found| json!({ "harvest": found })),
        };
        match outcome {
            Ok(body) => answer(request, 200, &body),
            Err(reason) => answer(request, 500, &json!({ "error": reason })),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn config() -> Config {
        Config { proxy: "172.31.250.2:3128".into(), width: 1280, height: 800 }
    }

    #[test]
    fn the_login_browser_keeps_its_sandbox_and_runs_without_remote_control() {
        for site in Site::ALL {
            let args = login_args(site, &config());
            assert!(args.contains(&format!("--app={}", site.login_url())));
            assert!(args.contains(&"--proxy-server=http://172.31.250.2:3128".to_string()));
            for banned in ["--no-sandbox", "--disable-setuid-sandbox", "--remote-debugging", "--enable-automation", "AutomationControlled", "--disable-web-security", "--user-agent"] {
                assert!(!args.iter().any(|arg| arg.contains(banned)), "{banned}");
            }
        }
    }

    #[test]
    fn the_app_sign_in_window_opens_only_the_fixed_okta_page_with_the_same_flags_as_a_login_window() {
        let sign_in = AppSignIn { challenge: "c".repeat(43), state: "s".repeat(24) };
        let login = login_args(Site::Immoscout, &config());
        assert_eq!(app_prompt(true, None), AppPrompt::Silent);
        assert_eq!(app_prompt(false, None), AppPrompt::Page);
        assert_eq!(app_prompt(true, Some(AppIdp::Apple)), AppPrompt::Provider(AppIdp::Apple));
        let asked: Target = serde_json::from_str("{\"site\":\"immoscout\",\"idp\":\"google\"}").unwrap();
        assert_eq!(asked.idp, Some(AppIdp::Google));
        assert!(serde_json::from_str::<Target>("{\"site\":\"immoscout\",\"idp\":\"https://evil.example\"}").is_err());
        for prompt in [AppPrompt::Page, AppPrompt::Silent, AppPrompt::Provider(AppIdp::Google), AppPrompt::Provider(AppIdp::Apple)] {
            let args = app_args(&sign_in, prompt, &config());
            assert_eq!(args[..args.len() - 1], login[..login.len() - 1]);
            let page = args.last().unwrap();
            assert!(page.starts_with("--app=https://login.immobilienscout24.de/oauth2/aus1227au6oBg6hGH417/v1/authorize?client_id=is24-android-de&"));
            assert_eq!(page.ends_with("&prompt=none"), prompt == AppPrompt::Silent);
            assert_eq!(page.contains("&idp=0oa2rh"), matches!(prompt, AppPrompt::Provider(_)));
            for banned in ["--no-sandbox", "--disable-setuid-sandbox", "--remote-debugging", "--enable-automation", "AutomationControlled", "--disable-web-security", "--user-agent"] {
                assert!(!args.iter().any(|arg| arg.contains(banned)), "{banned}");
            }
        }
    }

    #[test]
    fn chrome_stops_at_the_app_callback_because_the_policy_blocks_every_address_that_is_not_listed() {
        let policy: Value = serde_json::from_str(include_str!("../../docker/browser/policy.json")).unwrap();
        assert_eq!(policy["URLBlocklist"][0], json!("*"));
        assert!(policy["URLBlocklist"].as_array().unwrap().iter().all(|entry| entry == "*" || entry.as_str().unwrap().starts_with("www.google.com/")));
        let allowed: Vec<&str> = policy["URLAllowlist"].as_array().unwrap().iter().filter_map(Value::as_str).collect();
        assert!(allowed.contains(&"immobilienscout24.de"));
        assert!(!allowed.iter().any(|entry| entry.contains("loginCallback") || entry.starts_with("immobilienscout24.de:")));
        assert!(policy.get("AutoLaunchProtocolsFromOrigins").is_none());
    }

    #[test]
    fn the_warm_browser_opens_only_a_blank_page_with_the_same_flags_as_a_login_window() {
        let warm = warm_args(&config());
        let login = login_args(Site::Wggesucht, &config());
        assert_eq!(warm.last().unwrap(), "about:blank");
        assert!(!warm.iter().any(|arg| arg.starts_with("--app=")));
        assert_eq!(warm[..warm.len() - 1], login[..login.len() - 1]);
        assert!(!warm.iter().any(|arg| arg.contains("http") && !arg.starts_with("--proxy-server=")));
        for banned in ["--no-sandbox", "--disable-setuid-sandbox", "--remote-debugging", "--enable-automation", "AutomationControlled", "--disable-web-security", "--user-agent"] {
            assert!(!warm.iter().any(|arg| arg.contains(banned)), "{banned}");
        }
    }

    #[test]
    fn a_claim_reply_is_accepted_only_with_a_well_formed_token_and_password() {
        assert_eq!(poll_request(true), "GET /spare?warm=1 HTTP/1.1\r\nHost: broker\r\nConnection: close\r\n\r\n");
        assert!(poll_request(false).starts_with("GET /spare?warm=0 "));
        assert_eq!(poll_reply("HTTP/1.1 204 No Content\r\nContent-Length: 0\r\n\r\n"), Ok(None));
        let body = format!("{{\"token\":\"{}\",\"vnc_password\":\"Ab3dEf9h\"}}", "t".repeat(32));
        let handoff = poll_reply(&format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{body}")).unwrap().unwrap();
        assert_eq!((handoff.token.len(), handoff.vnc_password.as_str()), (32, "Ab3dEf9h"));
        assert_eq!(poll_reply("HTTP/1.1 200 OK\r\n\r\n{\"token\":\"short\",\"vnc_password\":\"Ab3dEf9h\"}"), Err(()));
        assert_eq!(poll_reply("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n"), Err(()));
        assert_eq!(poll_reply("HTTP/1.1 200 OK"), Err(()));
        assert_eq!(poll_reply(""), Err(()));
    }

    #[test]
    fn nothing_is_authorized_before_a_token_exists() {
        let token: OnceLock<String> = OnceLock::new();
        assert!(token.get().is_none());
        let request: Request = tiny_http::TestRequest::new().with_header(Header::from_bytes(TOKEN_HEADER, "t".repeat(32)).unwrap()).into();
        assert!(!authorized(&request, token.get()));
        let _ = token.set("t".repeat(32));
        assert!(authorized(&request, token.get()));
        let other = "u".repeat(32);
        assert!(!authorized(&request, Some(&other)));
    }

    #[test]
    fn the_window_list_is_parsed_with_titles_that_contain_spaces() {
        let long = format!("0x5 0 h immobilienscout24.de:/loginCallback?code={}&state={}\n", "c".repeat(300), "s".repeat(24));
        assert_eq!(parse_windows(&long)[0].title.len(), 372);
        let text = "0x00a00003  0 N/A Nachrichten | kleinanzeigen.de\n0x00a00010 -1 slot   \nbroken line\n0xzz 0 h t\n";
        assert_eq!(parse_windows(text), vec![
            Listed { id: "0x00a00003".into(), title: "Nachrichten | kleinanzeigen.de".into() },
            Listed { id: "0x00a00010".into(), title: String::new() },
        ]);
        let two = "0x1 0 h A\n0x2 0 h B C\n";
        assert_eq!(parse_windows(two).iter().map(|w| w.title.as_str()).collect::<Vec<_>>(), ["A", "B C"]);
    }

    #[test]
    fn the_harvest_browser_is_offline_and_also_sandboxed() {
        let args = harvest_args();
        assert!(args.contains(&"--remote-debugging-pipe".to_string()));
        assert!(args.contains(&format!("--proxy-server={DEAD_PROXY}")));
        assert!(!args.iter().any(|arg| arg.contains("--no-sandbox") || arg.contains("--remote-debugging-port") || arg.starts_with("--app=")));
    }

    #[test]
    fn only_the_sites_own_cookies_leave_the_browser() {
        let raw = json!([
            { "name": "login_token", "value": "1-abc", "domain": ".wg-gesucht.de", "path": "/", "expires": 1900000000.5, "httpOnly": true, "secure": true },
            { "name": "PHPSESSID", "value": "s", "domain": "www.wg-gesucht.de", "path": "/", "expires": -1, "httpOnly": false, "secure": true },
            { "name": "SID", "value": "google", "domain": ".google.com", "path": "/", "expires": 1900000000 },
            { "name": "__Secure-1PSID", "value": "google", "domain": "accounts.google.com", "path": "/", "expires": 1900000000 },
            { "name": "access_token", "value": "ka", "domain": ".kleinanzeigen.de", "path": "/", "expires": 1900000000 },
            { "name": "broken", "domain": ".wg-gesucht.de" }
        ]);
        let cookies = export_cookies(Site::Wggesucht, &raw);
        assert_eq!(cookies.iter().map(|c| c.name.as_str()).collect::<Vec<_>>(), ["login_token", "PHPSESSID"]);
        assert_eq!(cookies[0].expiration_date, Some(1900000000.5));
        assert!(!cookies[0].host_only && !cookies[0].session && cookies[0].http_only);
        assert!(cookies[1].host_only && cookies[1].session && cookies[1].expiration_date.is_none());
        assert!(export_cookies(Site::Kleinanzeigen, &raw).iter().all(|c| c.value == "ka"));
        assert!(export_cookies(Site::Immoscout, &raw).is_empty());
        assert!(export_cookies(Site::Wggesucht, &json!({})).is_empty());
    }
}
