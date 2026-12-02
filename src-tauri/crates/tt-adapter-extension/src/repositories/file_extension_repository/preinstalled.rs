use std::collections::HashSet;
use std::io;
use std::path::Path;

use tokio::fs;
use tt_domain::errors::DomainError;

use super::FileExtensionRepository;
use super::directory_ops::{cleanup_temp_directory, create_temp_directory};
use super::git_remote::{open_embedded, parse_remote_url};
use super::git_worktree::{
    ManagedRef, create_tracking_ref, init_embedded, validate_install_folder,
};
use super::install::{finish_staged_embedded, publish_staged_install};

pub(super) const PREINSTALLED_MARKER: &str = ".git/tauritavern-preinstalled";

/// A pinned shallow Git repository packaged with the application.
#[derive(Clone, Copy)]
pub struct PreinstalledExtension {
    pub folder: &'static str,
    pub previous_folder: Option<&'static str>,
    pub remote_url: &'static str,
    pub branch: &'static str,
    pub commit: &'static str,
    pub enabled_by_default: bool,
    pub pack_name: &'static str,
    pub pack: &'static [u8],
    pub index: &'static [u8],
    pub shallow: &'static [u8],
}

impl FileExtensionRepository {
    /// Called before the host starts accepting settings, extension and sync operations.
    pub async fn preinstall_candidates(
        &self,
        receipts: &Path,
        extensions: &'static [PreinstalledExtension],
    ) -> Result<Vec<&'static PreinstalledExtension>, DomainError> {
        let mut candidates = Vec::new();
        for extension in extensions {
            validate_install_folder(extension.folder)?;
            if !fs::try_exists(receipts.join(extension.folder))
                .await
                .map_err(|error| preinstall_error(receipts, error))?
            {
                candidates.push(extension);
            }
        }
        if candidates.is_empty() {
            return Ok(candidates);
        }

        let mut existing = HashSet::new();
        for root in [&self.user_extensions_dir, &self.global_extensions_dir] {
            let mut entries = match fs::read_dir(root).await {
                Ok(entries) => entries,
                Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
                Err(error) => return Err(preinstall_error(root, error)),
            };
            while let Some(entry) = entries
                .next_entry()
                .await
                .map_err(|error| preinstall_error(root, error))?
            {
                existing.insert(entry.file_name().to_string_lossy().to_ascii_lowercase());
            }
        }
        let mut missing = Vec::new();
        for extension in candidates {
            if existing.contains(&extension.folder.to_ascii_lowercase())
                || extension
                    .previous_folder
                    .is_some_and(|name| existing.contains(&name.to_ascii_lowercase()))
            {
                record_preinstalled(receipts, extension.folder).await?;
            } else {
                missing.push(extension);
            }
        }
        Ok(missing)
    }

    pub async fn preinstall_extension(
        &self,
        receipts: &Path,
        extension: &'static PreinstalledExtension,
    ) -> Result<(), DomainError> {
        validate_install_folder(extension.folder)?;
        let base = self.user_extensions_dir.clone();
        fs::create_dir_all(&base)
            .await
            .map_err(|error| preinstall_error(&base, error))?;
        tokio::task::spawn_blocking(move || install_preinstalled(&base, extension))
            .await
            .map_err(|error| preinstall_error(Path::new(extension.folder), error))??;
        record_preinstalled(receipts, extension.folder).await
    }
}

fn install_preinstalled(base: &Path, extension: &PreinstalledExtension) -> Result<(), DomainError> {
    let destination = base.join(extension.folder);
    if destination
        .try_exists()
        .map_err(|error| preinstall_error(&destination, error))?
    {
        return Err(DomainError::Conflict(format!(
            "Extension already exists at '{}'",
            destination.display()
        )));
    }
    let staging = create_temp_directory(base, "tmp-extension-install")?;
    let result = (|| {
        populate_preinstalled(&staging, extension)?;
        publish_staged_install(&staging, &destination)
    })();
    if result.is_err() {
        cleanup_temp_directory(&staging);
    }
    result
}

fn populate_preinstalled(
    staging: &Path,
    extension: &PreinstalledExtension,
) -> Result<(), DomainError> {
    let remote = parse_remote_url(extension.remote_url)?;
    let selected = ManagedRef::branch(extension.branch)?;
    let commit = gix::ObjectId::from_hex(extension.commit.as_bytes())
        .map_err(|error| preinstall_error(staging, error))?;
    let repository = init_embedded(staging)?;
    let git_dir = repository.git_dir().to_path_buf();
    drop(repository);
    let packs = git_dir.join("objects/pack");
    std::fs::create_dir_all(&packs).map_err(|error| preinstall_error(&packs, error))?;
    write_bytes(
        &packs.join(format!("{}.pack", extension.pack_name)),
        extension.pack,
    )?;
    write_bytes(
        &packs.join(format!("{}.idx", extension.pack_name)),
        extension.index,
    )?;
    if !extension.shallow.is_empty() {
        write_bytes(&git_dir.join("shallow"), extension.shallow)?;
    }

    let repository = open_embedded(staging)?;
    create_tracking_ref(&repository, selected.fetch_destination(), commit)?;
    finish_staged_embedded(repository, staging, &remote.url, selected, commit)?;
    write_bytes(&staging.join(PREINSTALLED_MARKER), b"")
}

fn write_bytes(path: &Path, bytes: &[u8]) -> Result<(), DomainError> {
    std::fs::write(path, bytes).map_err(|error| preinstall_error(path, error))
}

async fn record_preinstalled(receipts: &Path, folder: &str) -> Result<(), DomainError> {
    fs::create_dir_all(receipts)
        .await
        .map_err(|error| preinstall_error(receipts, error))?;
    let receipt = receipts.join(folder);
    fs::write(&receipt, b"")
        .await
        .map_err(|error| preinstall_error(&receipt, error))
}

fn preinstall_error(path: &Path, error: impl std::fmt::Display) -> DomainError {
    DomainError::InternalError(format!(
        "Extension preinstallation at '{}' failed: {error}",
        path.display()
    ))
}
