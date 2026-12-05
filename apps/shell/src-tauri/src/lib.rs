//! LumiBase Shell — unified Tauri 2 entry point.
//!
//! The shell is a thin native wrapper around the LumiBase Studio SPA.
//!
//! Frontend delivery:
//! * The compiled Studio SPA is bundled into the app (`frontendDist`) and is
//!   what the app runs. On first launch it shows the onboarding (pick a
//!   LumiBase server, then its admin path) before the sign-in screen.
//! * A build may opt into a hosted Studio by setting `LUMIBASE_STUDIO_URL` at
//!   build time: release builds then navigate there when it is reachable. This
//!   is off by default — a hosted Studio is tied to one CMS, may sit behind an
//!   access gateway, and keeps its private admin path off `/`, so jumping to it
//!   skipped onboarding and left users on a page they could not use.
//! * In `dev` the webview points at the Studio Vite dev server (port 2026) and
//!   the remote upgrade is skipped.
//!
//! Desktop builds add signed auto-update (with a confirm-and-restart prompt) via
//! `tauri-plugin-updater`; mobile builds rely on the app stores. Deep links
//! (`lumibase://…`) are delivered to the SPA on all platforms.

use tauri::Emitter;

/// Event emitted to the webview when the app is opened via a deep link.
const DEEP_LINK_EVENT: &str = "shell://deep-link";

/// Shared entry point used by both the desktop binary (`main.rs`) and the
/// mobile app harness (`tauri::mobile_entry_point`).
#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default();

    // The single-instance plugin MUST be registered first: on a second launch
    // it focuses the running window (and forwards the deep link) rather than
    // opening a duplicate. Desktop only — mobile is inherently single-instance.
    #[cfg(desktop)]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
        use tauri::Manager;
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.set_focus();
        }
    }));

    let builder = builder
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Info)
                .build(),
        );

    // Desktop-only plugins + auto-update + hybrid remote upgrade + keychain.
    #[cfg(desktop)]
    let builder = builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .invoke_handler(tauri::generate_handler![
            secure_store::secure_get,
            secure_store::secure_set,
            secure_store::secure_delete,
        ]);

    builder
        .setup(|app| {
            deep_link::forward_to_webview(app.handle());

            #[cfg(desktop)]
            {
                let handle = app.handle().clone();

                // Check for updates in the background so we never block window
                // creation or the first paint of the Studio SPA.
                {
                    let handle = handle.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = update::check(handle).await {
                            log::error!("update check failed: {error}");
                        }
                    });
                }

                // Opt-in hybrid: only when the build set LUMIBASE_STUDIO_URL.
                // Release only — dev uses the Vite dev server.
                #[cfg(not(debug_assertions))]
                tauri::async_runtime::spawn(async move {
                    remote::upgrade_if_reachable(handle).await;
                });
            }

            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running LumiBase Shell");
}

/// Deliver deep links (`lumibase://…`) to the SPA as a `shell://deep-link`
/// event carrying the opened URLs.
mod deep_link {
    use super::{Emitter, DEEP_LINK_EVENT};
    use tauri::AppHandle;
    use tauri_plugin_deep_link::DeepLinkExt;

    pub fn forward_to_webview(app: &AppHandle) {
        let handle = app.clone();
        app.deep_link().on_open_url(move |event| {
            let urls: Vec<String> = event.urls().iter().map(|u| u.to_string()).collect();
            log::info!("deep link opened: {urls:?}");
            if let Err(error) = handle.emit(DEEP_LINK_EVENT, urls) {
                log::error!("failed to forward deep link to webview: {error}");
            }
        });
    }
}

/// Opt-in hybrid frontend delivery: when a build names a hosted Studio
/// deployment, prefer it when online and fall back to the bundled assets when
/// it is not. Compiled in debug builds (for type-checking) but only invoked
/// from release builds, where dev's Vite server is not in play.
#[cfg(desktop)]
#[cfg_attr(debug_assertions, allow(dead_code))]
mod remote {
    use std::time::Duration;
    use tauri::{AppHandle, Manager};

    // No default. The production Studio used to be the default target, but a
    // hosted Studio is bound to its own CMS and keeps its private admin path
    // off `/` — navigating there bypassed onboarding and left the user on a
    // "Not found" page (or an access gateway's login) they could not get past.
    // The bundled SPA with onboarding is the default experience.

    /// How long to wait for the remote deployment before staying on bundled
    /// assets. Kept short so a slow network never leaves the user waiting.
    const PROBE_TIMEOUT: Duration = Duration::from_secs(3);

