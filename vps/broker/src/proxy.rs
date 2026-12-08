use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{copy_bidirectional, AsyncReadExt, AsyncWriteExt};
use tokio::net::{lookup_host, TcpListener, TcpStream};
use fsb_common::SPARE_POLL_PATH;
use tokio::time::{timeout, timeout_at, Instant};

use crate::allow::{parse_connect, public_address, ALLOWED_PORT};
use crate::session::{App, SPARE_POLL_HOLD};

const MAX_HEAD: usize = 8192;
const HEAD_TIMEOUT: Duration = Duration::from_secs(10);
const DIAL_TIMEOUT: Duration = Duration::from_secs(10);

async fn refuse(mut stream: TcpStream, status: &str) {
    let _ = stream.write_all(format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").as_bytes()).await;
}

async fn read_head(stream: &mut TcpStream) -> Option<String> {
    let mut head = Vec::new();
    let mut chunk = [0u8; 1024];
    while !head.windows(4).any(|window| window == b"\r\n\r\n") {
        if head.len() > MAX_HEAD {
            return None;
        }
        let read = stream.read(&mut chunk).await.ok()?;
        if read == 0 {
            return None;
        }
        head.extend_from_slice(&chunk[..read]);
    }
    if !head.ends_with(b"\r\n\r\n") {
        return None;
    }
    String::from_utf8(head).ok()
}

fn spare_poll(head: &str) -> Option<bool> {
    let line = head.split("\r\n").next()?;
    let warm = line.strip_prefix("GET ")?.strip_suffix(" HTTP/1.1")?.strip_prefix(SPARE_POLL_PATH)?.strip_prefix("?warm=")?;
    match warm {
        "1" => Some(true),
        "0" => Some(false),
        _ => None,
    }
}

async fn wait_for_claim(app: &App, mut stream: TcpStream, source: Ipv4Addr, warm: bool) {
    let mut claims = app.claims();
    let until = Instant::now() + SPARE_POLL_HOLD;
    loop {
        if let Some(handoff) = app.handoff(source) {
            let body = serde_json::to_string(&handoff).unwrap_or_default();
            drop(handoff);
            let _ = stream.write_all(format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
            return;
        }
        if !app.spare_seen(source, warm) {
            return refuse(stream, "403 Forbidden").await;
        }
        if !matches!(timeout_at(until, claims.changed()).await, Ok(Ok(()))) {
            return refuse(stream, "204 No Content").await;
        }
    }
}

async fn serve(app: Arc<App>, mut stream: TcpStream, peer: SocketAddr) {
    let IpAddr::V4(source) = peer.ip() else { return };
    let spare = app.spare_peer(source);
    let pass = app.proxy_pass(source);
    if !spare && pass.is_none() {
        return refuse(stream, "403 Forbidden").await;
    }
    let Ok(Some(head)) = timeout(HEAD_TIMEOUT, read_head(&mut stream)).await else { return refuse(stream, "400 Bad Request").await };
    if let Some(warm) = spare.then(|| spare_poll(&head)).flatten() {
        return wait_for_claim(&app, stream, source, warm).await;
    }
    let Some(mut pass) = pass else { return refuse(stream, "403 Forbidden").await };
    let Some((host, port)) = parse_connect(&head) else { return refuse(stream, "405 Method Not Allowed").await };
    if port != ALLOWED_PORT || !app.allow.allows(&host) {
        if app.config.log_refused_hosts {
            let shown: String = host.chars().filter(|letter| letter.is_ascii_alphanumeric() || matches!(letter, '.' | '-')).take(80).collect();
            println!("proxy refused host={shown} port={port}");
        }
        return refuse(stream, "403 Forbidden").await;
    }
    let resolved = match lookup_host((host.as_str(), port)).await {
        Ok(found) => found.filter_map(|address| public_address(address.ip())).next(),
        Err(_) => None,
    };
    let Some(target) = resolved else { return refuse(stream, "502 Bad Gateway").await };
    let Ok(Ok(mut upstream)) = timeout(DIAL_TIMEOUT, TcpStream::connect((target, port))).await else { return refuse(stream, "504 Gateway Timeout").await };
    if stream.write_all(b"HTTP/1.1 200 Connection established\r\n\r\n").await.is_err() {
        return;
    }
    tokio::select! {
        _ = copy_bidirectional(&mut stream, &mut upstream) => {}
        _ = pass.wait_for(|online| !*online) => {}
    }
}

pub async fn listen(app: Arc<App>, listener: TcpListener) {
    loop {
        if let Ok((stream, peer)) = listener.accept().await {
            tokio::spawn(serve(Arc::clone(&app), stream, peer));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_exact_claim_request_counts_as_a_spare_poll() {
        assert_eq!(spare_poll("GET /spare?warm=1 HTTP/1.1\r\nHost: broker\r\n\r\n"), Some(true));
        assert_eq!(spare_poll("GET /spare?warm=0 HTTP/1.1\r\nHost: broker\r\n\r\n"), Some(false));
        for other in ["CONNECT www.wg-gesucht.de:443 HTTP/1.1\r\n\r\n", "GET /spare HTTP/1.1\r\n\r\n", "GET /spare?warm=2 HTTP/1.1\r\n\r\n", "POST /spare?warm=1 HTTP/1.1\r\n\r\n", "GET /spare?warm=1&x=1 HTTP/1.1\r\n\r\n", "GET /sparex?warm=1 HTTP/1.1\r\n\r\n", ""] {
            assert_eq!(spare_poll(other), None, "{other}");
        }
    }
}
