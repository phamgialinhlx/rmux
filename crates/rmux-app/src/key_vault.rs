//! End-to-end-encrypted SSH-key sync between the operator's Macs.
//!
//! The operator reaches the same servers from a laptop and a Mac-mini, so the
//! per-host keys rmux makes (`~/.ssh/rmux_<host>_ed25519`) need to exist on both.
//! They are **private keys**, so they must never cross the hub in the clear — the
//! hub is a box other people have accounts on, with backups. So the bundle is
//! encrypted *on the Mac* with a passphrase only the operator knows, and only the
//! ciphertext is written to the hub (`<data dir>/vault.json`). The second Mac
//! downloads the ciphertext and decrypts it locally with the same passphrase.
//! The hub — and this program, and anyone reading the disk — sees only
//! ciphertext; the passphrase is never stored and never leaves the Mac.
//!
//! Crypto, kept deliberately small and on vetted primitives (`ring`, already in
//! the tree): **PBKDF2-HMAC-SHA256** (600k iterations) turns the passphrase into
//! a 256-bit key, and **AES-256-GCM** seals the bundle (authenticated, so a
//! wrong passphrase or a tampered vault fails to open rather than yielding
//! garbage). Salt and nonce are random per push and stored beside the ciphertext.
//!
//! Scope is the `rmux_*` keys only — never the operator's own `id_ed25519` or
//! anything else in `~/.ssh`. Those are not rmux's to move, and overwriting a
//! machine's primary key from another machine is exactly the surprise this must
//! not cause.

use std::num::NonZeroU32;

use base64::Engine as _;
use ring::aead::{Aad, LessSafeKey, Nonce, UnboundKey, AES_256_GCM, NONCE_LEN};
use ring::pbkdf2;
use ring::rand::{SecureRandom, SystemRandom};
use serde::{Deserialize, Serialize};

use crate::registry::{Registry, Web};
use crate::services::resolved;
use crate::target::TargetRef;

/// PBKDF2 rounds. High enough to make a passphrase guess expensive, cheap enough
/// that unlocking the vault is instant on a laptop.
const ITERATIONS: u32 = 600_000;
const SALT_LEN: usize = 16;
/// The vault file on the hub. Not a `sync.*.json`, so the sync merge never reads it.
const VAULT_FILE: &str = "vault.json";

fn b64(bytes: &[u8]) -> String {
    base64::engine::general_purpose::STANDARD.encode(bytes)
}
fn unb64(s: &str) -> Result<Vec<u8>, String> {
    base64::engine::general_purpose::STANDARD.decode(s.trim()).map_err(|e| format!("bad base64: {e}"))
}

/// The on-disk (and on-hub) encrypted blob. Everything here is safe to store in
/// the clear: the ciphertext is authenticated, and salt/nonce are not secrets.
#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Vault {
    pub version: u32,
    pub kdf: String,
    pub iterations: u32,
    pub salt: String,
    pub nonce: String,
    pub ciphertext: String,
}

fn derive_key(passphrase: &str, salt: &[u8], iterations: u32) -> Result<[u8; 32], String> {
    let iters = NonZeroU32::new(iterations).ok_or("iterations must be non-zero")?;
    let mut key = [0u8; 32];
    pbkdf2::derive(pbkdf2::PBKDF2_HMAC_SHA256, iters, salt, passphrase.as_bytes(), &mut key);
    Ok(key)
}

/// Encrypt `plaintext` under `passphrase`. Fresh random salt and nonce each call.
pub fn encrypt(passphrase: &str, plaintext: &[u8]) -> Result<Vault, String> {
    if passphrase.is_empty() {
        return Err("a passphrase is required".into());
    }
    let rng = SystemRandom::new();
    let mut salt = [0u8; SALT_LEN];
    rng.fill(&mut salt).map_err(|_| "could not generate a salt")?;
    let mut nonce_bytes = [0u8; NONCE_LEN];
    rng.fill(&mut nonce_bytes).map_err(|_| "could not generate a nonce")?;

    let key = derive_key(passphrase, &salt, ITERATIONS)?;
    let unbound = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| "bad key length")?;
    let sealing = LessSafeKey::new(unbound);
    let mut in_out = plaintext.to_vec();
    sealing
        .seal_in_place_append_tag(Nonce::assume_unique_for_key(nonce_bytes), Aad::empty(), &mut in_out)
        .map_err(|_| "encryption failed")?;

    Ok(Vault {
        version: 1,
        kdf: "pbkdf2-hmac-sha256".into(),
        iterations: ITERATIONS,
        salt: b64(&salt),
        nonce: b64(&nonce_bytes),
        ciphertext: b64(&in_out),
    })
}

