mod allow;
mod ctl;
mod proxy;
mod session;
mod worker;

use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Request, State};
use axum::http::header::{CACHE_CONTROL, CONTENT_TYPE, COOKIE, HOST, LOCATION, ORIGIN, SET_COOKIE};
use axum::http::{HeaderMap, HeaderValue, StatusCode};
use axum::middleware::{self, Next};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Json, Router};
use fsb_common::{Site, VNC_PORT};
use include_dir::{include_dir, Dir};
use serde::Deserialize;
use subtle::ConstantTimeEq;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::signal::unix::{signal, SignalKind};
use tokio::time::Instant;

use crate::allow::Allowlist;
use crate::ctl::CtlClient;
use crate::session::{available_mb, Action, App, Command, Config, Phase, HARD_CAP, SPARE_AGE_DEFAULT, SPARE_AGE_MAX, SPARE_AGE_MIN};
use crate::worker::WorkerClient;

static ASSETS: Dir<'_> = include_dir!("$CARGO_MANIFEST_DIR/assets");
const COOKIE_NAME: &str = "__Host-fsb";
const CSP: &str = "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const REAP_EVERY: Duration = Duration::from_secs(60);
const VNC_DIAL: Duration = Duration::from_secs(5);
const VNC_KEEPALIVE: Duration = Duration::from_secs(20);
const RFB_POINTER: u8 = 5;
const RFB_KEY: u8 = 4;

type Shared = Arc<App>;

fn secure(mut response: Response) -> Response {
    let headers = response.headers_mut();
    for (name, value) in [
        ("content-security-policy", CSP),
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "DENY"),
        ("referrer-policy", "no-referrer"),
        ("cross-origin-resource-policy", "same-origin"),
        ("cross-origin-opener-policy", "same-origin"),
        ("strict-transport-security", "max-age=31536000"),
        ("permissions-policy", "camera=(), microphone=(), geolocation=()"),
    ] {
        headers.insert(name, HeaderValue::from_static(value));
    }
    if !headers.contains_key(CACHE_CONTROL) {
        headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    response
}

async fn guard(State(app): State<Shared>, request: Request, next: Next) -> Response {
    let host = request.headers().get(HOST).and_then(|value| value.to_str().ok()).unwrap_or("");
    if request.uri().path() != "/healthz" && !host.eq_ignore_ascii_case(&app.config.public_host) {
        return secure((StatusCode::MISDIRECTED_REQUEST, "invalid host").into_response());
    }
    secure(next.run(request).await)
}

fn asset(path: &str) -> Option<&'static [u8]> {
    ASSETS.get_file(path).map(|file| file.contents())
}

fn html(status: StatusCode, name: &str) -> Response {
    let body = asset(name).unwrap_or(b"");
    (status, [(CONTENT_TYPE, "text/html; charset=utf-8")], body).into_response()
}

fn content_type(path: &str) -> &'static str {
    match path.rsplit('.').next() {
        Some("js") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("woff2") => "font/woff2",
        Some("txt") => "text/plain; charset=utf-8",
        _ => "application/octet-stream",
    }
}

fn cookie_pair(headers: &HeaderMap) -> Option<(String, String)> {
    let raw = headers.get(COOKIE)?.to_str().ok()?;
    let value = raw.split(';').map(str::trim).find_map(|pair| pair.strip_prefix(COOKIE_NAME).and_then(|rest| rest.strip_prefix('=')))?;
    let (id, secret) = value.split_once('.')?;
    (fsb_common::valid_slot_id(id) && secret.len() == 64).then(|| (id.to_string(), secret.to_string()))
}

fn session_id(app: &App, headers: &HeaderMap) -> Option<String> {
    let (id, secret) = cookie_pair(headers)?;
    let sessions = app.lock();
    let session = sessions.get(&id)?;
    bool::from(session.secret.as_bytes().ct_eq(secret.as_bytes())).then_some(id)
}

fn same_origin(app: &App, headers: &HeaderMap) -> bool {
    headers.get(ORIGIN).and_then(|value| value.to_str().ok()) == Some(&format!("https://{}", app.config.public_host))
}

