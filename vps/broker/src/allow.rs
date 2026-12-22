use std::net::{IpAddr, Ipv4Addr};
use std::sync::OnceLock;

pub const ALLOWED_PORT: u16 = 443;
const MAX_HOST_LENGTH: usize = 253;

pub struct Allowlist {
    suffixes: Vec<String>,
}

impl Allowlist {
    pub fn parse(text: &str) -> Allowlist {
        let suffixes = text.lines().map(|line| line.trim().to_ascii_lowercase()).filter(|line| !line.is_empty()).collect();
        Allowlist { suffixes }
    }

    pub fn allows(&self, host: &str) -> bool {
        let host = host.to_ascii_lowercase();
        if host.is_empty() || host.len() > MAX_HOST_LENGTH || host.parse::<IpAddr>().is_ok() {
            return false;
        }
        if !host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.') || host.starts_with('.') || host.ends_with('.') {
            return false;
        }
        self.suffixes.iter().any(|suffix| host == *suffix || host.ends_with(&format!(".{suffix}")))
    }
}

fn browser_policy() -> &'static Allowlist {
    static POLICY: OnceLock<Allowlist> = OnceLock::new();
    POLICY.get_or_init(|| {
        let policy: serde_json::Value = serde_json::from_str(include_str!("../../docker/browser/policy.json")).unwrap_or_default();
        let hosts: Vec<&str> = policy["URLAllowlist"].as_array().into_iter().flatten().filter_map(|entry| entry.as_str()).filter(|entry| !entry.contains('/') && !entry.contains(':')).collect();
        Allowlist::parse(&hosts.join("\n"))
    })
}

pub fn blocked_by(proxy: &Allowlist, host: &str) -> Option<&'static str> {
    if !browser_policy().allows(host) {
        Some("chrome")
    } else if !proxy.allows(host) {
        Some("proxy")
    } else {
        None
    }
}

pub fn public_address(ip: IpAddr) -> Option<Ipv4Addr> {
    let IpAddr::V4(v4) = ip else { return None };
    let [a, b, _, _] = v4.octets();
    let shared = a == 100 && (64..128).contains(&b);
    let reserved = a == 0 || a >= 224 || (a == 198 && (b == 18 || b == 19)) || (a == 192 && b == 0);
    let internal = v4.is_private() || v4.is_loopback() || v4.is_link_local() || v4.is_broadcast() || v4.is_documentation() || v4.is_unspecified();
    (!shared && !reserved && !internal).then_some(v4)
}

