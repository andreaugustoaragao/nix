//! Non-streaming workstation inference. Supports direct authenticated HTTP
//! (`with_http`) and Unix sockets (`new`) for offline fixtures.
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{env, fs, path::Path, time::Duration};

#[derive(Default)]
struct Breaker {
    failures: u8,
    until: Option<std::time::Instant>,
}

#[derive(Clone)]
pub struct Model {
    client: reqwest::Client,
    base_url: String,
    token: Option<String>,
    breaker: std::sync::Arc<std::sync::Mutex<Breaker>>,
    max_tokens: usize,
    no_thinking: bool,
}

pub fn read_token(env_var: &str) -> Result<Option<String>> {
    let Some(path) = env::var_os(env_var) else {
        return Ok(None);
    };
    let raw = fs::read_to_string(path)?;
    let trimmed = raw.trim();
    ensure!(!trimmed.is_empty(), "{env_var} points to empty token file");
    Ok(Some(trimmed.to_owned()))
}

pub async fn bounded(mut response: reqwest::Response, limit: usize) -> Result<Vec<u8>> {
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(bytes.len() + chunk.len() <= limit, "response too large");
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

impl Model {
    pub fn new(socket: Option<&Path>, max_tokens: usize, no_thinking: bool) -> Result<Self> {
        let mut builder = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(65));
        if let Some(path) = socket {
            builder = builder.unix_socket(path.to_owned());
        }
        Ok(Self {
            client: builder.build()?,
            base_url: "http://127.0.0.1:8080".into(),
            token: None,
            breaker: Default::default(),
            max_tokens,
            no_thinking,
        })
    }

    pub fn with_http(
        base_url: impl Into<String>,
        token: Option<String>,
        max_tokens: usize,
        no_thinking: bool,
    ) -> Result<Self> {
        let base_url = base_url.into().trim_end_matches('/').to_owned();
        ensure!(
            base_url.starts_with("http://") || base_url.starts_with("https://"),
            "model URL must start with http:// or https://"
        );
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(65))
            .build()?;
        Ok(Self {
            client,
            base_url,
            token,
            breaker: Default::default(),
            max_tokens,
            no_thinking,
        })
    }

    fn auth(&self, req: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        match &self.token {
            Some(token) => req.bearer_auth(token),
            None => req,
        }
    }

    pub async fn ready(&self) -> bool {
        let req = self
            .auth(self.client.get(format!("{}/health", self.base_url)))
            .timeout(Duration::from_secs(2));
        let Ok(res) = req.send().await else {
            return false;
        };
        res.status() == 200
            && bounded(res, 4096)
                .await
                .ok()
                .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                .is_some_and(|v| v["status"] == "ok")
    }

    pub async fn chat(&self, messages: &[Value], tools: &[Value]) -> Result<Value> {
        {
            let mut breaker = self.breaker.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(deadline) = breaker.until {
                anyhow::ensure!(
                    deadline <= std::time::Instant::now(),
                    "inference cooling down"
                );
                breaker.until = None;
            }
        }
        let reply = self.complete(messages, tools).await;
        let mut breaker = self.breaker.lock().unwrap_or_else(|e| e.into_inner());
        if reply.is_ok() {
            *breaker = Breaker::default();
        } else if let Some(cause) = reply
            .as_ref()
            .err()
            .and_then(|e| e.downcast_ref::<reqwest::Error>())
            && (cause.is_timeout()
                || cause.is_connect()
                || cause.status().is_some_and(|s| s.is_server_error()))
        {
            breaker.failures = breaker.failures.saturating_add(1);
            if breaker.failures >= 3 {
                breaker.until = Some(std::time::Instant::now() + Duration::from_secs(12))
            }
        }
        reply
    }

    async fn complete(&self, messages: &[Value], tools: &[Value]) -> Result<Value> {
        let mut payload = json!({"model":"local-default","temperature":if self.no_thinking {0.0} else {0.1},"max_tokens":self.max_tokens,"stream":false,"messages":messages});
        if self.no_thinking {
            payload["chat_template_kwargs"] = json!({"enable_thinking":false});
        }
        if !tools.is_empty() {
            payload["tools"] = json!(tools);
        }
        let endpoint = format!("{}/v1/chat/completions", self.base_url);
        let send = || {
            self.auth(self.client.post(&endpoint))
                .json(&payload)
                .send()
        };
        let mut response = send().await?;
        if matches!(response.status().as_u16(), 429 | 503) {
            tokio::time::sleep(Duration::from_millis(700)).await;
            response = send().await?;
        }
        let res: Value =
            serde_json::from_slice(&bounded(response.error_for_status()?, 256 << 10).await?)?;
        let choice = &res["choices"][0];
        ensure!(choice["message"].is_object());
        Ok(choice.clone())
    }
}
