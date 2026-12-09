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
            Site::Immoscout => lower.contains("nachrichten") || lower.contains("postfach") || lower.contains("persönlicher bereich"),
        }
    }

    pub fn title_stable_polls(self) -> u8 {
        match self {
            Site::Kleinanzeigen | Site::Wggesucht => 2,
            Site::Immoscout => 8,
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

pub const APP_CALLBACK_PREFIX: &str = "immobilienscout24.de:/loginCallback?";
const APP_AUTHORIZE: &str = "https://login.immobilienscout24.de/oauth2/aus1227au6oBg6hGH417/v1/authorize?client_id=is24-android-de&response_type=code&scope=openid%20profile%20offline_access&redirect_uri=immobilienscout24.de%3A%2FloginCallback&code_challenge_method=S256";
const CHALLENGE_LENGTH: usize = 43;
const MIN_STATE_LENGTH: usize = 16;
const MAX_STATE_LENGTH: usize = 64;
const MIN_CODE_LENGTH: usize = 8;
const MAX_CODE_LENGTH: usize = 512;
const MAX_ERROR_LENGTH: usize = 40;

fn url_safe(text: &str, extra: &[u8]) -> bool {
    text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_' || extra.contains(&b))
}

fn valid_state(text: &str) -> bool {
    (MIN_STATE_LENGTH..=MAX_STATE_LENGTH).contains(&text.len()) && url_safe(text, b"")
}

const GOOGLE_IDP: &str = "0oa2rhg62bexODuh8417";
const APPLE_IDP: &str = "0oa2rhjcm9EIupeHF417";

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AppIdp {
    Google,
    Apple,
}

impl AppIdp {
    pub fn key(self) -> &'static str {
        match self {
            AppIdp::Google => "google",
            AppIdp::Apple => "apple",
        }
    }

    fn okta_id(self) -> &'static str {
        match self {
            AppIdp::Google => GOOGLE_IDP,
            AppIdp::Apple => APPLE_IDP,
        }
    }

    pub fn in_title(title: &str) -> Option<AppIdp> {
        let lower = title.trim().to_lowercase();
        let address = lower.strip_prefix("https://").unwrap_or(&lower);
        if address.starts_with("accounts.google.com/") {
            return Some(AppIdp::Google);
        }
        if address.starts_with("appleid.apple.com/") {
            return Some(AppIdp::Apple);
        }
        if lower.contains("://") || lower.contains(".de/") || lower.contains(".com/") {
            return None;
        }
        if lower.contains("google") {
            Some(AppIdp::Google)
        } else if lower.contains("apple") {
            Some(AppIdp::Apple)
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum AppPrompt {
    Silent,
    Page,
    Provider(AppIdp),
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct AppSignIn {
    pub challenge: String,
    pub state: String,
}

impl AppSignIn {
    pub fn valid(&self) -> bool {
        self.challenge.len() == CHALLENGE_LENGTH && url_safe(&self.challenge, b"") && valid_state(&self.state)
    }

    pub fn authorize_url(&self, prompt: AppPrompt) -> String {
        let base = format!("{APP_AUTHORIZE}&code_challenge={}&state={}", self.challenge, self.state);
        match prompt {
            AppPrompt::Silent => format!("{base}&prompt=none"),
            AppPrompt::Page => base,
            AppPrompt::Provider(idp) => format!("{base}&idp={}", idp.okta_id()),
        }
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct AppCallback {
    pub state: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub code: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl std::fmt::Debug for AppCallback {
    fn fmt(&self, out: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(out, "AppCallback {{ code: {}, error: {:?} }}", if self.code.is_some() { "set" } else { "none" }, self.error)
    }
}

impl AppCallback {
    pub fn parse(title: &str) -> Option<AppCallback> {
        let query = title.trim().strip_prefix(APP_CALLBACK_PREFIX)?.split_whitespace().next()?;
        let (mut state, mut code, mut error) = (None, None, None);
        for pair in query.split('&') {
            let Some((name, value)) = pair.split_once('=') else { continue };
            match name {
                "state" if valid_state(value) => state = Some(value.to_string()),
                "code" if (MIN_CODE_LENGTH..=MAX_CODE_LENGTH).contains(&value.len()) && url_safe(value, b".~") => code = Some(value.to_string()),
                "error" if !value.is_empty() && value.len() <= MAX_ERROR_LENGTH && value.bytes().all(|b| b.is_ascii_lowercase() || b == b'_') => error = Some(value.to_string()),
                _ => {}
            }
        }
        if error.is_some() {
            code = None;
        }
        (code.is_some() || error.is_some()).then_some(AppCallback { state: state?, code, error })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct AgentState {
    pub chrome: bool,
    pub titles: std::collections::BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub app: Option<AppCallback>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub addresses: Vec<String>,
}

pub fn address_host(title: &str) -> Option<String> {
    let title = title.trim();
    if title.is_empty() || title.chars().any(char::is_whitespace) {
        return None;
    }
    let lower = title.to_lowercase();
    let rest = lower.strip_prefix("https://").or_else(|| lower.strip_prefix("http://")).unwrap_or(&lower);
    let host = rest.split(['/', '?', '#', ':']).next()?;
    let shaped = host.len() <= 253
        && host.contains('.')
        && !host.starts_with('.')
        && !host.ends_with('.')
        && !host.contains("..")
        && host.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'.')
        && host.rsplit('.').next().is_some_and(|tld| tld.len() >= 2 && tld.bytes().all(|b| b.is_ascii_alphabetic()));
    shaped.then(|| host.to_string())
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
        assert!(Site::Immoscout.signed_in_title("Ihr persönlicher Bereich bei ImmobilienScout24"));
        assert!(!Site::Immoscout.signed_in_title("Welcome - ImmobilienScout24"));
        assert!(!Site::Wggesucht.signed_in_title("Ihr persönlicher Bereich bei ImmobilienScout24"));
        assert!(Site::Immoscout.title_stable_polls() > Site::Wggesucht.title_stable_polls());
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
    fn the_app_sign_in_page_is_the_fixed_okta_address_with_only_a_challenge_and_a_state() {
        let sign_in = AppSignIn { challenge: "c".repeat(43), state: "s".repeat(24) };
        assert!(sign_in.valid());
        let url = sign_in.authorize_url(AppPrompt::Page);
        assert!(url.starts_with("https://login.immobilienscout24.de/oauth2/aus1227au6oBg6hGH417/v1/authorize?client_id=is24-android-de&"));
        assert!(url.contains("&redirect_uri=immobilienscout24.de%3A%2FloginCallback&"));
        assert!(url.ends_with(&format!("&code_challenge={}&state={}", "c".repeat(43), "s".repeat(24))));
        assert_eq!(sign_in.authorize_url(AppPrompt::Silent), format!("{url}&prompt=none"));
        assert_eq!(sign_in.authorize_url(AppPrompt::Provider(AppIdp::Google)), format!("{url}&idp=0oa2rhg62bexODuh8417"));
        assert_eq!(sign_in.authorize_url(AppPrompt::Provider(AppIdp::Apple)), format!("{url}&idp=0oa2rhjcm9EIupeHF417"));
        for prompt in [AppPrompt::Silent, AppPrompt::Page, AppPrompt::Provider(AppIdp::Google), AppPrompt::Provider(AppIdp::Apple)] {
            let made = sign_in.authorize_url(prompt);
            assert!(made.starts_with(&url));
            assert_eq!(made.matches("idp=").count(), usize::from(matches!(prompt, AppPrompt::Provider(_))));
            assert_eq!(made.matches("prompt=").count(), usize::from(prompt == AppPrompt::Silent));
        }
        assert_eq!(serde_json::to_string(&AppIdp::Google).unwrap(), "\"google\"");
        assert_eq!(serde_json::from_str::<AppIdp>("\"apple\"").unwrap(), AppIdp::Apple);
        assert!(serde_json::from_str::<AppIdp>("\"0oa2rhjawpQsZHTTM417\"").is_err());
        assert_eq!(AppIdp::in_title("Anmelden – Google Konten"), Some(AppIdp::Google));
        assert_eq!(AppIdp::in_title("Sign in - Google Accounts"), Some(AppIdp::Google));
        assert_eq!(AppIdp::in_title("Mit Apple-ID anmelden"), Some(AppIdp::Apple));
        assert_eq!(AppIdp::in_title("Anmelden | ImmoScout24"), None);
        assert_eq!(AppIdp::in_title("accounts.google.com/o/oauth2/auth"), Some(AppIdp::Google));
        assert_eq!(AppIdp::in_title("https://appleid.apple.com/auth/authorize"), Some(AppIdp::Apple));
        assert_eq!(AppIdp::in_title("sso.immobilienscout24.de/sso/login?via=google"), None);
        assert_eq!(AppIdp::in_title("https://www.immobilienscout24.de/apple.html"), None);
        for (challenge, state) in [("c".repeat(42), "s".repeat(24)), ("c".repeat(43), "s".repeat(15)), (format!("{}&", "c".repeat(42)), "s".repeat(24)), ("c".repeat(43), format!("{}#x", "s".repeat(24))), ("c".repeat(43), "s".repeat(65))] {
            assert!(!AppSignIn { challenge, state }.valid());
        }
    }

    #[test]
    fn the_app_callback_is_read_only_from_a_title_that_is_the_callback_address() {
        let state = "s".repeat(24);
        let code = "q7Xk2mP9vLr4TnB8sYc1dWe6hJf3gKa5uZt0oIxQyRw";
        let found = AppCallback::parse(&format!("immobilienscout24.de:/loginCallback?code={code}&state={state}")).unwrap();
        assert_eq!(found, AppCallback { state: state.clone(), code: Some(code.into()), error: None });
        assert!(!format!("{found:?}").contains(code));
        let refused = AppCallback::parse(&format!("immobilienscout24.de:/loginCallback?state={state}&error=login_required&error_description=The+client+specified+not+to+prompt%2C+but+the+user+is+not+logged+in.")).unwrap();
        assert_eq!(refused, AppCallback { state: state.clone(), code: None, error: Some("login_required".into()) });
        let both = AppCallback::parse(&format!("immobilienscout24.de:/loginCallback?code={code}&state={state}&error=access_denied")).unwrap();
        assert_eq!(both.code, None);
        for title in [
            format!("https://evil.example/immobilienscout24.de:/loginCallback?code={code}&state={state}"),
            format!("login.immobilienscout24.de/oauth2/aus1227au6oBg6hGH417/v1/authorize?code={code}&state={state}"),
            format!("Immobilien Scout GmbH - Anmelden immobilienscout24.de:/loginCallback?code={code}&state={state}"),
            format!("immobilienscout24.de:/loginCallback?code={code}"),
            format!("immobilienscout24.de:/loginCallback?code={code}&state=short"),
            format!("immobilienscout24.de:/loginCallback?state={state}"),
            format!("immobilienscout24.de:/loginCallback?code=a%20b&state={state}"),
            format!("immobilienscout24.de:/loginCallback?code={}&state={state}", "x".repeat(513)),
            String::new(),
        ] {
            assert_eq!(AppCallback::parse(&title), None, "{title}");
        }
        let state_json = serde_json::to_string(&AgentState { chrome: true, titles: Default::default(), app: None, addresses: Vec::new() }).unwrap();
        assert!(!state_json.contains("app"));
        let old: AgentState = serde_json::from_str("{\"chrome\":true,\"titles\":{}}").unwrap();
        assert!(old.app.is_none());
        assert!(old.addresses.is_empty());
        assert!(!state_json.contains("addresses"));
    }

    #[test]
    fn only_a_title_that_is_an_address_gives_a_host() {
        assert_eq!(address_host("gds.google.com/web/chip?continue=x").as_deref(), Some("gds.google.com"));
        assert_eq!(address_host("https://Accounts.Google.DE/signin").as_deref(), Some("accounts.google.de"));
        assert_eq!(address_host("www.wg-gesucht.de").as_deref(), Some("www.wg-gesucht.de"));
        assert_eq!(address_host("immobilienscout24.de:/loginCallback?code=abc&state=def").as_deref(), Some("immobilienscout24.de"));
        for title in ["Nachrichten | kleinanzeigen.de", "Ihr persönlicher Bereich bei ImmobilienScout24", "Sign in - Google Accounts", "about:blank", "localhost", "1.2.3.4", "a..b.com", ".x.com", "", "x.c0m"] {
            assert_eq!(address_host(title), None, "{title}");
        }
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
