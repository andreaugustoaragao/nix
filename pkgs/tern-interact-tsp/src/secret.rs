use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Write};
use std::os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::Path;
use std::sync::atomic::{compiler_fence, Ordering};

use serde_json::{Map, Value};

pub const MAX_SECRET_FILE_BYTES: usize = 64 * 1024;

pub const ALLOWED_SECRET_FILE_KEYS: &[&str] = &[
    "password",
    "everyday_password",
    "totp",
    "reauth_password",
    "private_key",
    "passphrase",
    "sudo_password",
];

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

pub fn validate_single_line_secret(buf: &SecretBuf, label: &str) -> Result<(), String> {
    if buf
        .as_bytes()
        .iter()
        .any(|&b| matches!(b, b'\r' | b'\n' | 0))
    {
        return Err(format!(
            "{label} must be a single line without embedded CR, LF, or NUL bytes."
        ));
    }
    Ok(())
}

pub fn read_secret_file(path: &str) -> Result<SecretBuf, String> {
    if path.chars().any(char::is_control) {
        return Err("Secret file path must not contain control characters.".to_string());
    }
    let p = Path::new(path);
    if !p.is_absolute() {
        return Err(
            "Secret file path must be an absolute path to a 0600 file (never pass a literal secret)."
                .to_string(),
        );
    }
    let meta = fs::symlink_metadata(p)
        .map_err(|e| format!("Failed to stat secret file {path}: {e}"))?;
    if meta.file_type().is_symlink() || !meta.is_file() {
        return Err(format!(
            "Secret file must be a regular non-symlink file: {path}"
        ));
    }
    let uid = unsafe { libc::getuid() };
    if meta.uid() != uid {
        return Err(format!(
            "Secret file must be owned by current uid {uid}: {path}"
        ));
    }
    if (meta.permissions().mode() & 0o077) != 0 {
        return Err(format!(
            "Secret file must not be group/world accessible (require 0600): {path}"
        ));
    }

    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(p)
        .map_err(|e| format!("Failed to open secret file {path}: {e}"))?;
    let fd_meta = file
        .metadata()
        .map_err(|e| format!("Failed to stat opened secret file {path}: {e}"))?;
    if !fd_meta.is_file()
        || fd_meta.uid() != uid
        || (fd_meta.permissions().mode() & 0o077) != 0
        || (meta.dev(), meta.ino()) != (fd_meta.dev(), fd_meta.ino())
    {
        return Err(format!(
            "Secret file failed ownership/permission verification: {path}"
        ));
    }
    if fd_meta.len() > MAX_SECRET_FILE_BYTES as u64 {
        return Err(format!(
            "Secret file exceeds maximum size of {MAX_SECRET_FILE_BYTES} bytes: {path}"
        ));
    }

    let mut buf = Vec::with_capacity((fd_meta.len() as usize).saturating_add(1));
    if let Err(e) = file
        .take((MAX_SECRET_FILE_BYTES + 1) as u64)
        .read_to_end(&mut buf)
    {
        zero_bytes(&mut buf);
        return Err(format!("Failed to read secret file {path}: {e}"));
    }
    if buf.len() > MAX_SECRET_FILE_BYTES {
        zero_bytes(&mut buf);
        return Err(format!(
            "Secret file exceeds maximum size of {MAX_SECRET_FILE_BYTES} bytes: {path}"
        ));
    }

    let mut end = buf.len();
    if end > 0 && buf[end - 1] == b'\n' {
        end -= 1;
        if end > 0 && buf[end - 1] == b'\r' {
            end -= 1;
        }
    }
    if end < buf.len() {
        zero_bytes(&mut buf[end..]);
        buf.truncate(end);
    }
    if buf.is_empty() {
        zero_bytes(&mut buf);
        return Err(format!("Secret file is empty: {path}"));
    }

    Ok(SecretBuf::from_bytes(buf))
}

pub fn extract_password_file_arg(args: &Value) -> Result<Option<String>, String> {
    match args.get("passwordFile") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => {
            if s.trim().is_empty() {
                Err("passwordFile must be a non-empty absolute path string.".to_string())
            } else if s.chars().any(char::is_control) {
                Err("passwordFile must not contain control characters.".to_string())
            } else if !Path::new(s).is_absolute() {
                Err(
                    "passwordFile must be an absolute path to a 0600 file (never pass a literal secret)."
                        .to_string(),
                )
            } else {
                Ok(Some(s.clone()))
            }
        }
        Some(_) => Err("passwordFile must be a string path.".to_string()),
    }
}