    fn studio_url() -> Option<String> {
        let trimmed = option_env!("LUMIBASE_STUDIO_URL").unwrap_or("").trim();
        if trimmed.is_empty() {
            return None;
        }
        // The remote page holds the session, so it must arrive over TLS.
        if !trimmed.starts_with("https://") {
            log::error!("LUMIBASE_STUDIO_URL must be https://; serving bundled assets");
            return None;
        }
        Some(trimmed.to_string())
    }

    pub async fn upgrade_if_reachable(app: AppHandle) {
        let Some(url) = studio_url() else {
            log::info!("no remote Studio configured; serving bundled assets");
            return;
        };

        if !is_reachable(&url).await {
            log::info!("remote Studio unreachable; serving bundled assets");
            return;
        }

        let parsed = match url.parse() {
            Ok(parsed) => parsed,
            Err(error) => {
                log::error!("invalid LUMIBASE_STUDIO_URL {url:?}: {error}");
                return;
            }
        };

        let Some(window) = app.get_webview_window("main") else {
            log::error!("main window missing; cannot load remote Studio");
            return;
        };

        match window.navigate(parsed) {
            Ok(()) => log::info!("navigated to remote Studio at {url}"),
            Err(error) => log::error!("failed to navigate to remote Studio: {error}"),
        }
    }

    /// A remote deployment counts as reachable only if it answers 2xx within the
    /// timeout. A 401/403 from an access gateway, a redirect to a login page, a
    /// captive portal or an offline network all keep the bundled SPA (and its
    /// onboarding), instead of stranding the user on a page they cannot use.
    async fn is_reachable(url: &str) -> bool {
        let client = match reqwest::Client::builder()
            .timeout(PROBE_TIMEOUT)
            .redirect(reqwest::redirect::Policy::none())
            .build()
        {
            Ok(client) => client,
            Err(error) => {
                log::error!("failed to build probe client: {error}");
                return false;
            }
        };

        match client.get(url).send().await {
            Ok(response) => response.status().is_success(),
            Err(error) => {
                log::info!("remote Studio probe failed: {error}");
                false
            }
        }
    }
}

/// OS-keychain-backed storage for the Studio session tokens, exposed to the SPA
/// as `secure_get` / `secure_set` / `secure_delete` commands. Desktop only —
/// on mobile the commands are not registered, so the frontend falls back to the
/// sandboxed webview storage.
#[cfg(desktop)]
mod secure_store {
    use keyring::Entry;

    /// Keychain service namespace; the `key` (e.g. "token") is the account.
    const SERVICE: &str = "com.lumibase.studio";

    fn entry(key: &str) -> Result<Entry, String> {
        Entry::new(SERVICE, key).map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn secure_get(key: String) -> Result<Option<String>, String> {
        match entry(&key)?.get_password() {
            Ok(value) => Ok(Some(value)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    #[tauri::command]
    pub fn secure_set(key: String, value: String) -> Result<(), String> {
        entry(&key)?.set_password(&value).map_err(|e| e.to_string())
    }

    #[tauri::command]
    pub fn secure_delete(key: String) -> Result<(), String> {
        match entry(&key)?.delete_credential() {
            Ok(()) | Err(keyring::Error::NoEntry) => Ok(()),
            Err(error) => Err(error.to_string()),
        }
    }
}

#[cfg(desktop)]
mod update {
    use tauri::AppHandle;
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
    use tauri_plugin_updater::UpdaterExt;

    /// Check the configured update endpoint; if a newer signed release exists,
    /// download and install it, then ask the user to restart. The download runs
    /// in the background so editing is never interrupted, and the relaunch only
    /// happens on explicit confirmation.
    pub async fn check(app: AppHandle) -> tauri_plugin_updater::Result<()> {
        let Some(update) = app.updater()?.check().await? else {
            log::info!("no update available");
            return Ok(());
        };

        let version = update.version.clone();
        log::info!(
            "installing update {} (current {})",
            version,
            update.current_version
        );

        let mut downloaded = 0usize;
        update
            .download_and_install(
                |chunk, total| {
                    downloaded += chunk;
                    match total {
                        Some(total) => log::info!("downloaded {downloaded}/{total} bytes"),
                        None => log::info!("downloaded {downloaded} bytes"),
                    }
                },
                || log::info!("update download complete"),
            )
            .await?;

        prompt_restart(app, version);
        Ok(())
    }

    /// Ask the user whether to restart now to apply the freshly-installed update.
    fn prompt_restart(app: AppHandle, version: String) {
        let restart_handle = app.clone();
        app.dialog()
            .message(format!(
                "LumiBase Studio {version} has been installed. Restart now to apply it?"
            ))
            .title("Update ready")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::OkCancelCustom(
                "Restart now".to_string(),
                "Later".to_string(),
            ))
            .show(move |restart_now| {
                if restart_now {
                    restart_handle.restart();
                }
            });
    }
}
