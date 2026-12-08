use std::net::{IpAddr, Ipv4Addr};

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
        for host in ["www.kleinanzeigen.de", "login.kleinanzeigen.de", "kleinanzeigen.de", "www.wg-gesucht.de", "sso.immobilienscout24.de", "accounts.google.com", "WWW.Kleinanzeigen.DE"] {
            assert!(allow.allows(host), "{host}");
        }
        for host in [
            "example.com", "evilkleinanzeigen.de", "kleinanzeigen.de.evil.com", "google.com", "mail.google.com", "drive.google.com",
            "172.18.0.2", "127.0.0.1", "localhost", "walletify-db-1", "", ".kleinanzeigen.de", "kleinanzeigen.de.", "a b.kleinanzeigen.de",
            "169.254.169.254", "[::1]", "metadata.google.internal",
        ] {
            assert!(!allow.allows(host), "{host}");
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
