//! Lets the window's muted videos start on their own while the system is in power-saver mode.
//!
//! In power-saver mode (GLib's power profile monitor) WebKitGTK refuses to start any video without
//! a click, `autoplay` and `play()` alike, so the clip cards' hover previews never played on a
//! machine in that mode. WebKit's `MediaUserGestureInheritsFromDocument` feature lets the page's
//! own permission stand in for the click: with it, the previews start (tested on WebKitGTK 2.54
//! in power-saver mode; without it, NotAllowedError).
//!
//! The feature API (`webkit_settings_get_all_features`, WebKitGTK 2.42) is newer than the bindings
//! Tauri uses, and older systems may not have it, so it's looked up at run time: there it's
//! skipped and previews just don't play in power-saver mode.

use std::ffi::{c_char, c_int, c_void, CStr};

use tauri::WebviewWindow;

const FEATURE: &CStr = c"MediaUserGestureInheritsFromDocument";

type GetAllFeatures = unsafe extern "C" fn() -> *mut c_void;
type ListLength = unsafe extern "C" fn(*mut c_void) -> usize;
type ListGet = unsafe extern "C" fn(*mut c_void, usize) -> *mut c_void;
type ListUnref = unsafe extern "C" fn(*mut c_void);
type Identifier = unsafe extern "C" fn(*mut c_void) -> *const c_char;
type SetFeatureEnabled = unsafe extern "C" fn(*mut c_void, *mut c_void, c_int);

/// A function of the already loaded WebKitGTK, if it has one by that name.
fn symbol<T>(name: &CStr) -> Option<T> {
    // SAFETY: dlsym with RTLD_DEFAULT only looks the name up; the caller names the right type.
    let ptr = unsafe { libc::dlsym(libc::RTLD_DEFAULT, name.as_ptr()) };
    // SAFETY: T is always a matching `unsafe extern "C" fn` pointer type.
    (!ptr.is_null()).then(|| unsafe { std::mem::transmute_copy::<*mut c_void, T>(&ptr) })
}

/// Turns the feature on in `window`'s web view settings. Call for every new main window.
pub fn allow_muted_autoplay(window: &WebviewWindow) {
    let result = window.with_webview(|webview| {
        use webkit2gtk::glib::object::ObjectType;
        use webkit2gtk::WebViewExt;
        let Some(settings) = webview.inner().settings() else { return };
        // SAFETY: called on the main thread (with_webview), with a live WebKitSettings.
        let found = unsafe { enable(settings.as_ptr().cast()) };
        if !found {
            crate::elog!("klipt: this WebKitGTK can't start muted videos in power-saver mode (no {FEATURE:?})");
        }
    });
    if let Err(e) = result {
        crate::elog!("klipt: can't reach the web view's settings: {e}");
    }
}

/// Whether the feature was found (and so turned on).
unsafe fn enable(settings: *mut c_void) -> bool {
    let (Some(get_all), Some(len), Some(get), Some(unref), Some(ident), Some(set)) = (
        symbol::<GetAllFeatures>(c"webkit_settings_get_all_features"),
        symbol::<ListLength>(c"webkit_feature_list_get_length"),
        symbol::<ListGet>(c"webkit_feature_list_get"),
        symbol::<ListUnref>(c"webkit_feature_list_unref"),
        symbol::<Identifier>(c"webkit_feature_get_identifier"),
        symbol::<SetFeatureEnabled>(c"webkit_settings_set_feature_enabled"),
    ) else {
        return false;
    };
    let list = get_all();
    if list.is_null() {
        return false;
    }
    let mut found = false;
    for i in 0..len(list) {
        let feature = get(list, i);
        let id = ident(feature);
        if !id.is_null() && CStr::from_ptr(id) == FEATURE {
            set(settings, feature, 1);
            found = true;
            break;
        }
    }
    unref(list);
    found
}
