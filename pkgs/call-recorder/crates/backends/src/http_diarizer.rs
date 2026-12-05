use crate::{BackendError, DiarizeResponse, DiarizerBackend, Result};
use call_recorder_core::align::normalize_diarization_response;
use reqwest::blocking::{multipart, Body, Client};
use std::fs::File;
use std::path::Path;
use std::time::Duration;

#[derive(Debug, Clone)]
pub struct HttpDiarizerBackend {
    client: Client,
    url: String,
}

impl HttpDiarizerBackend {
    pub fn new(url: impl Into<String>) -> Result<Self> {
        let client = Client::builder().pool_max_idle_per_host(2).build()?;
        Ok(Self {
            client,
            url: url.into(),
        })
    }

    pub fn new_multipart(url: impl Into<String>) -> Result<Self> {
        Self::new(url)
    }
}

impl HttpDiarizerBackend {
    fn diarize_raw_wav(
        &self,
        wav_path: &Path,
        timeout: Duration,
    ) -> Result<(u16, String)> {
        let file = File::open(wav_path)?;
        let len = file.metadata()?.len();
        let resp = self
            .client
            .post(&self.url)
            .timeout(timeout)
            .header("Content-Type", "audio/wav")
            .body(Body::sized(file, len))
            .send()?;
        Ok((resp.status().as_u16(), resp.text()?))
    }

    fn diarize_multipart(
        &self,
        wav_path: &Path,
        model: &str,
        timeout: Duration,
    ) -> Result<(u16, String)> {
        let form = multipart::Form::new()
            .file("file", wav_path)
            .map_err(|e| BackendError::Other(format!("failed to open wav: {e}")))?
            .text("model", model.to_string())
            .text("language", "en")
            .text("response_format", "verbose_json")
            .text("diarize", "true");

        let resp = self
            .client
            .post(&self.url)
            .timeout(timeout)
            .multipart(form)
            .send()?;
        Ok((resp.status().as_u16(), resp.text()?))
    }

    fn parse_success(status: u16, raw_json: String) -> Result<DiarizeResponse> {
        if !(200..300).contains(&status) {
            return Err(BackendError::HttpStatus {
                status,
                body: raw_json.chars().take(400).collect(),
            });
        }
        let segments = normalize_diarization_response(&raw_json)?;
        Ok(DiarizeResponse { raw_json, segments })
    }
}

impl DiarizerBackend for HttpDiarizerBackend {
    fn diarize_wav(
        &self,
        wav_path: &Path,
        model: &str,
        timeout: Duration,
    ) -> Result<DiarizeResponse> {
        let (status, body) = self.diarize_raw_wav(wav_path, timeout)?;
        if status == 415 {
            let (status, body) = self.diarize_multipart(wav_path, model, timeout)?;
            return Self::parse_success(status, body);
        }
        Self::parse_success(status, body)
    }
}