/// `inproc_agent` marks the platforms that link `cdash-agent` and run it in
/// process — Linux and macOS. Windows and Android are thin clients: the agent
/// runs in a WSL distro or in Termux, and this crate only speaks HTTP to it.
/// Keep this in step with the `cdash-agent` dependency's target in Cargo.toml.
///
/// `CDASH_AGENT_BIN`, when set to the path of an `aarch64-unknown-linux-musl`
/// `cdash-agent`, embeds that binary for the Android setup screen to hand to
/// Termux. Unset, the app builds without it and the setup screen says so.
fn main() {
    println!("cargo::rustc-check-cfg=cfg(inproc_agent)");
    let os = std::env::var("CARGO_CFG_TARGET_OS").unwrap_or_default();
    if os != "windows" && os != "android" {
        println!("cargo::rustc-cfg=inproc_agent");
    }
    println!("cargo::rerun-if-env-changed=CDASH_AGENT_BIN");
    let out = std::path::PathBuf::from(std::env::var_os("OUT_DIR").expect("cargo sets OUT_DIR"))
        .join("cdash-agent.bin");
    match std::env::var_os("CDASH_AGENT_BIN") {
        // Copied rather than `include_bytes!`d from its own path so that a
        // build without it still compiles — the empty file is what the setup
        // screen reports as "no agent bundled".
        Some(src) => {
            // release.sh rebuilds the agent in place, so the variable never
            // changes between runs; the file itself has to be watched.
            println!("cargo::rerun-if-changed={}", std::path::Path::new(&src).display());
            std::fs::copy(&src, &out).map(drop)
        }
        None => std::fs::write(&out, []),
    }
    .expect("staging the bundled agent");
    // An app manifest makes every app command need a permission: the bundled
    // page gets them all (capabilities/main.json), a computer's page only what
    // `servers::REMOTE_COMMANDS` grants it at run time.
    let manifest = tauri_build::AppManifest::new().commands(&COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest)).expect("tauri-build")
}

/// Every command in `generate_handler!` (src/lib.rs), and every one in capabilities/main.json.
const COMMANDS: [&str; 29] = [
    "server_start",
    "server_stop",
    "server_state",
    "api_request",
    "agent_base",
    "profiles_list",
    "profile_save",
    "profile_delete",
    "profile_activate",
    "agent_handoff",
    "agent_build",
    "host_platform",
    "open_external",
    "notify_get",
    "notify_set",
    "notify_clear",
    "system_bars",
    "notify_take_open",
    "local_choose",
    "local_remove",
    "servers_state",
    "account_sign_in",
    "account_sign_out",
    "account_refresh",
    "account_pairing_code",
    "account_rename",
    "account_remove",
    "computer_open",
    "servers_open",
];
