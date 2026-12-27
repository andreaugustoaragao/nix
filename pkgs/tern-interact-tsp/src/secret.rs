use std::fs::File;
use std::io::Read;
use std::sync::atomic::{compiler_fence, Ordering};

use serde_json::Value;

/// Secret byte buffer zeroed with volatile writes on drop.
#[derive(Default)]
pub struct SecretBuf {
    bytes: Vec<u8>,
}

impl SecretBuf {
    pub fn new() -> Self {
        Self { bytes: Vec::new() }
    }

    pub fn from_bytes(bytes: Vec<u8>) -> Self {
        Self { bytes }
    }

    pub fn from_string(mut s: String) -> Self {
        let bytes = std::mem::take(&mut s).into_bytes();
        Self { bytes }
    }

    pub fn as_bytes(&self) -> &[u8] {
        &self.bytes
    }

    pub fn as_str(&self) -> &str {
        std::str::from_utf8(&self.bytes).unwrap_or("")
    }

    pub fn is_empty(&self) -> bool {
        self.bytes.is_empty()
    }

    pub fn push_str(&mut self, s: &str) {
        self.bytes.extend_from_slice(s.as_bytes());
    }

    pub fn clear(&mut self) {
        zero_bytes(&mut self.bytes);
        self.bytes.clear();
    }

    pub fn clone_buf(&self) -> Self {
        Self {
            bytes: self.bytes.clone(),
        }
    }
}

impl Drop for SecretBuf {
    fn drop(&mut self) {
        zero_bytes(&mut self.bytes);
    }
}

impl std::fmt::Debug for SecretBuf {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SecretBuf([REDACTED; {} bytes])", self.bytes.len())
    }
}

pub fn zero_bytes(buf: &mut [u8]) {
    for b in buf.iter_mut() {
        // SAFETY: `b` is a valid mutable reference to an initialized byte.
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
    compiler_fence(Ordering::SeqCst);
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    compiler_fence(Ordering::SeqCst);
    diff == 0
}

pub fn random_hex(num_bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; num_bytes];
    let mut f = File::open("/dev/urandom").map_err(|e| format!("open /dev/urandom: {e}"))?;
    f.read_exact(&mut buf)
        .map_err(|e| format!("read /dev/urandom: {e}"))?;
    let mut out = String::with_capacity(num_bytes * 2);
    for b in &buf {
        use std::fmt::Write;
        let _ = write!(&mut out, "{b:02x}");
    }
    zero_bytes(&mut buf);
    Ok(out)
}

pub const SECRET_KEYS: &[&str] = &[
    "password",
    "passphrase",
    "master_password",
    "new_password",
    "confirm_password",
    "everyday_password",
    "totp",
    "totp_seed",
    "secret",
    "token",
    "api_key",
    "key",
    "recovery_key",
    "proof",
    "code",
    "otp",
    "cvv",
    "cvc",
    "card_number",
    "pan",
    "pin",
    "private_key",
];

pub fn is_secret_key(key: &str) -> bool {
    let lower = key.trim().to_ascii_lowercase();
    if SECRET_KEYS.iter().any(|&k| k == lower) {
        return true;
    }
    lower.contains("password")
        || lower.contains("passphrase")
        || lower.contains("secret")
        || lower.contains("totp")
        || lower.ends_with("_token")
        || lower.ends_with("_key")
}

pub fn assert_no_secret_keys(value: &Value, path: &str) -> Result<(), String> {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                let child = format!("{path}.{k}");
                if is_secret_key(k) {
                    return Err(format!(
                        "Refused secret field `{child}` in tool arguments. Collect secrets exclusively via the masked interactive prompt."
                    ));
                }
                assert_no_secret_keys(v, &child)?;
            }
            Ok(())
        }
        Value::Array(items) => {
            for (i, item) in items.iter().enumerate() {
                assert_no_secret_keys(item, &format!("{path}[{i}]"))?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

pub fn redact_secrets(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut out = serde_json::Map::new();
            for (k, v) in map {
                if is_secret_key(k) {
                    out.insert(k.clone(), Value::String("[REDACTED]".to_string()));
                } else {
                    out.insert(k.clone(), redact_secrets(v));
                }
            }
            Value::Object(out)
        }
        Value::Array(items) => Value::Array(items.iter().map(redact_secrets).collect()),
        other => other.clone(),
    }
}

/// Unambiguous POSIX shell quoting for human inspection in the elevate review drawer.
pub fn format_shell_argv(argv: &[String]) -> String {
    argv.iter()
        .map(|arg| {
            if arg.is_empty() {
                return "''".to_string();
            }
            if arg.bytes().any(|b| b < 0x20 || b == 0x7f) {
                let mut escaped = String::with_capacity(arg.len() + 4);
                for ch in arg.chars() {
                    let code = ch as u32;
                    match ch {
                        '\\' => escaped.push_str("\\\\"),
                        '\'' => escaped.push_str("\\'"),
                        '\n' => escaped.push_str("\\n"),
                        '\r' => escaped.push_str("\\r"),
                        '\t' => escaped.push_str("\\t"),
                        _ if code < 0x20 || code == 0x7f => {
                            use std::fmt::Write;
                            let _ = write!(&mut escaped, "\\x{code:02x}");
                        }
                        _ => escaped.push(ch),
                    }
                }
                return format!("$'{escaped}'");
            }
            if arg.bytes().all(|b| {
                b.is_ascii_alphanumeric()
                    || matches!(b, b'_' | b'.' | b'/' | b':' | b'=' | b'+' | b',' | b'-')
            }) {
                return arg.clone();
            }
            format!("'{}'", arg.replace('\'', "'\\''"))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn secret_buf_zeroes_on_clear() {
        let mut s = SecretBuf::from_string("super-secret-value".to_string());
        assert_eq!(s.as_str(), "super-secret-value");
        s.clear();
        assert!(s.is_empty());
        assert_eq!(format!("{s:?}"), "SecretBuf([REDACTED; 0 bytes])");
    }

    #[test]
    fn assert_no_secret_keys_blocks_nested_secrets() {
        assert!(assert_no_secret_keys(&json!({"origin": "https://example.com", "step": "login"}), "$").is_ok());
        assert!(assert_no_secret_keys(&json!({"defaults": {"password": "x"}}), "$").is_err());
        assert!(assert_no_secret_keys(&json!({"totp_seed": "JBSWY3DPEHPK3PXP"}), "$").is_err());
        assert!(assert_no_secret_keys(&json!({"api_key": "abc"}), "$").is_err());
    }

    #[test]
    fn format_shell_argv_quotes_unambiguously() {
        assert_eq!(
            format_shell_argv(&["nixos-rebuild".into(), "switch".into(), "--flake".into(), ".#host".into()]),
            "nixos-rebuild switch --flake '.#host'"
        );
        assert_eq!(
            format_shell_argv(&["echo".into(), "hello\nworld".into()]),
            "echo $'hello\\nworld'"
        );
        assert_eq!(format_shell_argv(&["cmd".into(), "".into()]), "cmd ''");
    }
}
