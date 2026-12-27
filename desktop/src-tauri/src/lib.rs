//! Klipt desktop app core. All logic lives here; the Svelte UI talks to it through Tauri commands.

pub mod account;
pub mod activity;
pub mod cleanup;
pub mod combine;
pub mod copy_link;
pub mod cache;
pub mod commands;
pub mod diagnostics;
pub mod disk;
pub mod editor;
pub mod effects;
pub mod errors;
pub mod export;
pub mod gif;
pub mod feed_watch;
pub mod feedback;
pub mod filmstrip;
pub mod friends;
pub mod ffmpeg;
pub mod games;
pub mod hotkey;
mod http;
pub mod i18n;
pub mod import;
pub mod import_date;
pub mod inputs;
pub mod jobs;
pub mod labels;
#[cfg(target_os = "linux")]
mod autostart_linux;
pub mod library;
pub mod logging;
pub mod media_server;
pub mod player_cache;
pub mod move_clips;
pub mod mp4_mute;
pub mod network_files;
pub mod parts;
pub mod update;
pub mod recorder;
pub mod resources;
pub mod screenshot;
pub mod subtitles;
mod text_pipe;
pub mod server_clips;
pub mod settings;
pub mod site;
pub mod smoke;
pub mod sound;
pub mod state;
pub mod thumb_image;
pub mod tray;
mod turns;
pub mod upload;
pub mod upload_notice;
pub mod upload_resume;
#[cfg(target_os = "linux")]
mod webkit_media;

