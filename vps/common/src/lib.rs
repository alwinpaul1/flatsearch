use serde::{Deserialize, Serialize};

pub const AGENT_PORT: u16 = 7000;
pub const VNC_PORT: u16 = 5900;
pub const PROXY_PORT: u16 = 3128;
pub const BUSY: &str = "busy";
pub const TOKEN_HEADER: &str = "x-fsb-token";
pub const SPARE_POLL_PATH: &str = "/spare";
pub const TOKEN_LENGTH: usize = 32;
pub const VNC_PASSWORD_LENGTH: usize = 8;
pub const MIN_WIDTH: u32 = 320;
pub const MAX_WIDTH: u32 = 1920;
pub const MIN_HEIGHT: u32 = 320;
pub const MAX_HEIGHT: u32 = 1200;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Site {
    Kleinanzeigen,
    Wggesucht,
    Immoscout,
}

impl Site {
    pub const ALL: [Site; 3] = [Site::Kleinanzeigen, Site::Wggesucht, Site::Immoscout];

    pub fn parse(text: &str) -> Option<Site> {
        Site::ALL.into_iter().find(|site| site.key() == text)
    }

    pub fn key(self) -> &'static str {
        match self {
            Site::Kleinanzeigen => "kleinanzeigen",
            Site::Wggesucht => "wggesucht",
            Site::Immoscout => "immoscout",
        }
    }

    pub fn display(self) -> &'static str {
        match self {
            Site::Kleinanzeigen => "Kleinanzeigen",
            Site::Wggesucht => "WG-Gesucht",
            Site::Immoscout => "ImmoScout24",
        }
    }

    pub fn login_url(self) -> &'static str {
        match self {
            Site::Kleinanzeigen => "https://www.kleinanzeigen.de/m-nachrichten.html",
            Site::Wggesucht => "https://www.wg-gesucht.de/nachrichten.html",
            Site::Immoscout => "https://www.immobilienscout24.de/nachrichten-manager/",
        }
    }

    pub fn cookie_domain(self) -> &'static str {
        match self {
            Site::Kleinanzeigen => "kleinanzeigen.de",
            Site::Wggesucht => "wg-gesucht.de",
            Site::Immoscout => "immobilienscout24.de",
        }
    }

    pub fn owns_cookie_domain(self, domain: &str) -> bool {
        let clean = domain.trim_start_matches('.').to_ascii_lowercase();
        let base = self.cookie_domain();
        clean == base || clean.ends_with(&format!(".{base}"))
    }

    pub fn signed_in_title(self, title: &str) -> bool {
        let lower = title.to_lowercase();
        let blocked = ["einloggen", "anmelden", "login", "log in", "sign in", "registrier", "passwort", "password", "captcha", "roboter", "google", "apple"];
        let address = lower.contains("://") || lower.contains(".de/") || lower.starts_with("www.") || lower.ends_with(".html") || lower.ends_with('/');
        if address || blocked.iter().any(|word| lower.contains(word)) {
            return false;
        }
        match self {
            Site::Kleinanzeigen => lower.contains("nachrichten") && lower.contains("kleinanzeigen"),
            Site::Wggesucht => lower.contains("nachrichten") || lower.contains("konversation"),
            Site::Immoscout => lower.contains("nachrichten") || lower.contains("postfach"),
        }
    }
}

