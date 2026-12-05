use tauri::{Manager, Runtime, WebviewWindowBuilder};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum WebviewProfile {
    V0,
    V1,
    V2,
    V3,
}

pub(crate) const PRODUCTION: WebviewProfile = WebviewProfile::V2;

pub(crate) fn resolve_profile(value: Option<&str>) -> WebviewProfile {
    match value.map(str::to_ascii_lowercase).as_deref() {
        Some("v0") => WebviewProfile::V0,
        Some("v1") => WebviewProfile::V1,
        Some("v2") => WebviewProfile::V2,
        Some("v3") => WebviewProfile::V3,
        _ => PRODUCTION,
    }
}

impl WebviewProfile {
    pub(crate) fn additional_browser_args(self) -> String {
        // The builder replaces Wry's default args instead of appending to them.
        let mut args =
            String::from("--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection");
        if self != Self::V0 {
            args.push_str(" --disable-gpu-shader-disk-cache --disable-background-networking --disable-component-update");
        }
        args.push_str(match self {
            Self::V0 | Self::V1 => "",
            Self::V2 => " --disable-gpu",
            Self::V3 => " --in-process-gpu",
        });
        args
    }
}

pub(crate) fn apply<R: Runtime, M: Manager<R>>(
    builder: WebviewWindowBuilder<'_, R, M>,
) -> WebviewWindowBuilder<'_, R, M> {
    builder.additional_browser_args(
        &resolve_profile(std::env::var("ARR_WEBVIEW_PROFILE").ok().as_deref())
            .additional_browser_args(),
    )
}