use tauri::{AppHandle, Emitter, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::MacosLauncher;
#[cfg(not(target_os = "linux"))]
use tauri_plugin_autostart::ManagerExt;

/// Passed by the OS autostart entry: start hidden in the tray.
pub const AUTOSTART_ARG: &str = "--autostart";

pub fn run() {
    let builder = tauri::Builder::default()
        // First, as its docs require: a second launch just shows this instance's window, unless
        // it came from a notification's Copy link button (copy_link).
        .plugin(tauri_plugin_single_instance::init(|app, argv, _cwd| {
            if !copy_link::handle_args(app, &argv) {
                tray::show_main_window(app);
            }
        }))
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![AUTOSTART_ARG])));
    #[cfg(windows)]
    let builder = builder
        .plugin(tauri_plugin_global_shortcut::Builder::new().build())
        .plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .setup(|app| {
            let data_dir = app.path().app_data_dir()?;
            match logging::init(&data_dir.join("logs")) {
                Ok(()) => crate::elog!(
                    "klipt: Klipt {} starting on {} ({})",
                    app.package_info().version,
                    diagnostics::os_name(),
                    std::env::consts::ARCH
                ),
                Err(e) => crate::elog!("klipt: can't write the log file: {e}"),
            }
            let state = state::AppState::init(data_dir.clone())?;
            if let Some(notice) = &state.startup_notice {
                use tauri_plugin_dialog::{DialogExt, MessageDialogKind};
                app.dialog().message(notice).title("Klipt").kind(MessageDialogKind::Warning).show(|_| {});
            }
            let settings = state.settings.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
            // Thumbnails (thumbs/ in the data dir, also in tauri.conf.json) and the clips folder
            // load in the UI through the asset protocol.
            commands::allow_clip_folder(app.handle(), &settings.output_dir);
            if let Err(e) = app.asset_protocol_scope().allow_directory(data_dir.join("thumbs"), false) {
                crate::elog!("klipt: can't allow thumbnails in the asset scope: {e}");
            }
            let library_app = app.handle().clone();
            let cache = cache::Cache::new(app.path().app_cache_dir()?, settings.cache_bytes(), move |id| {
                let Some(state) = library_app.try_state::<state::AppState>() else { return true };
                let clip = commands::lock(&state.library).get(id);
                match clip {
                    Ok(clip) => clip.upload_id.is_some(),
                    Err(e) => !matches!(e, errors::AppError::ClipNotFound(_)),
                }
            });
            // Server clips play through a read-ahead cache (see player_cache).
            let player_cache = player_cache::PlayerCache::new(cache.clone());
            app.manage(cache);
            // What's over the limit or left over (a quit mid-download) goes once starting up is done.
            let sweep = player_cache.clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(30));
                sweep.tidy();
            });
            app.manage(media_server::MediaServer::start(player_cache.clone())?);
            // Hover previews wait on it directly (see `preview_video_url`).
            app.manage(player_cache);
            app.manage(state);
            app.manage(commands::Uploads::default());
            app.manage(jobs::JobList::default());
            app.manage(upload_notice::UploadBatch::default());
            app.manage(activity::Reporter::default());
            app.manage(filmstrip::Jobs::default());
            app.manage(editor::AudioJob::default());
            app.manage(hotkey::HotkeyStatusState::default());
            // Development builds start in the tray, like an autostart launch, while
            // `<app data>/dev-start-hidden` exists: rebuilds don't pop the window over a game.
            let dev_start_hidden = cfg!(debug_assertions) && data_dir.join("dev-start-hidden").exists();
            // The tray exists before the recorder so its first events reach the icon.
            tray::create(app.handle())?;
            // Discord's game list for detection: loaded and kept fresh in the background.
            games::discord::start(data_dir.clone());
            // The input display's key capture, if the user turned it on.
            crate::inputs::set_shortcuts(&[&settings.hotkey, &settings.screenshot_hotkey, &settings.record_hotkey]);
            inputs::apply(settings.input_capture, settings.buffer_seconds, &data_dir);
            app.manage(recorder::spawn_for_app(app.handle(), data_dir, &settings));
            smoke::start(app.handle());
            apply_autostart(app.handle(), settings.start_with_os);
            // The window starts hidden (tauri.conf.json); an autostart launch stays in the tray.
            app.manage(tray::WindowRelease::default());
            #[cfg(target_os = "linux")]
            if let Some(window) = app.get_webview_window(tray::MAIN_WINDOW) {
                webkit_media::allow_muted_autoplay(&window);
            }
            // Started by a notification's Copy link button: copy it and stay in the tray.
            copy_link::register_scheme();
            let args: Vec<String> = std::env::args().collect();
            let copy_request = copy_link::handle_args(app.handle(), &args);
            if !dev_start_hidden && !copy_request && !args.iter().any(|arg| arg == AUTOSTART_ARG) {
                tray::show_main_window(app.handle());
            } else {
                tray::hide_main_window(app.handle());
            }
            app.manage(hotkey::start_for_app(app.handle(), hotkey::Keys::from_settings(&settings)));
            update::start(app.handle());
            #[cfg(unix)]
            quit_on_sigterm(app.handle());
            cleanup::start(app.handle());
            import_date::start_repair(app.handle());
            feed_watch::start(app.handle());
            app.manage(upload_resume::Resuming::default());
            upload_resume::start(app.handle());
            Ok(())
        })
        .on_window_event(|window, event| {
            // Closing the window hides it to the tray; "Quit" in the tray exits.
            if window.label() != tray::MAIN_WINDOW {
                return;
            }
            match event {
                WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    tray::hide_main_window(window.app_handle());
                }
                // Minimizing arrives as a resize (to 0×0 on Windows).
                WindowEvent::Resized(_) if window.is_minimized().unwrap_or(false) => {
                    let _ = window.emit(tray::WINDOW_HIDDEN, ());
                }
                _ => {}
            }
        })
        .invoke_handler(tauri::generate_handler![
            recorder::save_clip,
            commands::get_settings,
            commands::set_settings,
            commands::app_language,
            commands::set_language,
            commands::get_account,
            commands::check_server,
            commands::get_default_server,
            commands::open_signup,
            commands::login,
            commands::logout,
            commands::get_hotkey_status,
            commands::input_capture_status,
            commands::clip_inputs,
            commands::list_displays,
            commands::list_audio_devices,
            commands::open_clips_folder,
            commands::clips_folder_size,
            commands::save_clip_now,
            commands::toggle_full_recording,
            upload_resume::pending_uploads,
            upload_resume::resume_pending_uploads,
            commands::get_full_recording,
            commands::take_screenshot,
            commands::list_clips,
            commands::list_games,
            commands::rename_clip,
            commands::set_clips_game,
            commands::set_clips_favorite,
            commands::set_clips_labels,
            labels::list_labels,
            labels::save_label,
            labels::delete_label,
            labels::set_upload_labels,
            commands::delete_clip,
            commands::local_trash,
            commands::restore_clip,
            commands::delete_clip_forever,
            commands::empty_local_trash,
            commands::local_trash_size,
            commands::show_in_folder,
            commands::clip_preview_url,
            commands::clip_play_url,
            commands::player_video_url,
            commands::preview_video_url,
            commands::copy_share_link,
            commands::copy_text_to_clipboard,
            commands::feed_clips,
            commands::feed_games,
            commands::my_storage,
            commands::list_users,
            commands::open_website,
            server_clips::my_uploads,
            server_clips::update_upload,
            thumb_image::set_thumbnail_image,
            thumb_image::set_upload_thumbnail,
            server_clips::delete_upload,
            server_clips::server_trash,
            server_clips::restore_upload,
            server_clips::delete_upload_forever,
            server_clips::download_upload,
            jobs::list_jobs,
            jobs::clear_finished_jobs,
            move_clips::clips_to_move,
            move_clips::move_clips,
            move_clips::cancel_move_clips,
            server_clips::record_view,
            server_clips::set_server_favorite,
            server_clips::set_reaction,
            server_clips::clip_reactors,
            server_clips::list_albums,
            server_clips::create_album,
            server_clips::set_album_clip,
            server_clips::get_album,
            server_clips::update_album,
            server_clips::delete_album,
            import::check_import,
            import::import_folder,
            import::check_drop,
            import::import_drop,
            import::cancel_import,
            feed_watch::feed_new_count,
            feed_watch::mark_feed_seen,
            server_clips::clip_viewers,
            update::install_update,
            update::check_for_update,
            update::app_info,
            commands::upload_clip,
            commands::open_editor,
            commands::load_editor_audio,
            commands::editor_sound_piece,
            commands::save_editor_wave,
            commands::start_filmstrip,
            commands::close_editor,
            commands::save_edit,
            commands::export_copy,
            commands::make_gif,
            gif::list_gifs,
            gif::delete_gif,
            commands::make_part_clip,
            effects::effects_status,
            effects::download_effects,
            effects::remove_downloaded_effects,
            effects::upload_effects_pack,
            effects::remove_effects_pack,
            effects::server_effects_pack,
            commands::combine_clips,
            resources::resource_usage,
            tray::release_window,
            update::pending_update,
            account::refresh_account,
            account::update_profile,
            account::set_profile_visibility,
            account::set_show_favorites,
            site::report,
            site::save_text_file,
            site::list_blocks,
            site::set_blocked,
            site::recovery_codes_left,
            site::make_recovery_codes,
            site::list_sessions,
            site::revoke_session,
            site::list_notices,
            site::open_legal,
            site::export_account,
            site::download_all_clips,
            site::delete_account,
            site::accept_invite,
            site::set_upload_tags,
            site::list_guests,
            site::create_drop_link,
            site::list_drop_links,
            site::turn_off_drop_link,
            site::link_guest,
            site::remove_guest,
            site::invite_guest,
            site::sign_up,
            site::recover_password,
            site::admin_get,
            site::admin_queue_action,
            site::admin_set_clip_hidden,
            site::admin_delete_clip,
            site::admin_delete_gif,
            site::admin_set_user_disabled,
            site::admin_password_link,
            site::admin_resolve_feedback,
            site::admin_delete_feedback,
            site::admin_open_feedback_log,
            site::admin_retry_transcode,
            friends::list_friends,
            friends::add_friend,
            friends::remove_friend,
            friends::user_profile,
            friends::user_favorites,
            friends::make_referral,
            friends::list_referrals,
            friends::revoke_referral,
            account::change_password,
            account::system_info,
            account::send_feedback,
            account::my_achievements,
            account::set_looks,
            account::set_avatar,
            account::remove_avatar,
            account::read_picture,
            account::open_logs_folder,
            hotkey::apps::shortcut_apps,
        ])
        .build(tauri::generate_context!())
        .expect("error while building Klipt")
        .run(|app, event| {
            // Releasing the hidden window closes the last one; Klipt stays in the tray. Quit from
            // the tray exits with a code, which goes through.
            if let RunEvent::ExitRequested { code: None, api, .. } = &event {
                api.prevent_exit();
            }
            if let RunEvent::Exit = event {
                // The editor's ffmpegs would otherwise run on after we quit.
                if let Some(job) = app.try_state::<editor::AudioJob>() {
                    job.stop(None);
                }
                // Stop the recorder helper cleanly instead of leaving it to die with us.
                if let Some(recorder) = app.try_state::<recorder::SupervisorHandle>() {
                    recorder.shutdown();
                }
                if let Some(jobs) = app.try_state::<filmstrip::Jobs>() {
                    jobs.stop_all();
                }
            }
        });
}

