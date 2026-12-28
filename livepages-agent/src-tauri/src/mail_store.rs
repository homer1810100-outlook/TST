//! Mailbox password storage (ADR-08 §5.2).
//!
//! Passwords live in the OS keychain when available; otherwise they fall back
//! to a per-account file inside the data directory. Passwords are never logged.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use anyhow::{Context, Result};

/// Keychain service name shared by all mailbox entries.
const KEYRING_SERVICE: &str = "livepages-agent";

pub struct MailStore {
    dir:         PathBuf,
    use_keyring: bool,
    warned:      AtomicBool,
}

impl MailStore {
    /// Production constructor: OS keychain first, file fallback.
    pub fn new(data_dir: &Path) -> Self {
        Self {
            dir:         data_dir.join("mail_secrets"),
            use_keyring: true,
            warned:      AtomicBool::new(false),
        }
    }

    /// Test constructor: never touches the OS keychain.
    pub fn file_only(dir: PathBuf) -> Self {
        Self {
            dir,
            use_keyring: false,
            warned:      AtomicBool::new(false),
        }
    }

    fn entry(account_id: i64) -> keyring::Result<keyring::Entry> {
        let user = format!("mail/{account_id}");
        keyring::Entry::new(KEYRING_SERVICE, &user)
    }

    fn file_path(&self, account_id: i64) -> PathBuf {
        self.dir.join(format!("{account_id}.pw"))
    }

    /// Logs a single keychain warning per process (never includes the password).
    fn warn_once(&self, err: &keyring::Error) {
        if !self.warned.swap(true, Ordering::SeqCst) {
            tracing::warn!("OS keychain unavailable ({err}); storing mailbox passwords in files");
        }
    }

    fn write_file(&self, account_id: i64, password: &str) -> Result<()> {
        std::fs::create_dir_all(&self.dir)
            .with_context(|| format!("create mail secrets dir {:?}", self.dir))?;
        let path = self.file_path(account_id);
        std::fs::write(&path, password)
            .with_context(|| format!("write password file {:?}", path))?;
        set_file_permissions(&path)?;
        Ok(())
    }

    /// Stores (or overwrites) the password for an account.
    pub fn set_password(&self, account_id: i64, password: &str) -> Result<()> {
        if self.use_keyring {
            match Self::entry(account_id) {
                Ok(entry) => match entry.set_password(password) {
                    Ok(()) => {
                        // Keychain succeeded — drop any stale file copy.
                        let _ = std::fs::remove_file(self.file_path(account_id));
                        return Ok(());
                    }
                    Err(err) => self.warn_once(&err),
                },
                Err(err) => self.warn_once(&err),
            }
        }
        self.write_file(account_id, password)
    }

    /// Returns the stored password, or `None` when no record exists.
    pub fn get_password(&self, account_id: i64) -> Result<Option<String>> {
        if self.use_keyring {
            match Self::entry(account_id) {
                Ok(entry) => match entry.get_password() {
                    Ok(password) => return Ok(Some(password)),
                    Err(keyring::Error::NoEntry) => {}
                    Err(err) => self.warn_once(&err),
                },
                Err(err) => self.warn_once(&err),
            }
        }
        let path = self.file_path(account_id);
        match std::fs::read_to_string(&path) {
            Ok(password) => Ok(Some(password)),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(err).with_context(|| format!("read password file {:?}", path)),
        }
    }

    /// Removes the password from both the keychain and the file. A missing
    /// record is not an error.
    pub fn delete_password(&self, account_id: i64) -> Result<()> {
        if self.use_keyring {
            match Self::entry(account_id) {
                Ok(entry) => match entry.delete_credential() {
                    Ok(()) | Err(keyring::Error::NoEntry) => {}
                    Err(err) => self.warn_once(&err),
                },
                Err(err) => self.warn_once(&err),
            }
        }
        let path = self.file_path(account_id);
        match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(err) => Err(err).with_context(|| format!("delete password file {:?}", path)),
        }
    }
}

#[cfg(unix)]
fn set_file_permissions(path: &Path) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    let perms = std::fs::Permissions::from_mode(0o600);
    std::fs::set_permissions(path, perms)
        .with_context(|| format!("set 0600 on {:?}", path))?;
    Ok(())
}

#[cfg(not(unix))]
fn set_file_permissions(_path: &Path) -> Result<()> {
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_store() -> (MailStore, PathBuf) {
        let dir = std::env::temp_dir()
            .join(format!("livepages-mail-store-{}", uuid::Uuid::new_v4()));
        (MailStore::file_only(dir.clone()), dir)
    }

    #[test]
    fn set_get_delete_roundtrip() {
        let (store, dir) = tmp_store();
        store.set_password(1, "secret").unwrap();
        assert_eq!(store.get_password(1).unwrap(), Some("secret".to_string()));
        store.delete_password(1).unwrap();
        assert_eq!(store.get_password(1).unwrap(), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn overwrite() {
        let (store, dir) = tmp_store();
        store.set_password(2, "first").unwrap();
        store.set_password(2, "second").unwrap();
        assert_eq!(store.get_password(2).unwrap(), Some("second".to_string()));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn get_missing_is_none() {
        let (store, dir) = tmp_store();
        assert_eq!(store.get_password(42).unwrap(), None);
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn delete_missing_is_ok() {
        let (store, dir) = tmp_store();
        assert!(store.delete_password(99).is_ok());
        let _ = std::fs::remove_dir_all(dir);
    }

    #[test]
    fn unicode_and_spaces_roundtrip() {
        let (store, dir) = tmp_store();
        let password = "пароль с пробелами и 日本語";
        store.set_password(7, password).unwrap();
        assert_eq!(store.get_password(7).unwrap(), Some(password.to_string()));
        let _ = std::fs::remove_dir_all(dir);
    }

    #[cfg(unix)]
    #[test]
    fn file_permissions_0600() {
        use std::os::unix::fs::PermissionsExt;
        let (store, dir) = tmp_store();
        store.set_password(5, "secret").unwrap();
        let mode = std::fs::metadata(store.file_path(5))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, 0o600);
        let _ = std::fs::remove_dir_all(dir);
    }
}
