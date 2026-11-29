//! A [`SecretStore`] in a `0600` file — for a headless host with no keychain.
//!
//! rmux-web had **no** secret store, on purpose: a plaintext file that looks
//! like a keychain is easy to mistake for one. The operator has since decided
//! that the web host should run model profiles exactly as the desktop does, and
//! that means the credentials have to live *somewhere* on it. This is that
//! somewhere, held to the rules every other credential file in rmux follows
//! (`~/.rmux/redstone.json`, rmux-web's `--token-file`):
//!
//! - the directory is `0700` and the file `0600`, and the mode is set **before**
//!   any content exists — the temp file is created `0600` with `O_EXCL`, written,
//!   synced, then renamed over the old one, so there is no instant at which a
//!   secret sits in a file someone else can open;
//! - a file other accounts can read is **refused**, not used: a credential that
//!   anyone on the host can `cat` has already leaked, and quietly using it would
//!   hide that;
//! - it is read per call, never cached, because two rmux-web processes (the
//!   desktop UI and the mobile UI) and the desktop's sync all write it.
//!
//! **This module owns the schema.** The desktop's sync merges an entry into a
//! copy it read off the web host using [`merge`], so the writer and the reader
//! cannot drift:
//!
//! ```json
//! {"version": 1, "entries": {"<service>": {"<account>": "<value>"}}}
//! ```

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};

use crate::host::SecretStore;

/// The file's name inside the host's data directory.
pub const FILE_NAME: &str = "secrets.json";

/// Far larger than any profile set; a guard against reading something absurd.
pub const MAX_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct Document {
    pub version: u32,
    #[serde(default)]
    pub entries: BTreeMap<String, BTreeMap<String, String>>,
}

/// Parse the document. Anything that is not version 1 is an error rather than
/// "empty": treating an unreadable store as empty would let the next write
/// replace every secret in it.
pub fn parse(raw: &str) -> anyhow::Result<Document> {
    let doc: Document = serde_json::from_str(raw).map_err(|e| anyhow::anyhow!("{FILE_NAME} is not valid: {e}"))?;
    anyhow::ensure!(doc.version == 1, "{FILE_NAME} has version {}, expected 1", doc.version);
    Ok(doc)
}

/// `existing` (or an empty store when `None`) with `(service, account)` set to
/// `value`, or removed when `value` is `None`. Returns the new document text.
pub fn merge(existing: Option<&str>, service: &str, account: &str, value: Option<&str>) -> anyhow::Result<String> {
    let mut doc = match existing {
        Some(raw) if !raw.trim().is_empty() => parse(raw)?,
        _ => Document { version: 1, entries: BTreeMap::new() },
    };
    match value {
        Some(v) => {
            doc.entries.entry(service.to_owned()).or_default().insert(account.to_owned(), v.to_owned());
        }
        None => {
            if let Some(accounts) = doc.entries.get_mut(service) {
                accounts.remove(account);
                if accounts.is_empty() {
                    doc.entries.remove(service);
                }
            }
        }
    }
    Ok(serde_json::to_string(&doc)?)
}

/// The store. One per data directory.
pub struct FileSecrets {
    path: PathBuf,
    /// Serialises this process's read-modify-write. Another process writing at
    /// the same instant can still win a race; the rename keeps the file whole
    /// either way, and the entries written here change rarely.
    write: Mutex<()>,
}

impl FileSecrets {
    /// The store at `<dir>/secrets.json`. Nothing is created until a write.
    pub fn in_dir(dir: &Path) -> Self {
        Self { path: dir.join(FILE_NAME), write: Mutex::new(()) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    /// The raw document, `None` when there is no file.
    fn read_raw(&self) -> anyhow::Result<Option<String>> {
        let meta = match std::fs::metadata(&self.path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => anyhow::bail!("{}: {e}", self.path.display()),
        };
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = meta.permissions().mode();
            anyhow::ensure!(
                mode & 0o077 == 0,
                "{} is readable by other accounts (mode {:o}); refusing to use it — chmod 600 it",
                self.path.display(),
                mode & 0o777
            );
        }
        anyhow::ensure!(meta.len() <= MAX_BYTES, "{} is larger than {MAX_BYTES} bytes", self.path.display());
        Ok(Some(std::fs::read_to_string(&self.path).map_err(|e| anyhow::anyhow!("{}: {e}", self.path.display()))?))
    }

    fn write_raw(&self, text: &str) -> anyhow::Result<()> {
        let dir = self.path.parent().ok_or_else(|| anyhow::anyhow!("{} has no directory", self.path.display()))?;
        std::fs::create_dir_all(dir).map_err(|e| anyhow::anyhow!("creating {}: {e}", dir.display()))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))
                .map_err(|e| anyhow::anyhow!("securing {}: {e}", dir.display()))?;
        }
        static SEQ: AtomicU64 = AtomicU64::new(0);
        let tmp = dir.join(format!(
            ".{FILE_NAME}.tmp.{}.{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let result = (|| -> anyhow::Result<()> {
            use std::io::Write as _;
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt as _;
                // The mode is the file's from birth — never a chmod after the
                // secret is already in it.
                options.mode(0o600);
            }
            let mut f = options.open(&tmp)?;
            f.write_all(text.as_bytes())?;
            f.sync_all()?;
            std::fs::rename(&tmp, &self.path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result.map_err(|e| anyhow::anyhow!("writing {}: {e}", self.path.display()))
    }
}