/// SIGTERM (e.g. from the Linux update script, which restarts Klipt after installing) quits the
/// way the tray's Quit does, so the exit handler stops the recorder helper and ffmpeg jobs.
#[cfg(unix)]
fn quit_on_sigterm(app: &AppHandle) {
    use tokio::signal::unix::{signal, SignalKind};
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        match signal(SignalKind::terminate()) {
            Ok(mut term) => {
                if term.recv().await.is_some() {
                    crate::elog!("klipt: SIGTERM, quitting");
                    app.exit(0);
                }
            }
            Err(e) => crate::elog!("klipt: can't listen for SIGTERM: {e}"),
        }
    });
}

/// Turns starting with the OS on or off to match `startWithOs` (at launch and when Settings
/// change it). Debug builds leave it alone, so a dev run doesn't register the dev binary to
/// start at login. When on, the entry is rewritten every time, so it points at the copy that's
/// running (e.g. the packaged `/usr/bin/klipt-desktop` after a build from the repo set it up).
pub fn apply_autostart(app: &AppHandle, enabled: bool) {
    if cfg!(debug_assertions) {
        return;
    }
    #[cfg(target_os = "linux")]
    let result = autostart_linux::apply(enabled).map_err(|e| e.to_string());
    #[cfg(not(target_os = "linux"))]
    let result = {
        let autostart = app.autolaunch();
        match autostart.is_enabled() {
            _ if enabled => autostart.enable(),
            Ok(false) => Ok(()),
            _ => autostart.disable(),
        }
        .map_err(|e| e.to_string())
    };
    #[cfg(target_os = "linux")]
    let _ = app;
    if let Err(e) = result {
        crate::elog!("klipt: can't {} starting with the OS: {e}", if enabled { "turn on" } else { "turn off" });
    }
}
