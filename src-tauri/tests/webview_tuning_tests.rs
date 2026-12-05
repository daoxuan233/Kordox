#![deny(clippy::unwrap_used, clippy::expect_used)]
#![forbid(unsafe_code)]
#[path = "../src/webview_tuning.rs"]
mod webview_tuning;

use webview_tuning::{resolve_profile, WebviewProfile, PRODUCTION};

#[test]
fn presets_preserve_tauri_defaults_and_only_add_the_selected_flags() {
    let _builder_api = webview_tuning::apply::<tauri::Wry, tauri::AppHandle>;
    let defaults = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection";
    let extra = [
        "--disable-gpu-shader-disk-cache",
        "--disable-background-networking",
        "--disable-component-update",
    ];
    for (name, profile, last) in [
        ("v0", WebviewProfile::V0, None),
        ("v1", WebviewProfile::V1, None),
        ("V2", WebviewProfile::V2, Some("--disable-gpu")),
        ("v3", WebviewProfile::V3, Some("--in-process-gpu")),
    ] {
        assert_eq!(resolve_profile(Some(name)), profile);
        let mut expected = vec![defaults];
        if profile != WebviewProfile::V0 {
            expected.extend(extra);
        }
        expected.extend(last);
        assert_eq!(profile.additional_browser_args(), expected.join(" "));
    }
}

#[test]
fn unknown_values_cannot_add_raw_browser_arguments() {
    assert_eq!(PRODUCTION, WebviewProfile::V2);
    for value in [
        None,
        Some(""),
        Some("v4"),
        Some("v1 --no-sandbox"),
        Some(" v2 "),
    ] {
        assert_eq!(resolve_profile(value), PRODUCTION);
    }
}