impl SecretStore for FileSecrets {
    fn get(&self, service: &str, account: &str) -> anyhow::Result<Option<String>> {
        let Some(raw) = self.read_raw()? else { return Ok(None) };
        let doc = parse(&raw)?;
        Ok(doc.entries.get(service).and_then(|a| a.get(account)).cloned())
    }

    fn set(&self, service: &str, account: &str, value: &str) -> anyhow::Result<()> {
        let _guard = self.write.lock();
        let existing = self.read_raw()?;
        self.write_raw(&merge(existing.as_deref(), service, account, Some(value))?)
    }

    fn delete(&self, service: &str, account: &str) -> anyhow::Result<()> {
        let _guard = self.write.lock();
        let Some(existing) = self.read_raw()? else { return Ok(()) };
        self.write_raw(&merge(Some(&existing), service, account, None)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_and_deletes() {
        let dir = tempfile::tempdir().unwrap();
        let store = FileSecrets::in_dir(&dir.path().join("data"));
        assert_eq!(store.get("svc", "acct").unwrap(), None);
        store.set("svc", "acct", "s3cret").unwrap();
        store.set("svc", "other", "two").unwrap();
        assert_eq!(store.get("svc", "acct").unwrap().as_deref(), Some("s3cret"));
        store.set("svc", "acct", "replaced").unwrap();
        assert_eq!(store.get("svc", "acct").unwrap().as_deref(), Some("replaced"));
        store.delete("svc", "acct").unwrap();
        assert_eq!(store.get("svc", "acct").unwrap(), None);
        assert_eq!(store.get("svc", "other").unwrap().as_deref(), Some("two"));
        // Deleting what is not there is success.
        store.delete("nope", "nope").unwrap();
        FileSecrets::in_dir(&dir.path().join("absent")).delete("a", "b").unwrap();
        // No temp file is left behind.
        let names: Vec<_> = std::fs::read_dir(dir.path().join("data")).unwrap().map(|e| e.unwrap().file_name()).collect();
        assert_eq!(names, vec![std::ffi::OsString::from(FILE_NAME)]);
    }

    #[cfg(unix)]
    #[test]
    fn the_file_is_0600_in_a_0700_dir_and_a_readable_one_is_refused() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::tempdir().unwrap();
        let data = dir.path().join("data");
        let store = FileSecrets::in_dir(&data);
        store.set("svc", "acct", "s3cret").unwrap();
        let mode = |p: &Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode(store.path()), 0o600);
        assert_eq!(mode(&data), 0o700);

        std::fs::set_permissions(store.path(), std::fs::Permissions::from_mode(0o644)).unwrap();
        let err = store.get("svc", "acct").unwrap_err().to_string();
        assert!(err.contains("readable by other accounts"), "{err}");
        // …and a write refuses too, rather than replacing it unseen.
        assert!(store.set("svc", "x", "y").is_err());
        std::fs::set_permissions(store.path(), std::fs::Permissions::from_mode(0o600)).unwrap();
        assert_eq!(store.get("svc", "acct").unwrap().as_deref(), Some("s3cret"));
    }

    #[test]
    fn a_corrupt_store_is_an_error_not_empty() {
        assert!(merge(Some("not json"), "s", "a", Some("v")).is_err());
        assert!(merge(Some(r#"{"version":2,"entries":{}}"#), "s", "a", Some("v")).is_err());
        let fresh = merge(None, "s", "a", Some("v")).unwrap();
        assert_eq!(fresh, r#"{"version":1,"entries":{"s":{"a":"v"}}}"#);
        let kept = merge(Some(&fresh), "t", "b", Some("w")).unwrap();
        assert_eq!(parse(&kept).unwrap().entries["s"]["a"], "v");
        assert_eq!(parse(&kept).unwrap().entries["t"]["b"], "w");
    }
}
