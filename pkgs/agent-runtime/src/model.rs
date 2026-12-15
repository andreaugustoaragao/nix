//! Non-streaming workstation inference. The network agent requires its
//! forwarded Unix socket. The archive bridge accepts a strict request schema.
use anyhow::{Result, ensure};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

#[derive(Clone)]
pub struct Model {
    client: reqwest::Client,
    max_tokens: usize,
    no_thinking: bool,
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
            max_tokens,
            no_thinking,
        })
    }

    pub async fn ready(&self) -> bool {
        let Ok(res) = self
            .client
            .get("http://127.0.0.1:8080/health")
            .timeout(Duration::from_secs(2))
            .send()
            .await
        else {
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
        let mut payload = json!({"model":"qwen4-35b-a3b-local","temperature":if self.no_thinking {0.0} else {0.1},"max_tokens":self.max_tokens,"stream":false,"messages":messages});
        if self.no_thinking {
            payload["chat_template_kwargs"] = json!({"enable_thinking":false});
        }
        if !tools.is_empty() {
            payload["tools"] = json!(tools);
        }
        let send = || {
            self.client
                .post("http://127.0.0.1:8080/v1/chat/completions")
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
