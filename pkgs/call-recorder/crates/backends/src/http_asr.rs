use crate::{AsrBackend, AsrResponse, BackendError, Result, TranscribeOptions};
use reqwest::blocking::{Client, multipart};
use serde_json::Value;

#[derive(Debug, Clone)]
pub struct HttpAsrBackend {
    client: Client,
    url: String,
}

impl HttpAsrBackend {
    pub fn new(url: impl Into<String>) -> Result<Self> {
        let client = Client::builder().pool_max_idle_per_host(4).build()?;
        Ok(Self {
            client,
            url: url.into(),
        })
    }
}

impl AsrBackend for HttpAsrBackend {
    fn transcribe_wav(&self, wav_bytes: &[u8], opts: &TranscribeOptions) -> Result<AsrResponse> {
        let file_part = multipart::Part::bytes(wav_bytes.to_vec())
            .file_name("clip.wav")
            .mime_str("audio/wav")?;
        let mut form = multipart::Form::new()
            .part("file", file_part)
            .text("response_format", "verbose_json")
            .text("language", opts.language.clone())
            .text("vad", if opts.vad { "true" } else { "false" })
            .text("no_timestamps", "false")
            .text("temperature", opts.temperature.to_string());
        if let Some(prompt) = &opts.prompt
            && !prompt.trim().is_empty()
        {
            form = form.text("prompt", prompt.clone());
        }
        let resp = self
            .client
            .post(&self.url)
            .timeout(opts.timeout)
            .multipart(form)
            .send()?;
        let status = resp.status();
        let raw_json = resp.text()?;
        if !status.is_success() {
            return Err(BackendError::HttpStatus {
                status: status.as_u16(),
                body: raw_json.chars().take(400).collect(),
            });
        }
        let parsed: Value = serde_json::from_str(&raw_json)?;
        Ok(AsrResponse { raw_json, parsed })
    }
}