/// Decrypt a [`Vault`] under `passphrase`. A wrong passphrase (or a tampered
/// vault) fails the GCM tag and returns an error rather than garbage.
pub fn decrypt(passphrase: &str, vault: &Vault) -> Result<Vec<u8>, String> {
    if vault.version != 1 || vault.kdf != "pbkdf2-hmac-sha256" {
        return Err(format!("unsupported vault (version {}, kdf {})", vault.version, vault.kdf));
    }
    let salt = unb64(&vault.salt)?;
    let nonce_bytes = unb64(&vault.nonce)?;
    if nonce_bytes.len() != NONCE_LEN {
        return Err("vault nonce has the wrong length".into());
    }
    let key = derive_key(passphrase, &salt, vault.iterations)?;
    let unbound = UnboundKey::new(&AES_256_GCM, &key).map_err(|_| "bad key length")?;
    let opening = LessSafeKey::new(unbound);
    let mut in_out = unb64(&vault.ciphertext)?;
    let nonce = Nonce::try_assume_unique_for_key(&nonce_bytes).map_err(|_| "bad nonce")?;
    let plain = opening
        .open_in_place(nonce, Aad::empty(), &mut in_out)
        .map_err(|_| "wrong passphrase, or the vault is corrupt".to_string())?;
    Ok(plain.to_vec())
}

// ── the key bundle ───────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct KeyFile {
    pub name: String,
    /// Unix mode bits (e.g. `0o600`). Advisory on Windows.
    pub mode: u32,
    pub b64: String,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Bundle {
    pub version: u32,
    pub files: Vec<KeyFile>,
}

/// Only rmux's own per-host keys travel — never `id_ed25519` or anything else.
/// Reused for *writing* too, so a tampered bundle cannot drop a file with an
/// arbitrary name into `~/.ssh`.
pub fn is_rmux_key(name: &str) -> bool {
    !name.contains('/')
        && !name.contains('\\')
        && !name.contains("..")
        && name.starts_with("rmux_")
        && (name.ends_with("_ed25519") || name.ends_with("_ed25519.pub"))
}

fn ssh_dir() -> Result<std::path::PathBuf, String> {
    Ok(dirs::home_dir().ok_or("no home directory")?.join(".ssh"))
}

/// Read this Mac's `rmux_*` keys into a bundle.
pub fn collect_keys() -> Result<Bundle, String> {
    let dir = ssh_dir()?;
    let mut files = Vec::new();
    let rd = match std::fs::read_dir(&dir) {
        Ok(rd) => rd,
        Err(_) => return Ok(Bundle { version: 1, files }), // no ~/.ssh yet: nothing to push
    };
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().into_owned();
        if !is_rmux_key(&name) {
            continue;
        }
        let Ok(meta) = entry.metadata() else { continue };
        if !meta.is_file() {
            continue;
        }
        let Ok(bytes) = std::fs::read(entry.path()) else { continue };
        files.push(KeyFile { name, mode: mode_of(&meta), b64: b64(&bytes) });
    }
    files.sort_by(|a, b| a.name.cmp(&b.name));
    Ok(Bundle { version: 1, files })
}

/// Write a bundle's keys into this Mac's `~/.ssh`, each with its mode. Returns
/// the names actually installed. Refuses any name that is not an `rmux_*` key, so
/// a bundle (even a forged one that somehow decrypted) can only land rmux keys.
pub fn install_keys(bundle: &Bundle) -> Result<Vec<String>, String> {
    let dir = ssh_dir()?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("creating ~/.ssh: {e}"))?;
    harden_dir(&dir);
    let mut installed = Vec::new();
    for f in &bundle.files {
        if !is_rmux_key(&f.name) {
            continue; // never write a file outside the rmux key set
        }
        let bytes = unb64(&f.b64)?;
        let path = dir.join(&f.name);
        write_with_mode(&path, &bytes, f.name.ends_with(".pub"), f.mode)
            .map_err(|e| format!("writing {}: {e}", f.name))?;
        installed.push(f.name.clone());
    }
    installed.sort();
    Ok(installed)
}

#[cfg(unix)]
fn mode_of(meta: &std::fs::Metadata) -> u32 {
    use std::os::unix::fs::PermissionsExt as _;
    meta.permissions().mode() & 0o777
}
#[cfg(not(unix))]
fn mode_of(_meta: &std::fs::Metadata) -> u32 {
    0o600
}

#[cfg(unix)]
fn harden_dir(dir: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
}
#[cfg(not(unix))]
fn harden_dir(_dir: &std::path::Path) {}

