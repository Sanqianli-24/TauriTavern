use std::path::Path;

use tt_adapter_extension::{FileExtensionRepository, PreinstalledExtension};
use tt_application::services::extension_service::apply_preinstalled_defaults;
use tt_domain::errors::DomainError;
use tt_ports::repositories::extension_repository::ExtensionRepository;
use tt_ports::repositories::settings_repository::SettingsRepository;

static PREINSTALLED_EXTENSIONS: &[PreinstalledExtension] = include!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../../../.cache/android-preinstalled-extensions/catalog.rs"
));

pub(super) async fn initialize(
    repository: &FileExtensionRepository,
    settings_repository: &dyn SettingsRepository,
    data_root: &Path,
) -> Result<(), DomainError> {
    let receipts = data_root.join("_tauritavern/preinstalled-extensions");
    let candidates = repository
        .preinstall_candidates(&receipts, PREINSTALLED_EXTENSIONS)
        .await?;
    if candidates.is_empty() {
        return Ok(());
    }

    let mut settings = settings_repository.load_user_settings().await?;
    let installed = repository.discover_extensions().await?;
    let changed = apply_preinstalled_defaults(
        &mut settings,
        &installed,
        candidates
            .iter()
            .map(|extension| (extension.folder, extension.enabled_by_default)),
    )
    .map_err(|error| DomainError::InvalidData(error.to_string()))?;
    // Persist the activation defaults before publishing directories for discovery.
    if changed {
        settings_repository.save_user_settings(settings).await?;
    }
    for extension in candidates {
        repository
            .preinstall_extension(&receipts, extension)
            .await?;
    }
    Ok(())
}
