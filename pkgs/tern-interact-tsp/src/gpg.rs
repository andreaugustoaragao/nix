use std::io::Write;
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

use crate::secret::SecretBuf;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigningKeyInfo {
    pub key_id: String,
    pub fingerprint: String,
    pub uid: String,
    pub signing_grip: String,
    pub keygrips: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GpgUnlockResult {
    pub ok: bool,
    pub bad_passphrase: bool,
    pub error: Option<String>,
}

pub fn parse_secret_keys_output(stdout: &str) -> Vec<SigningKeyInfo> {
    let mut keys = Vec::new();
    let mut current: Option<SigningKeyInfo> = None;
    let mut in_primary = false;

    for line in stdout.lines() {
        let fields: Vec<&str> = line.split(':').collect();
        let rec = fields.first().copied().unwrap_or("");
        if rec == "sec" {
            if let Some(k) = current.take() {
                keys.push(k);
            }
            current = Some(SigningKeyInfo {
                key_id: fields.get(4).copied().unwrap_or("").to_string(),
                fingerprint: String::new(),
                uid: String::new(),
                signing_grip: String::new(),
                keygrips: Vec::new(),
            });
            in_primary = true;
        } else if rec == "ssb" {
            in_primary = false;
        } else if let Some(cur) = &mut current {
            if rec == "fpr" && in_primary && cur.fingerprint.is_empty() {
                cur.fingerprint = fields.get(9).copied().unwrap_or("").to_string();
            } else if rec == "uid"
                && cur.uid.is_empty()
                && !matches!(fields.get(1).copied(), Some("r") | Some("e"))
            {
                cur.uid = fields.get(9).copied().unwrap_or("").to_string();
            } else if rec == "grp" {
                let grip = fields.get(9).copied().unwrap_or("");
                if !grip.is_empty() {
                    cur.keygrips.push(grip.to_string());
                    if in_primary && cur.signing_grip.is_empty() {
                        cur.signing_grip = grip.to_string();
                    }
                }
            }
        }
    }
    if let Some(k) = current {
        keys.push(k);
    }
    keys.into_iter()
        .filter(|k| !k.key_id.is_empty() && !k.signing_grip.is_empty())
        .collect()
}

pub fn resolve_signing_key(cwd: &str, explicit_key: Option<&str>) -> Result<SigningKeyInfo, String> {
    let mut query = explicit_key.unwrap_or("").trim().to_string();
    if query.starts_with('-') {
        return Err("Invalid GPG signing key identifier: must not start with '-'.".to_string());
    }
    if query.is_empty() {
        if let Ok(out) = Command::new("git")
            .args(["-C", cwd, "config", "--get", "user.signingkey"])
            .stdin(Stdio::null())
            .output()
        {
            if out.status.success() {
                query = String::from_utf8_lossy(&out.stdout).trim().to_string();
            }
        }
    }
    if query.starts_with('-') {
        return Err("Invalid GPG signing key identifier: must not start with '-'.".to_string());
    }

    let mut args = vec!["--list-secret-keys", "--with-colons", "--with-keygrip"];
    if !query.is_empty() {
        args.push("--");
        args.push(&query);
    }
    let out = Command::new("gpg")
        .args(&args)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("spawn gpg: {e}"))?;

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if query.is_empty() {
            format!("Could not list GPG secret keys: {stderr}")
        } else {
            format!("Could not resolve GPG secret key \"{query}\": {stderr}")
        });
    }

    let parsed = parse_secret_keys_output(&String::from_utf8_lossy(&out.stdout));
    parsed.into_iter().next().ok_or_else(|| {
        if query.is_empty() {
            "No secret GPG keys found in keyring.".to_string()
        } else {
            format!("No secret GPG key found for \"{query}\".")
        }
    })
}