pub fn parse_connect(head: &str) -> Option<(String, u16)> {
    let line = head.lines().next()?;
    let mut words = line.split(' ');
    let (method, target, version) = (words.next()?, words.next()?, words.next()?);
    if method != "CONNECT" || !version.starts_with("HTTP/1.") || words.next().is_some() {
        return None;
    }
    let (host, port) = target.rsplit_once(':')?;
    Some((host.to_string(), port.parse().ok()?))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn list() -> Allowlist {
        Allowlist::parse(include_str!("../allowlist.txt"))
    }

    #[test]
    fn site_hosts_and_their_subdomains_pass_and_everything_else_is_refused() {
        let allow = list();
        for host in ["www.kleinanzeigen.de", "login.kleinanzeigen.de", "kleinanzeigen.de", "www.wg-gesucht.de", "sso.immobilienscout24.de", "accounts.google.com", "accounts.google.co.in", "accounts.google.de", "WWW.Kleinanzeigen.DE"] {
            assert!(allow.allows(host), "{host}");
        }
        for host in [
            "example.com", "evilkleinanzeigen.de", "kleinanzeigen.de.evil.com", "google.com", "mail.google.com", "drive.google.com",
            "google.de", "google.co.in", "mail.google.de", "accounts.google.fr", "accounts.google.co.in.evil.com",
            "172.18.0.2", "127.0.0.1", "localhost", "walletify-db-1", "", ".kleinanzeigen.de", "kleinanzeigen.de.", "a b.kleinanzeigen.de",
            "169.254.169.254", "[::1]", "metadata.google.internal",
        ] {
            assert!(!allow.allows(host), "{host}");
        }
    }

    #[test]
    fn a_page_address_names_the_filter_that_blocks_it() {
        let proxy = Allowlist::parse(include_str!("../allowlist.txt"));
        assert_eq!(blocked_by(&proxy, "www.wg-gesucht.de"), None);
        assert_eq!(blocked_by(&proxy, "accounts.google.com"), None);
        assert_eq!(blocked_by(&proxy, "accounts.google.co.in"), None);
        assert_eq!(blocked_by(&proxy, "accounts.google.de"), None);
        assert_eq!(blocked_by(&proxy, "accounts.google.fr"), Some("chrome"));
        assert_eq!(blocked_by(&proxy, "mail.google.de"), Some("chrome"));
        assert_eq!(blocked_by(&proxy, "mail.google.com"), Some("chrome"));
        assert_eq!(blocked_by(&proxy, "www.facebook.com"), Some("proxy"));
    }

    #[test]
    fn every_proxy_host_is_also_allowed_by_the_browser_policy() {
        let policy: serde_json::Value = serde_json::from_str(include_str!("../../docker/browser/policy.json")).unwrap();
        let entries = |name: &str| -> Vec<String> { policy[name].as_array().unwrap().iter().map(|entry| entry.as_str().unwrap().to_ascii_lowercase()).collect() };
        let allowed = entries("URLAllowlist");
        let blocked = entries("URLBlocklist");
        assert_eq!(blocked[0], "*");
        let hosts: Vec<&str> = include_str!("../allowlist.txt").lines().map(str::trim).filter(|line| !line.is_empty()).collect();
        assert!(hosts.len() > 20);
        for host in hosts {
            let covered = allowed.iter().any(|entry| !entry.contains('/') && !entry.contains(':') && (host == entry || host.ends_with(&format!(".{entry}"))));
            assert!(covered, "{host} passes the proxy but URLAllowlist does not cover it, so Chrome blocks it");
        }
        for entry in &blocked[1..] {
            let (host, path) = entry.split_once('/').unwrap();
            assert!(allowed.iter().any(|open| open == host) && !path.is_empty(), "{entry}");
        }
        for wide in ["google.com", "google.de", "google.co.in", "co.in", "apple.com", "googleusercontent.com", "googleapis.com"] {
            assert!(!allowed.iter().any(|entry| entry == wide), "{wide}");
        }
    }

    #[test]
    fn only_public_ipv4_addresses_are_dialled() {
        for ip in ["10.0.0.5", "172.18.0.2", "172.17.0.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.111.104.6", "0.0.0.0", "224.0.0.1", "255.255.255.255", "198.18.0.1", "::1", "2a00:1450::1"] {
            assert!(public_address(ip.parse().unwrap()).is_none(), "{ip}");
        }
        for ip in ["142.250.185.78", "217.154.173.148", "1.1.1.1", "100.63.0.1", "100.128.0.1", "172.32.0.1"] {
            assert!(public_address(ip.parse().unwrap()).is_some(), "{ip}");
        }
    }

    #[test]
    fn only_a_connect_request_line_is_understood() {
        assert_eq!(parse_connect("CONNECT www.wg-gesucht.de:443 HTTP/1.1\r\nHost: x\r\n\r\n"), Some(("www.wg-gesucht.de".into(), 443)));
        assert_eq!(parse_connect("GET http://www.wg-gesucht.de/ HTTP/1.1\r\n\r\n"), None);
        assert_eq!(parse_connect("CONNECT www.wg-gesucht.de HTTP/1.1\r\n\r\n"), None);
        assert_eq!(parse_connect("CONNECT a:443 HTTP/1.1 extra\r\n\r\n"), None);
        assert_eq!(parse_connect("CONNECT a:99999 HTTP/1.1\r\n\r\n"), None);
        assert_eq!(parse_connect(""), None);
    }
}