pub fn extract_secret_files_arg(args: &Value) -> Result<BTreeMap<String, String>, String> {
    let mut out = BTreeMap::new();
    match args.get("secretFiles") {
        None | Some(Value::Null) => Ok(out),
        Some(Value::Object(map)) => {
            for (k, v) in map {
                if !ALLOWED_SECRET_FILE_KEYS.contains(&k.as_str()) {
                    return Err(format!(
                        "Unsupported key `{k}` in secretFiles. Allowed keys: {}",
                        ALLOWED_SECRET_FILE_KEYS.join(", ")
                    ));
                }
                match v.as_str() {
                    Some(path) if !path.trim().is_empty() => {
                        if path.chars().any(char::is_control) {
                            return Err(format!(
                                "secretFiles.{k} must not contain control characters."
                            ));
                        }
                        if !Path::new(path).is_absolute() {
                            return Err(format!(
                                "secretFiles.{k} must be an absolute path to a 0600 file (never pass a literal secret)."
                            ));
                        }
                        out.insert(k.clone(), path.to_string());
                    }
                    _ => {
                        return Err(format!(
                            "secretFiles.{k} must be a non-empty string path."
                        ));
                    }
                }
            }
            Ok(out)
        }
        Some(_) => Err(
            "secretFiles must be an object mapping allowed secret field names to 0600 file paths."
                .to_string(),
        ),
    }
}

struct CountingWriter(usize);

