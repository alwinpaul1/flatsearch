use std::time::{Duration, SystemTime, UNIX_EPOCH};

use fsb_common::{Harvest, Site};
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
}

#[derive(Debug, Deserialize)]
pub struct Stored {
    pub ok: bool,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub retry: bool,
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

    pub async fn store(&self, ticket: &str, site: Site, harvest: &Harvest) -> Stored {
        let failed = |message: &str| Stored { ok: false, message: Some(message.to_string()), retry: true };
        let Ok(body) = serde_json::to_vec(&json!({ "ticket": ticket, "site": site, "cookies": harvest.cookies, "user_agent": harvest.user_agent })) else {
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
    fn only_urls_under_the_worker_origin_are_followed() {
        let client = WorkerClient::new("https://flatsearch.example".into(), "k".into(), "s".into());
        assert!(client.owns("https://flatsearch.example/authorize/finish/abc"));
        assert!(!client.owns("https://flatsearch.example.evil.com/x"));
        assert!(!client.owns("https://evil.com/https://flatsearch.example/"));
        assert!(!client.owns("javascript:alert(1)"));
    }
}
