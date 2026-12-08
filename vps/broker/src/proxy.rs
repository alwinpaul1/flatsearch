use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use tokio::io::{copy_bidirectional, AsyncReadExt, AsyncWriteExt};
use tokio::net::{lookup_host, TcpListener, TcpStream};
use tokio::time::timeout;

use crate::allow::{parse_connect, public_address, ALLOWED_PORT};
use crate::session::App;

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

async fn serve(app: Arc<App>, mut stream: TcpStream, peer: SocketAddr) {
    let IpAddr::V4(source) = peer.ip() else { return };
    let Some(mut pass) = app.proxy_pass(source) else { return refuse(stream, "403 Forbidden").await };
    let Ok(Some(head)) = timeout(HEAD_TIMEOUT, read_head(&mut stream)).await else { return refuse(stream, "400 Bad Request").await };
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