pub fn is_key_unlocked(signing_grip: &str) -> bool {
    let Ok(out) = Command::new("gpg-connect-agent")
        .args([&format!("keyinfo {signing_grip}"), "/bye"])
        .stdin(Stdio::null())
        .output()
    else {
        return false;
    };
    if !out.status.success() {
        return false;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    for line in stdout.lines() {
        if !line.starts_with("S KEYINFO ") {
            continue;
        }
        let parts: Vec<&str> = line.split_whitespace().collect();
        if parts.get(2).copied() == Some(signing_grip) && parts.get(6).copied() == Some("1") {
            return true;
        }
    }
    false
}

pub fn unlock_gpg_key(key_id: &str, password: &mut SecretBuf) -> GpgUnlockResult {
    let key_id = key_id.trim();
    if key_id.is_empty() || key_id.starts_with('-') {
        password.clear();
        return GpgUnlockResult {
            ok: false,
            bad_passphrase: false,
            error: Some(
                "Invalid GPG key ID: must be non-empty and must not start with '-'.".to_string(),
            ),
        };
    }
    if password.is_empty() {
        return GpgUnlockResult {
            ok: false,
            bad_passphrase: true,
            error: Some("Passphrase must not be empty".to_string()),
        };
    }

    let mut child = match Command::new("gpg")
        .args([
            "--batch",
            "--yes",
            "--pinentry-mode",
            "loopback",
            "--passphrase-fd",
            "0",
            "-u",
            key_id,
            "--detach-sign",
            "--output",
            "/dev/null",
            "/dev/null",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            password.clear();
            return GpgUnlockResult {
                ok: false,
                bad_passphrase: false,
                error: Some(format!("spawn gpg: {e}")),
            };
        }
    };

    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(password.as_bytes());
        let _ = stdin.write_all(b"\n");
    }
    password.clear();

    let out = match child.wait_with_output() {
        Ok(o) => o,
        Err(e) => {
            return GpgUnlockResult {
                ok: false,
                bad_passphrase: false,
                error: Some(format!("wait gpg: {e}")),
            };
        }
    };

    if out.status.success() {
        return GpgUnlockResult {
            ok: true,
            bad_passphrase: false,
            error: None,
        };
    }
    let err = String::from_utf8_lossy(&out.stderr).trim().to_string();
    let lower = err.to_ascii_lowercase();
    let bad = lower.contains("bad passphrase")
        || lower.contains("decryption failed")
        || lower.contains("invalid passphrase")
        || lower.contains("wrong passphrase");
    GpgUnlockResult {
        ok: false,
        bad_passphrase: bad,
        error: Some(if err.is_empty() {
            format!("gpg exited with {}", out.status)
        } else {
            err
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_secret_keys_extracts_primary_grip_and_uid() {
        let sample = "\
sec:u:255:22:ABCDEF0123456789:1700000000:::u:::scESC:::+:::ed25519:::0:
fpr:::::::::111122223333444455556666777788889999AAAA:
grp:::::::::GRIP111122223333444455556666777788889999:
uid:u::::1700000000::HASH::Test User <test@example.com>::::::::::0:
ssb:u:255:18:1234567890ABCDEF:1700000000::::::e:::+:::cv25519::
grp:::::::::SUBGRIP000000000000000000000000000000000:
";
        let keys = parse_secret_keys_output(sample);
        assert_eq!(keys.len(), 1);
        assert_eq!(keys[0].key_id, "ABCDEF0123456789");
        assert_eq!(keys[0].signing_grip, "GRIP111122223333444455556666777788889999");
        assert_eq!(keys[0].uid, "Test User <test@example.com>");
        assert_eq!(keys[0].keygrips.len(), 2);
    }

    #[test]
    fn rejects_leading_dash_and_empty_key_ids() {
        let err = resolve_signing_key("/tmp", Some("--export-secret-keys")).unwrap_err();
        assert!(err.contains("must not start with '-'"), "unexpected err: {err}");

        let mut pw = SecretBuf::from_string("passphrase".into());
        let res = unlock_gpg_key("--options=/tmp/evil", &mut pw);
        assert!(!res.ok);
        assert!(pw.is_empty(), "password buffer must be cleared on invalid key_id");
        assert!(
            res.error
                .as_deref()
                .unwrap_or("")
                .contains("must not start with '-'")
        );

        let mut pw2 = SecretBuf::from_string("passphrase".into());
        let res2 = unlock_gpg_key("   ", &mut pw2);
        assert!(!res2.ok);
        assert!(pw2.is_empty(), "password buffer must be cleared on empty key_id");
    }
}