fn valid_ticket(text: &str) -> bool {
    text.len() == 43 && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

async fn redeem(State(app): State<Shared>, Path(ticket): Path<String>, headers: HeaderMap) -> Response {
    if !valid_ticket(&ticket) {
        return html(StatusCode::NOT_FOUND, "invalid.html");
    }
    let Some(redeemed) = app.worker.redeem(&ticket).await else { return html(StatusCode::NOT_FOUND, "invalid.html") };
    if let Some(earlier) = session_id(&app, &headers) {
        app.command(&earlier, Command { action: Action::Cancel, site: None });
    }
    let Some((id, secret)) = app.open(ticket, redeemed) else { return html(StatusCode::SERVICE_UNAVAILABLE, "busy.html") };
    let cookie = format!("{COOKIE_NAME}={id}.{secret}; Path=/; Max-Age={}; Secure; HttpOnly; SameSite=Lax", HARD_CAP.as_secs() + 300);
    (StatusCode::SEE_OTHER, [(LOCATION, "/".to_string()), (SET_COOKIE, cookie)]).into_response()
}

async fn viewer(State(app): State<Shared>, headers: HeaderMap) -> Response {
    match session_id(&app, &headers) {
        Some(_) => html(StatusCode::OK, "viewer.html"),
        None => html(StatusCode::NOT_FOUND, "invalid.html"),
    }
}

async fn assets(Path(path): Path<String>) -> Response {
    match asset(&path) {
        Some(body) if !path.ends_with(".html") => (
            [(CONTENT_TYPE, content_type(&path)), (CACHE_CONTROL, "public, max-age=3600")],
            body,
        )
            .into_response(),
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn state(State(app): State<Shared>, headers: HeaderMap) -> Response {
    let Some(id) = session_id(&app, &headers) else { return StatusCode::NOT_FOUND.into_response() };
    let view = app.lock().get(&id).map(|session| session.view());
    match view {
        Some(view) => Json(view).into_response(),
        None => StatusCode::NOT_FOUND.into_response(),
    }
}

#[derive(Deserialize)]
struct Order {
    action: Action,
    site: Option<Site>,
}

async fn command(State(app): State<Shared>, headers: HeaderMap, Json(order): Json<Order>) -> Response {
    if !same_origin(&app, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(id) = session_id(&app, &headers) else { return StatusCode::NOT_FOUND.into_response() };
    app.command(&id, Command { action: order.action, site: order.site });
    StatusCode::NO_CONTENT.into_response()
}

async fn vnc(State(app): State<Shared>, headers: HeaderMap, upgrade: WebSocketUpgrade) -> Response {
    if !same_origin(&app, &headers) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let Some(id) = session_id(&app, &headers) else { return StatusCode::NOT_FOUND.into_response() };
    let target = app.lock().get(&id).filter(|session| session.phase == Phase::Ready).and_then(|session| session.slot_ip);
    let Some(ip) = target else { return StatusCode::CONFLICT.into_response() };
    upgrade.max_message_size(1 << 20).on_upgrade(move |socket| async move {
        let Ok(Ok(upstream)) = tokio::time::timeout(VNC_DIAL, TcpStream::connect((ip, VNC_PORT))).await else { return };
        if let Some(session) = app.lock().get_mut(&id) {
            session.viewers += 1;
        }
        bridge(&app, &id, socket, upstream).await;
        if let Some(session) = app.lock().get_mut(&id) {
            session.viewers = session.viewers.saturating_sub(1);
            session.viewer_gone = Some(Instant::now());
        }
    })
}

async fn bridge(app: &App, id: &str, mut socket: WebSocket, upstream: TcpStream) {
    let (mut from_slot, mut to_slot) = upstream.into_split();
    let mut buffer = vec![0u8; 64 * 1024];
    let mut keepalive = tokio::time::interval(VNC_KEEPALIVE);
    loop {
        tokio::select! {
            _ = keepalive.tick() => {
                if socket.send(Message::Ping(Vec::new().into())).await.is_err() {
                    break;
                }
            }
            incoming = socket.recv() => match incoming {
                Some(Ok(Message::Binary(bytes))) => {
                    if matches!(bytes.first(), Some(&(RFB_KEY | RFB_POINTER))) {
                        if let Some(session) = app.lock().get_mut(id) {
                            session.last_input = Instant::now();
                        }
                    }
                    if to_slot.write_all(&bytes).await.is_err() {
                        break;
                    }
                }
                Some(Ok(Message::Ping(_) | Message::Pong(_) | Message::Text(_))) => {}
                Some(Ok(Message::Close(_)) | Err(_)) | None => break,
            },
            read = from_slot.read(&mut buffer) => match read {
                Ok(0) | Err(_) => break,
                Ok(count) => {
                    if socket.send(Message::Binary(buffer[..count].to_vec().into())).await.is_err() {
                        break;
                    }
                }
            },
        }
        let live = app.lock().get(id).is_some_and(|session| session.phase == Phase::Ready);
        if !live {
            break;
        }
    }
    let _ = socket.send(Message::Close(None)).await;
}

fn env(name: &str, fallback: &str) -> String {
    std::env::var(name).ok().filter(|value| !value.is_empty()).unwrap_or_else(|| fallback.to_string())
}

#[tokio::main]
async fn main() {
    let key = env("FSB_BROKER_KEY", "");
    let secret = env("FSB_HMAC", "");
    if key.len() < 40 || secret.len() < 32 {
        eprintln!("fs-broker: FSB_BROKER_KEY or FSB_HMAC is missing");
        std::process::exit(2);
    }
    let config = Config {
        public_host: env("FSB_PUBLIC_HOST", "flatsearch-login.alwinpaul.me"),
        max_slots: env("FSB_MAX_SLOTS", "4").parse().unwrap_or(4),
        min_free_mb: env("FSB_MIN_FREE_MB", "700").parse().unwrap_or(700),
        log_refused_hosts: env("FSB_LOG_REFUSED_HOSTS", "0") == "1",
        warm_spares: env("FSB_WARM_SPARES", "0").parse::<usize>().unwrap_or(0).min(1),
        spare_max_age: Duration::from_secs(env("FSB_SPARE_MAX_AGE_SECONDS", "").parse().unwrap_or(SPARE_AGE_DEFAULT).clamp(SPARE_AGE_MIN, SPARE_AGE_MAX)),
    };
    let app: Shared = Arc::new(App::new(
        config,
        CtlClient::new(env("FSB_CTL_SOCKET", "/run/ctl/ctl.sock")),
        WorkerClient::new(env("FSB_WORKER_URL", "https://flatsearch.alwinpaul.me").trim_end_matches('/').to_string(), key, secret),
        Allowlist::parse(include_str!("../allowlist.txt")),
        available_mb,
    ));
    app.reap(true).await;
    let router = Router::new()
        .route("/", get(viewer))
        .route("/t/{ticket}", get(redeem))
        .route("/assets/{*path}", get(assets))
        .route("/api/state", get(state))
        .route("/api/command", post(command))
        .route("/api/vnc", get(vnc))
        .route("/healthz", get(|| async { "ok" }))
        .fallback(|| async { html(StatusCode::NOT_FOUND, "invalid.html") })
        .layer(middleware::from_fn_with_state(Arc::clone(&app), guard))
        .layer(axum::extract::DefaultBodyLimit::max(1024))
        .with_state(Arc::clone(&app));
    let web = TcpListener::bind(env("FSB_LISTEN", "0.0.0.0:8080")).await.expect("bind web port");
    let tunnel = TcpListener::bind(env("FSB_PROXY_LISTEN", "0.0.0.0:3128")).await.expect("bind proxy port");
    tokio::spawn(proxy::listen(Arc::clone(&app), tunnel));
    let reaper = Arc::clone(&app);
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(REAP_EVERY).await;
            reaper.reap(false).await;
        }
    });
    if app.config.warm_spares > 0 {
        let keeper = Arc::clone(&app);
        tokio::spawn(async move { keeper.tend_spare().await });
    }
    println!("fs-broker ready slots={} min_free_mb={} warm_spares={} spare_max_age={}s", app.config.max_slots, app.config.min_free_mb, app.config.warm_spares, app.config.spare_max_age.as_secs());
    let stop = Arc::clone(&app);
    let served = axum::serve(web, router.into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(async move {
        let mut terminate = signal(SignalKind::terminate()).expect("signal handler");
        let mut interrupt = signal(SignalKind::interrupt()).expect("signal handler");
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
        }
        stop.shutdown().await;
        std::process::exit(0);
    });
    if served.await.is_err() {
        app.shutdown().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tickets_and_cookies_are_checked_by_shape() {
        assert!(valid_ticket(&"a".repeat(43)));
        assert!(valid_ticket("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNO-_"));
        assert!(!valid_ticket(&"a".repeat(42)));
        assert!(!valid_ticket(&format!("{}/", "a".repeat(42))));
        let mut headers = HeaderMap::new();
        headers.insert(COOKIE, HeaderValue::from_str(&format!("other=1; {COOKIE_NAME}=0123456789abcdef.{}", "f".repeat(64))).unwrap());
        assert_eq!(cookie_pair(&headers), Some(("0123456789abcdef".into(), "f".repeat(64))));
        headers.insert(COOKIE, HeaderValue::from_static("__Host-fsb=../../etc.passwd"));
        assert_eq!(cookie_pair(&headers), None);
    }

    #[test]
    fn the_viewer_assets_are_embedded_and_pages_are_not_served_as_assets() {
        for name in ["viewer.html", "invalid.html", "busy.html", "viewer.js", "viewer.css", "novnc/core/rfb.js", "novnc/vendor/pako/lib/zlib/inflate.js", "novnc/LICENSE.txt", "fonts/instrument-sans-latin-wght-normal.woff2"] {
            assert!(asset(name).is_some(), "{name}");
        }
        assert_eq!(content_type("novnc/core/rfb.js"), "text/javascript; charset=utf-8");
        assert_eq!(content_type("fonts/instrument-sans-latin-wght-normal.woff2"), "font/woff2");
        let viewer = std::str::from_utf8(asset("viewer.html").unwrap()).unwrap();
        assert!(!viewer.contains("style=") && !viewer.contains("<script>") && !viewer.contains("http://") && !viewer.contains("https://"));
        assert!(viewer.contains("color-scheme"));
    }

    #[test]
    fn the_page_policy_allows_scripts_from_this_host_only() {
        assert!(CSP.contains("script-src 'self'") && CSP.contains("default-src 'none'") && CSP.contains("frame-ancestors 'none'"));
        assert!(!CSP.contains("unsafe"));
    }
}