/// Write `bytes` to `path`, clamping a private key to `0600` and a public key to
/// `0644` regardless of what the bundle claimed — a private key must never land
/// world-readable, and `ssh` refuses an over-permissive key anyway.
#[cfg(unix)]
fn write_with_mode(path: &std::path::Path, bytes: &[u8], is_pub: bool, _claimed: u32) -> std::io::Result<()> {
    use std::io::Write as _;
    use std::os::unix::fs::{OpenOptionsExt as _, PermissionsExt as _};
    let mode = if is_pub { 0o644 } else { 0o600 };
    let mut f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(mode).open(path)?;
    f.write_all(bytes)?;
    // `create` keeps the old mode if the file already existed; enforce it.
    std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode))?;
    Ok(())
}
#[cfg(not(unix))]
fn write_with_mode(path: &std::path::Path, bytes: &[u8], _is_pub: bool, _claimed: u32) -> std::io::Result<()> {
    std::fs::write(path, bytes)
}

// ── IPC ──────────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultArgs {
    pub target: TargetRef,
    pub passphrase: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PushResult {
    pub count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PullResult {
    pub installed: Vec<String>,
}

/// Encrypt this Mac's `rmux_*` keys and write the ciphertext to the hub.
pub async fn key_vault_push(target: TargetRef, passphrase: String) -> Result<PushResult, String> {
    let bundle = collect_keys()?;
    let count = bundle.files.len();
    if count == 0 {
        return Err("this Mac has no rmux_* keys to sync yet".into());
    }
    let plaintext = serde_json::to_vec(&bundle).map_err(|e| e.to_string())?;
    let vault = encrypt(&passphrase, &plaintext)?;
    let bytes = serde_json::to_vec(&vault).map_err(|e| e.to_string())?;
    let t = resolved(&target).await?;
    crate::web_sync::write_data_file(t.as_ref(), VAULT_FILE, &bytes).await?;
    Ok(PushResult { count })
}

/// Download the hub's vault, decrypt it with `passphrase`, and install the keys
/// into this Mac's `~/.ssh`.
pub async fn key_vault_pull(target: TargetRef, passphrase: String) -> Result<PullResult, String> {
    let t = resolved(&target).await?;
    let raw = crate::web_sync::read_data_file(t.as_ref(), VAULT_FILE).await?;
    let raw = raw.ok_or("no key vault on the host yet — push from your other Mac first")?;
    let vault: Vault = serde_json::from_slice(&raw).map_err(|e| format!("the vault is not valid JSON: {e}"))?;
    let plaintext = decrypt(&passphrase, &vault)?;
    let bundle: Bundle = serde_json::from_slice(&plaintext).map_err(|e| format!("the decrypted vault is not a key bundle: {e}"))?;
    let installed = install_keys(&bundle)?;
    Ok(PullResult { installed })
}

pub fn register(r: &mut Registry) {
    // Desktop only: they read and write private keys in this machine's `~/.ssh`.
    r.add("key_vault_push", Web::No, |_, a: VaultArgs| key_vault_push(a.target, a.passphrase));
    r.add("key_vault_pull", Web::No, |_, a: VaultArgs| key_vault_pull(a.target, a.passphrase));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trip_recovers_the_plaintext() {
        let v = encrypt("correct horse", b"secret key bytes").unwrap();
        assert_eq!(decrypt("correct horse", &v).unwrap(), b"secret key bytes");
    }

    #[test]
    fn a_wrong_passphrase_fails_to_open() {
        let v = encrypt("right", b"data").unwrap();
        assert!(decrypt("wrong", &v).is_err());
    }

    #[test]
    fn a_tampered_ciphertext_fails_to_open() {
        let mut v = encrypt("p", b"data").unwrap();
        // Flip a byte of the ciphertext: the GCM tag must reject it.
        let mut ct = unb64(&v.ciphertext).unwrap();
        ct[0] ^= 0x01;
        v.ciphertext = b64(&ct);
        assert!(decrypt("p", &v).is_err());
    }

    #[test]
    fn salt_and_nonce_are_fresh_each_time() {
        let a = encrypt("p", b"x").unwrap();
        let b = encrypt("p", b"x").unwrap();
        assert_ne!(a.salt, b.salt);
        assert_ne!(a.nonce, b.nonce);
        assert_ne!(a.ciphertext, b.ciphertext);
    }

    #[test]
    fn only_rmux_keys_are_accepted() {
        assert!(is_rmux_key("rmux_yitec_192.168.10.107_ed25519"));
        assert!(is_rmux_key("rmux_root_1.2.3.4_ed25519.pub"));
        assert!(!is_rmux_key("id_ed25519")); // the operator's own key
        assert!(!is_rmux_key("rmux_x_ed25519_trash"));
        assert!(!is_rmux_key("../rmux_evil_ed25519"));
        assert!(!is_rmux_key("rmux_a/b_ed25519"));
    }

    #[test]
    fn bundle_serialises_round_trip() {
        let bundle = Bundle {
            version: 1,
            files: vec![KeyFile { name: "rmux_a_ed25519".into(), mode: 0o600, b64: b64(b"priv") }],
        };
        let json = serde_json::to_vec(&bundle).unwrap();
        let back: Bundle = serde_json::from_slice(&json).unwrap();
        assert_eq!(back.files, bundle.files);
    }
}
