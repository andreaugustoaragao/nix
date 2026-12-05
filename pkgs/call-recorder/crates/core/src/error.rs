use serde::{Deserialize, Serialize};
use thiserror::Error;

/// V1-compatible public failure payload (`recording.json` and `status --json`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub stage: String,
    pub code: String,
    pub retryable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub side: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub window_index: Option<u64>,
}

impl Failure {
    pub fn new(stage: impl Into<String>, code: impl Into<String>, retryable: bool) -> Self {
        Self {
            stage: stage.into(),
            code: code.into(),
            retryable,
            side: None,
            window_index: None,
        }
    }
}

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("{0}")]
    InvalidInput(String),

    #[error("contract failure ({stage}/{code})")]
    Contract {
        stage: String,
        code: String,
        retryable: bool,
        message: String,
    },

    #[error(transparent)]
    Io(#[from] std::io::Error),

    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

impl CoreError {
    pub fn contract(
        stage: impl Into<String>,
        code: impl Into<String>,
        retryable: bool,
        message: impl Into<String>,
    ) -> Self {
        Self::Contract {
            stage: stage.into(),
            code: code.into(),
            retryable,
            message: message.into(),
        }
    }

    pub fn to_failure(&self) -> Failure {
        match self {
            Self::Contract {
                stage,
                code,
                retryable,
                ..
            } => Failure::new(stage.clone(), code.clone(), *retryable),
            _ => Failure::new("processing", "recorder_command_failed", true),
        }
    }
}

pub type Result<T, E = CoreError> = std::result::Result<T, E>;
