use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fsb_common::{AppSignIn, Harvest, Site};
use hmac::{Hmac, Mac};
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

const REDEEM_PATH: &str = "/internal/login-redeem";
const RESULT_PATH: &str = "/internal/login-result";
const TIMEOUT: Duration = Duration::from_secs(40);

pub struct WorkerClient {
    base: String,
    key: String,
    secret: String,
    http: reqwest::Client,
}

#[derive(Debug, Deserialize)]
pub struct Redeemed {
    pub sites: Vec<Site>,
    pub next: Option<String>,
    pub expires_in_seconds: u64,
    #[serde(default)]
    pub is24_app: Option<AppSignIn>,
}

#[derive(Debug, Deserialize)]
pub struct Stored {
    pub ok: bool,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub retry: bool,
}

pub struct AppCode {
    pub code: String,
    pub state: String,
}

fn result_body(ticket: &str, site: Site, harvest: &Harvest, app: Option<&AppCode>) -> serde_json::Value {
    let mut body = json!({ "ticket": ticket, "site": site, "cookies": harvest.cookies, "user_agent": harvest.user_agent });
    if let Some(app) = app {
        body["app_code"] = json!(app.code);
        body["app_state"] = json!(app.state);
    }
    body
}

pub fn signature(secret: &str, ticket: &str, site: &str, timestamp: u64, body: &[u8]) -> String {
    let text = format!("{ticket}\n{site}\n{timestamp}\n{}", hex::encode(Sha256::digest(body)));
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("hmac accepts any key length");
    mac.update(text.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

impl WorkerClient {
    pub fn new(base: String, key: String, secret: String) -> WorkerClient {
        let http = reqwest::Client::builder().timeout(TIMEOUT).redirect(reqwest::redirect::Policy::none()).build().expect("http client");
        WorkerClient { base, key, secret, http }
    }

    pub fn owns(&self, url: &str) -> bool {
        url.starts_with(&format!("{}/", self.base))
    }

    async fn post(&self, path: &str, ticket: &str, site: &str, body: Vec<u8>) -> Result<reqwest::Response, ()> {
        let timestamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        self.http
            .post(format!("{}{path}", self.base))
            .header("Authorization", format!("Bearer {}", self.key))
            .header("Content-Type", "application/json")
            .header("X-Fs-Timestamp", timestamp.to_string())
            .header("X-Fs-Signature", signature(&self.secret, ticket, site, timestamp, &body))
            .body(body)
            .send()
            .await
            .map_err(|_| ())
    }

    pub async fn redeem(&self, ticket: &str) -> Option<Redeemed> {
        let body = serde_json::to_vec(&json!({ "ticket": ticket })).ok()?;
        let response = self.post(REDEEM_PATH, ticket, "", body).await.ok()?;
        if !response.status().is_success() {
            return None;
        }
        let redeemed: Redeemed = response.json().await.ok()?;
        (!redeemed.sites.is_empty()).then_some(redeemed)
    }

    pub async fn store(&self, ticket: &str, site: Site, harvest: &Harvest, app: Option<&AppCode>) -> Stored {
        let failed = |message: &str| Stored { ok: false, message: Some(message.to_string()), retry: true };
        let Ok(body) = serde_json::to_vec(&result_body(ticket, site, harvest, app)) else {
            return failed("The session could not be sent.");
        };
        let Ok(response) = self.post(RESULT_PATH, ticket, site.key(), body).await else {
            return failed("flatsearch could not be reached. Try again.");
        };
        let status = response.status().as_u16();
        if status != 200 && status != 422 {
            return Stored { ok: false, message: Some("flatsearch did not accept this sign-in.".to_string()), retry: false };
        }
        response.json().await.unwrap_or_else(|_| failed("flatsearch gave an unreadable answer."))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_signature_covers_ticket_site_time_and_body() {
        let base = signature("secret", "ticket", "wggesucht", 1_700_000_000, b"{}");
        assert_eq!(base.len(), 64);
        assert_eq!(base, signature("secret", "ticket", "wggesucht", 1_700_000_000, b"{}"));
        for other in [
            signature("secret2", "ticket", "wggesucht", 1_700_000_000, b"{}"),
            signature("secret", "ticket2", "wggesucht", 1_700_000_000, b"{}"),
            signature("secret", "ticket", "immoscout", 1_700_000_000, b"{}"),
            signature("secret", "ticket", "wggesucht", 1_700_000_001, b"{}"),
            signature("secret", "ticket", "wggesucht", 1_700_000_000, b"{ }"),
        ] {
            assert_ne!(base, other);
        }
    }

    #[test]
    fn the_signature_matches_the_worker_reference_vector() {
        assert_eq!(
            signature(&"h".repeat(48), &"t".repeat(43), "wggesucht", 1_800_000_000, br#"{"ticket":"x"}"#),
            include_str!("../tests/signature.txt").trim()
        );
    }

    #[test]
    fn a_result_carries_the_app_code_only_when_one_was_captured() {
        let harvest = Harvest { user_agent: "Mozilla/5.0 test".into(), cookies: Vec::new() };
        let plain = result_body("t", Site::Immoscout, &harvest, None);
        assert_eq!(plain, json!({ "ticket": "t", "site": "immoscout", "cookies": [], "user_agent": "Mozilla/5.0 test" }));
        let app = AppCode { code: "c".repeat(43), state: "s".repeat(24) };
        let with = result_body("t", Site::Immoscout, &harvest, Some(&app));
        assert_eq!(with["app_code"], json!("c".repeat(43)));
        assert_eq!(with["app_state"], json!("s".repeat(24)));
        let redeemed: Redeemed = serde_json::from_str(r#"{"ok":true,"sites":["immoscout"],"next":null,"expires_in_seconds":1500}"#).unwrap();
        assert!(redeemed.is24_app.is_none());
        let offered: Redeemed = serde_json::from_str(&format!(r#"{{"sites":["immoscout"],"next":null,"expires_in_seconds":1500,"is24_app":{{"challenge":"{}","state":"{}"}}}}"#, "c".repeat(43), "s".repeat(24))).unwrap();
        assert!(offered.is24_app.is_some_and(|sign_in| sign_in.valid()));
    }

    #[test]
    fn only_urls_under_the_worker_origin_are_followed() {
        let client = WorkerClient::new("https://flatsearch.example".into(), "k".into(), "s".into());
        assert!(client.owns("https://flatsearch.example/authorize/finish/abc"));
        assert!(!client.owns("https://flatsearch.example.evil.com/x"));
        assert!(!client.owns("https://evil.com/https://flatsearch.example/"));
        assert!(!client.owns("javascript:alert(1)"));
    }
}