impl Write for CountingWriter {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(buf.len());
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn json_escaped_str_len(s: &str) -> usize {
    let mut len = 2usize; // opening and closing quotes
    for b in s.bytes() {
        len = len.saturating_add(match b {
            b'"' | b'\\' | 0x08 | 0x0c | b'\n' | b'\r' | b'\t' => 2,
            0x00..=0x1f => 6,
            _ => 1,
        });
    }
    len
}

fn json_value_len(v: &Value, label: &str) -> Result<usize, String> {
    let mut cw = CountingWriter(0);
    serde_json::to_writer(&mut cw, v).map_err(|e| format!("measure `{label}`: {e}"))?;
    Ok(cw.0)
}

pub fn build_secret_json_payload(
    top_plain: &Map<String, Value>,
    top_secrets: &[(&str, &SecretBuf)],
    nested_fields: Option<(&Map<String, Value>, &[(&str, &SecretBuf)])>,
) -> Result<SecretBuf, String> {
    // Reject duplicate keys across top_plain, top_secrets, and "fields".
    if nested_fields.is_some() && top_plain.contains_key("fields") {
        return Err("Duplicate top-level key `fields` in secret JSON payload.".to_string());
    }
    let mut seen_top_secrets = BTreeSet::new();
    let mut top_secret_strs: Vec<(&str, &str)> = Vec::with_capacity(top_secrets.len());
    for &(k, secret) in top_secrets {
        if top_plain.contains_key(k) {
            return Err(format!(
                "Duplicate top-level key `{k}` in secret JSON payload."
            ));
        }
        if nested_fields.is_some() && k == "fields" {
            return Err("Duplicate top-level key `fields` in secret JSON payload.".to_string());
        }
        if !seen_top_secrets.insert(k) {
            return Err(format!(
                "Duplicate top-level secret key `{k}` in secret JSON payload."
            ));
        }
        let s = std::str::from_utf8(secret.as_bytes())
            .map_err(|_| format!("Secret `{k}` must contain valid UTF-8."))?;
        top_secret_strs.push((k, s));
    }

    let mut nested_secret_strs: Vec<(&str, &str)> = Vec::new();
    if let Some((plain_fields, secret_fields)) = nested_fields {
        let mut seen_nested_secrets = BTreeSet::new();
        nested_secret_strs.reserve(secret_fields.len());
        for &(k, secret) in secret_fields {
            if plain_fields.contains_key(k) {
                return Err(format!(
                    "Duplicate key `fields.{k}` in secret JSON payload."
                ));
            }
            if !seen_nested_secrets.insert(k) {
                return Err(format!(
                    "Duplicate secret key `fields.{k}` in secret JSON payload."
                ));
            }
            let s = std::str::from_utf8(secret.as_bytes())
                .map_err(|_| format!("Secret `fields.{k}` must contain valid UTF-8."))?;
            nested_secret_strs.push((k, s));
        }
    }

    // Pre-compute exact upper-bound byte capacity before writing any secret bytes,
    // preventing Vec reallocations that would leave unzeroed copies on the heap.
    let mut capacity: usize = 2; // `{}`
    for (k, v) in top_plain {
        capacity = capacity
            .saturating_add(1) // comma
            .saturating_add(json_escaped_str_len(k))
            .saturating_add(1) // colon
            .saturating_add(json_value_len(v, k)?);
    }
    for &(k, s) in &top_secret_strs {
        capacity = capacity
            .saturating_add(1)
            .saturating_add(json_escaped_str_len(k))
            .saturating_add(1)
            .saturating_add(json_escaped_str_len(s));
    }
    if let Some((plain_fields, _)) = nested_fields {
        capacity = capacity
            .saturating_add(1)
            .saturating_add(json_escaped_str_len("fields"))
            .saturating_add(1)
            .saturating_add(2); // `{}`
        for (k, v) in plain_fields {
            capacity = capacity
                .saturating_add(1)
                .saturating_add(json_escaped_str_len(k))
                .saturating_add(1)
                .saturating_add(json_value_len(v, &format!("fields.{k}"))?);
        }
        for &(k, s) in &nested_secret_strs {
            capacity = capacity
                .saturating_add(1)
                .saturating_add(json_escaped_str_len(k))
                .saturating_add(1)
                .saturating_add(json_escaped_str_len(s));
        }
    }
    capacity = capacity.saturating_add(16);

    let mut raw = Vec::with_capacity(capacity);
    let initial_cap = raw.capacity();
    raw.push(b'{');
    let mut first = true;

    let write_key = |buf: &mut Vec<u8>, first: &mut bool, key: &str| -> Result<(), String> {
        if !*first {
            buf.push(b',');
        }
        *first = false;
        serde_json::to_writer(&mut *buf, key).map_err(|e| format!("encode key `{key}`: {e}"))?;
        buf.push(b':');
        Ok(())
    };

    for (k, v) in top_plain {
        if let Err(e) = write_key(&mut raw, &mut first, k)
            .and_then(|_| serde_json::to_writer(&mut raw, v).map_err(|e| format!("encode `{k}`: {e}")))
        {
            zero_bytes(&mut raw);
            return Err(e);
        }
    }

    for &(k, s) in &top_secret_strs {
        if let Err(e) = write_key(&mut raw, &mut first, k)
            .and_then(|_| serde_json::to_writer(&mut raw, s).map_err(|e| format!("encode `{k}`: {e}")))
        {
            zero_bytes(&mut raw);
            return Err(e);
        }
    }

    if let Some((plain_fields, _)) = nested_fields {
        if let Err(e) = write_key(&mut raw, &mut first, "fields") {
            zero_bytes(&mut raw);
            return Err(e);
        }
        raw.push(b'{');
        let mut f_first = true;
        for (k, v) in plain_fields {
            if let Err(e) = write_key(&mut raw, &mut f_first, k).and_then(|_| {
                serde_json::to_writer(&mut raw, v).map_err(|e| format!("encode `fields.{k}`: {e}"))
            }) {
                zero_bytes(&mut raw);
                return Err(e);
            }
        }
        for &(k, s) in &nested_secret_strs {
            if let Err(e) = write_key(&mut raw, &mut f_first, k).and_then(|_| {
                serde_json::to_writer(&mut raw, s).map_err(|e| format!("encode `fields.{k}`: {e}"))
            }) {
                zero_bytes(&mut raw);
                return Err(e);
            }
        }
        raw.push(b'}');
    }

    raw.push(b'}');
    debug_assert_eq!(
        raw.capacity(),
        initial_cap,
        "build_secret_json_payload unexpectedly reallocated secret buffer"
    );
    Ok(SecretBuf::from_bytes(raw))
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
    "seed",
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
    if matches!(lower.as_str(), "host_key" | "postal_code" | "password_totp") {
        return false;
    }
    if SECRET_KEYS.iter().any(|&k| k == lower) {
        return true;
    }
    lower.contains("password")
        || lower.contains("passphrase")
        || lower.contains("secret")
        || lower.contains("totp")
        || lower.ends_with("_token")
        || lower.ends_with("_key")
        || lower.ends_with("_code")
        || lower.ends_with("_proof")
        || lower.ends_with("_seed")
        || lower.ends_with("_otp")
        || lower.ends_with("_pin")
}

pub fn assert_no_secret_keys(value: &Value, path: &str) -> Result<(), String> {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                let child = format!("{path}.{k}");
                if is_secret_key(k) {
                    return Err(format!(
                        "Refused secret field `{child}` in tool arguments. Collect secrets exclusively via the masked interactive prompt or a 0600 secret file."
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

pub fn assert_no_secret_keys_except_top_level(
    value: &Value,
    path: &str,
    allowed_top_level: &[&str],
) -> Result<(), String> {
    match value {
        Value::Object(map) => {
            for (k, v) in map {
                if allowed_top_level.contains(&k.as_str()) {
                    continue;
                }
                let child = format!("{path}.{k}");
                if is_secret_key(k) {
                    return Err(format!(
                        "Refused secret field `{child}` in tool arguments. Collect secrets exclusively via the masked interactive prompt or a 0600 secret file."
                    ));
                }
                assert_no_secret_keys(v, &child)?;
            }
            Ok(())
        }
        other => assert_no_secret_keys(other, path),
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

    fn make_temp_dir(label: &str) -> std::path::PathBuf {
        let suffix = random_hex(8).unwrap();
        let dir = std::env::temp_dir().join(format!("tern-secret-test-{label}-{suffix}"));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    fn write_file_with_mode(path: &Path, content: &[u8], mode: u32) {
        fs::write(path, content).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).unwrap();
    }

    #[test]
    fn read_secret_file_accepts_valid_0600_lf_and_crlf() {
        let dir = make_temp_dir("valid");
        let lf = dir.join("pw-lf");
        let crlf = dir.join("pw-crlf");
        let raw = dir.join("pw-raw");
        let exact_max = dir.join("pw-64k");

        write_file_with_mode(&lf, b"hunter2\n", 0o600);
        write_file_with_mode(&crlf, b"hunter2\r\n", 0o600);
        write_file_with_mode(&raw, b"hunter2", 0o600);
        write_file_with_mode(&exact_max, &vec![b'a'; MAX_SECRET_FILE_BYTES], 0o600);

        assert_eq!(
            read_secret_file(lf.to_str().unwrap()).unwrap().as_str(),
            "hunter2"
        );
        assert_eq!(
            read_secret_file(crlf.to_str().unwrap()).unwrap().as_str(),
            "hunter2"
        );
        assert_eq!(
            read_secret_file(raw.to_str().unwrap()).unwrap().as_str(),
            "hunter2"
        );
        assert_eq!(
            read_secret_file(exact_max.to_str().unwrap())
                .unwrap()
                .as_bytes()
                .len(),
            MAX_SECRET_FILE_BYTES
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_secret_file_rejects_relative_and_control_paths_without_echoing_input() {
        let fake_secret = "super-secret-passphrase-123";
        let err = read_secret_file(fake_secret).unwrap_err();
        assert!(err.contains("absolute"), "unexpected err: {err}");
        assert!(
            !err.contains(fake_secret),
            "error must never echo non-absolute path/secret: {err}"
        );

        let ctrl_secret = "/tmp/my-secret\nleaked";
        let err = read_secret_file(ctrl_secret).unwrap_err();
        assert!(err.contains("control"), "unexpected err: {err}");
        assert!(
            !err.contains("leaked"),
            "error must never echo control-char path: {err}"
        );

        let arg_err =
            extract_password_file_arg(&json!({ "passwordFile": fake_secret })).unwrap_err();
        assert!(arg_err.contains("absolute"), "unexpected err: {arg_err}");
        assert!(
            !arg_err.contains(fake_secret),
            "passwordFile error echoed input: {arg_err}"
        );

        let sf_err = extract_secret_files_arg(&json!({
            "secretFiles": { "password": fake_secret }
        }))
        .unwrap_err();
        assert!(sf_err.contains("absolute"), "unexpected err: {sf_err}");
        assert!(
            !sf_err.contains(fake_secret),
            "secretFiles error echoed input: {sf_err}"
        );

        let sf_ctrl_err = extract_secret_files_arg(&json!({
            "secretFiles": { "password": ctrl_secret }
        }))
        .unwrap_err();
        assert!(sf_ctrl_err.contains("control"), "unexpected err: {sf_ctrl_err}");
        assert!(
            !sf_ctrl_err.contains("leaked"),
            "secretFiles control error echoed input: {sf_ctrl_err}"
        );
    }

    #[test]
    fn validate_single_line_secret_rejects_cr_lf_and_nul() {
        assert!(validate_single_line_secret(&SecretBuf::from_string("hunter2".into()), "pw").is_ok());
        assert!(
            validate_single_line_secret(&SecretBuf::from_string("a\nb".into()), "pw").is_err()
        );
        assert!(
            validate_single_line_secret(&SecretBuf::from_string("a\rb".into()), "pw").is_err()
        );
        assert!(
            validate_single_line_secret(&SecretBuf::from_bytes(b"a\0b".to_vec()), "pw").is_err()
        );
    }

    #[test]
    fn is_secret_key_catches_new_keys_and_preserves_exemptions() {
        for secret in [
            "seed",
            "verification_code",
            "auth_proof",
            "recovery_seed",
            "sms_otp",
            "card_pin",
            "api_key",
            "private_key",
            "passwordFile",
        ] {
            assert!(is_secret_key(secret), "expected `{secret}` to be secret");
        }
        for exempt in ["host_key", "postal_code", "password_totp"] {
            assert!(!is_secret_key(exempt), "expected `{exempt}` to be exempt");
        }
    }

    #[test]
    fn build_secret_json_payload_rejects_duplicate_keys_and_handles_large_secrets() {
        let mut top_plain = Map::new();
        top_plain.insert("password".into(), json!("plain"));
        let pw = SecretBuf::from_string("s3cr3t".into());
        assert!(build_secret_json_payload(&top_plain, &[("password", &pw)], None).is_err());

        let mut top_with_fields = Map::new();
        top_with_fields.insert("fields".into(), json!({}));
        let empty = Map::new();
        assert!(build_secret_json_payload(&top_with_fields, &[], Some((&empty, &[]))).is_err());

        assert!(build_secret_json_payload(&empty, &[("fields", &pw)], Some((&empty, &[]))).is_err());
        assert!(build_secret_json_payload(&empty, &[("password", &pw), ("password", &pw)], None).is_err());

        let mut plain_fields = Map::new();
        plain_fields.insert("password".into(), json!("dup"));
        assert!(
            build_secret_json_payload(&empty, &[], Some((&plain_fields, &[("password", &pw)])))
                .is_err()
        );
        assert!(
            build_secret_json_payload(
                &empty,
                &[],
                Some((&empty, &[("password", &pw), ("password", &pw)]))
            )
            .is_err()
        );

        // Large secret with control characters exercises exact capacity pre-computation
        let big = SecretBuf::from_string("line1\n\"quoted\"\\\x01".repeat(200));
        let buf = build_secret_json_payload(&empty, &[("password", &big)], None).unwrap();
        let parsed: Value = serde_json::from_slice(buf.as_bytes()).unwrap();
        assert_eq!(parsed["password"], json!(big.as_str()));
    }

    #[test]
    fn read_secret_file_rejects_symlink() {
        let dir = make_temp_dir("symlink");
        let target = dir.join("target");
        let link = dir.join("link");
        write_file_with_mode(&target, b"secret\n", 0o600);
        std::os::unix::fs::symlink(&target, &link).unwrap();

        let err = read_secret_file(link.to_str().unwrap()).unwrap_err();
        assert!(err.contains("non-symlink"), "unexpected err: {err}");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_secret_file_rejects_group_or_world_modes() {
        let dir = make_temp_dir("modes");
        for (name, mode) in [("m644", 0o644), ("m640", 0o640), ("m604", 0o604)] {
            let p = dir.join(name);
            write_file_with_mode(&p, b"secret\n", mode);
            let err = read_secret_file(p.to_str().unwrap()).unwrap_err();
            assert!(
                err.contains("0600"),
                "expected 0600 rejection for mode {mode:o}, got: {err}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_secret_file_rejects_empty_and_newline_only() {
        let dir = make_temp_dir("empty");
        for (name, data) in [("empty", &b""[..]), ("lf", &b"\n"[..]), ("crlf", &b"\r\n"[..])] {
            let p = dir.join(name);
            write_file_with_mode(&p, data, 0o600);
            let err = read_secret_file(p.to_str().unwrap()).unwrap_err();
            assert!(
                err.contains("empty"),
                "expected empty rejection for {name}, got: {err}"
            );
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_secret_file_rejects_oversized_file() {
        let dir = make_temp_dir("oversize");
        let p = dir.join("big");
        write_file_with_mode(&p, &vec![b'x'; MAX_SECRET_FILE_BYTES + 1], 0o600);
        let err = read_secret_file(p.to_str().unwrap()).unwrap_err();
        assert!(err.contains("maximum size"), "unexpected err: {err}");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn secret_files_validation_and_exemptions_work() {
        let valid = json!({
            "secretFiles": {
                "password": "/run/user/1000/pw",
                "totp": "/run/user/1000/totp"
            }
        });
        let map = extract_secret_files_arg(&valid).unwrap();
        assert_eq!(map.get("password").map(String::as_str), Some("/run/user/1000/pw"));
        assert_eq!(map.get("totp").map(String::as_str), Some("/run/user/1000/totp"));

        let bad_key = json!({ "secretFiles": { "api_key": "/run/user/1000/k" } });
        assert!(extract_secret_files_arg(&bad_key).is_err());

        let bad_val = json!({ "secretFiles": { "password": 123 } });
        assert!(extract_secret_files_arg(&bad_val).is_err());

        let empty_val = json!({ "secretFiles": { "password": "   " } });
        assert!(extract_secret_files_arg(&empty_val).is_err());

        // host_key is allowed as a non-secret SSH metadata field
        assert!(!is_secret_key("host_key"));
        assert!(is_secret_key("api_key"));
        assert!(is_secret_key("private_key"));
        assert!(is_secret_key("passwordFile"));

        assert!(assert_no_secret_keys_except_top_level(
            &json!({"argv": ["id"], "passwordFile": "/tmp/pw"}),
            "elevate",
            &["passwordFile"]
        )
        .is_ok());
        assert!(assert_no_secret_keys_except_top_level(
            &json!({"argv": ["id"], "password": "leak", "passwordFile": "/tmp/pw"}),
            "elevate",
            &["passwordFile"]
        )
        .is_err());
    }

    #[test]
    fn build_secret_json_payload_serializes_nested_fields_and_escapes_secrets() {
        let mut top_plain = Map::new();
        top_plain.insert("kind".into(), json!("ssh"));
        top_plain.insert("alias".into(), json!("firewall"));
        top_plain.insert("origins".into(), json!(["ssh://root@10.0.0.1:22"]));

        let mut plain_fields = Map::new();
        plain_fields.insert("username".into(), json!("root"));
        plain_fields.insert("host_key".into(), json!("SHA256:abc123"));

        let reauth = SecretBuf::from_string("re\"auth\\pw".into());
        let pw = SecretBuf::from_string("s3cr\"et\nline".into());
        let key = SecretBuf::from_string("-----BEGIN KEY-----\nabc\n-----END KEY-----".into());

        let buf = build_secret_json_payload(
            &top_plain,
            &[("reauth_password", &reauth)],
            Some((&plain_fields, &[("password", &pw), ("private_key", &key)])),
        )
        .unwrap();
        let parsed: Value = serde_json::from_slice(buf.as_bytes()).unwrap();
        assert_eq!(parsed["kind"], json!("ssh"));
        assert_eq!(parsed["alias"], json!("firewall"));
        assert_eq!(parsed["origins"], json!(["ssh://root@10.0.0.1:22"]));
        assert_eq!(parsed["reauth_password"], json!("re\"auth\\pw"));
        assert_eq!(parsed["fields"]["username"], json!("root"));
        assert_eq!(parsed["fields"]["host_key"], json!("SHA256:abc123"));
        assert_eq!(parsed["fields"]["password"], json!("s3cr\"et\nline"));
        assert_eq!(
            parsed["fields"]["private_key"],
            json!("-----BEGIN KEY-----\nabc\n-----END KEY-----")
        );
    }
}