pub fn valid_slot_id(text: &str) -> bool {
    text.len() == 16 && text.bytes().all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

pub fn valid_secret(text: &str, length: usize) -> bool {
    text.len() == length && text.bytes().all(|b| b.is_ascii_alphanumeric())
}

pub fn valid_size(width: u32, height: u32) -> bool {
    (MIN_WIDTH..=MAX_WIDTH).contains(&width) && (MIN_HEIGHT..=MAX_HEIGHT).contains(&height)
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportCookie {
    pub domain: String,
    pub name: String,
    pub value: String,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub expiration_date: Option<f64>,
    pub host_only: bool,
    pub http_only: bool,
    pub secure: bool,
    pub session: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Harvest {
    pub user_agent: String,
    pub cookies: Vec<ExportCookie>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AgentState {
    pub chrome: bool,
    pub titles: std::collections::BTreeMap<String, String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct Handoff {
    pub token: String,
    pub vnc_password: String,
}

impl Handoff {
    pub fn valid(&self) -> bool {
        valid_secret(&self.token, TOKEN_LENGTH) && valid_secret(&self.vnc_password, VNC_PASSWORD_LENGTH)
    }
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct SlotInfo {
    pub id: String,
    pub age_seconds: u64,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub spare: bool,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
pub struct CtlReply {
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ip: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slots: Option<Vec<SlotInfo>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sites_round_trip_and_reject_unknown_names() {
        for site in Site::ALL {
            assert_eq!(Site::parse(site.key()), Some(site));
            assert!(site.login_url().starts_with("https://www."));
        }
        assert_eq!(Site::parse("google"), None);
        assert_eq!(Site::parse("Kleinanzeigen"), None);
    }

    #[test]
    fn cookie_domains_match_the_site_and_its_subdomains_only() {
        assert!(Site::Immoscout.owns_cookie_domain(".immobilienscout24.de"));
        assert!(Site::Immoscout.owns_cookie_domain("sso.immobilienscout24.de"));
        assert!(!Site::Immoscout.owns_cookie_domain("static-immobilienscout24.de"));
        assert!(!Site::Immoscout.owns_cookie_domain("evilimmobilienscout24.de"));
        assert!(!Site::Kleinanzeigen.owns_cookie_domain(".google.com"));
        assert!(!Site::Wggesucht.owns_cookie_domain("accounts.google.com"));
        assert!(Site::Wggesucht.owns_cookie_domain("WWW.WG-Gesucht.de"));
    }

    #[test]
    fn titles_of_sign_in_pages_never_count_as_signed_in() {
        assert!(Site::Kleinanzeigen.signed_in_title("Nachrichten | kleinanzeigen.de"));
        assert!(!Site::Kleinanzeigen.signed_in_title("Einloggen | kleinanzeigen.de"));
        assert!(!Site::Kleinanzeigen.signed_in_title("Anmelden – Google Konten"));
        assert!(!Site::Kleinanzeigen.signed_in_title(""));
        assert!(!Site::Kleinanzeigen.signed_in_title("www.kleinanzeigen.de/m-nachrichten.html"));
        assert!(!Site::Kleinanzeigen.signed_in_title("https://www.kleinanzeigen.de/m-nachrichten.html"));
        assert!(!Site::Wggesucht.signed_in_title("www.wg-gesucht.de/nachrichten.html"));
        assert!(!Site::Wggesucht.signed_in_title("wg-gesucht.de/nachrichten.html"));
        assert!(!Site::Immoscout.signed_in_title("www.immobilienscout24.de/nachrichten-manager/"));
        assert!(Site::Wggesucht.signed_in_title("Nachrichten - WG-Gesucht.de"));
        assert!(!Site::Wggesucht.signed_in_title("WG Zimmer und Wohnungen : WG-Gesucht.de"));
        assert!(Site::Immoscout.signed_in_title("Nachrichten | ImmoScout24"));
        assert!(!Site::Immoscout.signed_in_title("Anmelden | ImmoScout24"));
        assert!(!Site::Immoscout.signed_in_title("Ich bin kein Roboter - ImmobilienScout24"));
    }

    #[test]
    fn slot_ids_secrets_and_sizes_are_strict() {
        assert!(valid_slot_id("0123456789abcdef"));
        assert!(!valid_slot_id("0123456789ABCDEF"));
        assert!(!valid_slot_id("0123456789abcde"));
        assert!(!valid_slot_id("0123456789abcd;f"));
        assert!(valid_secret("Ab3dEf9h", 8));
        assert!(!valid_secret("Ab3dEf9$", 8));
        assert!(!valid_secret("Ab3dEf9", 8));
        assert!(valid_size(390, 700));
        assert!(!valid_size(100, 700));
        assert!(!valid_size(1280, 5000));
    }

    #[test]
    fn a_handoff_carries_exactly_one_token_and_one_vnc_password() {
        let handoff: Handoff = serde_json::from_str(&format!("{{\"token\":\"{}\",\"vnc_password\":\"Ab3dEf9h\"}}", "t".repeat(32))).unwrap();
        assert!(handoff.valid());
        assert!(!Handoff { token: "short".into(), vnc_password: "Ab3dEf9h".into() }.valid());
        assert!(!Handoff { token: "t".repeat(32), vnc_password: "Ab3dEf9;".into() }.valid());
        let slot: SlotInfo = serde_json::from_str("{\"id\":\"0123456789abcdef\",\"age_seconds\":5}").unwrap();
        assert!(!slot.spare);
        assert!(!serde_json::to_string(&slot).unwrap().contains("spare"));
    }

    #[test]
    fn cookies_serialize_in_the_editthiscookie_shape() {
        let cookie = ExportCookie {
            domain: ".wg-gesucht.de".into(), name: "login_token".into(), value: "v".into(), path: "/".into(),
            expiration_date: Some(1_900_000_000.5), host_only: false, http_only: true, secure: true, session: false,
        };
        let text = serde_json::to_string(&cookie).unwrap();
        assert!(text.contains("\"expirationDate\":1900000000.5"));
        assert!(text.contains("\"hostOnly\":false"));
        assert!(text.contains("\"httpOnly\":true"));
    }
}
