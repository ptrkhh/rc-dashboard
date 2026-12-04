//! With the `av1` feature: SVT-AV1 from source, and the shim in src/collect/av1.c.

fn main() {
    println!("cargo:rerun-if-changed=build.rs");
    #[cfg(feature = "av1")]
    av1();
}

#[cfg(feature = "av1")]
fn av1() {
    let src = hwcodec_svt_av1_src::source_dir();
    let lib = cmake::Config::new(&src)
        .profile("Release") // a debug build encodes far too slowly to stream
        .define("BUILD_SHARED_LIBS", "OFF")
        .define("BUILD_APPS", "OFF")
        .define("BUILD_TESTING", "OFF")
        .define("LOG_QUIET", "ON")
        .define("EXCLUDE_HASH", "ON") // the bundled source is not a git checkout
        .define("SVT_AV1_LTO", "OFF") // rustc's linker cannot read the C compiler's LTO objects
        .define("CMAKE_INSTALL_LIBDIR", "lib")
        // Its default is inside the source, which every build of every target
        // shares: a rebuild with nothing to recompile installed whichever
        // target's library was written there last.
        .define("CMAKE_OUTPUT_DIRECTORY", std::path::Path::new(&std::env::var_os("OUT_DIR").unwrap()).join("bin"))
        .build();
    // The shim first: a static library must follow the one that calls it.
    cc::Build::new().file("src/collect/av1.c").include(src.join("Source/API")).compile("cdash_av1");
    println!("cargo:rerun-if-changed=src/collect/av1.c");
    println!("cargo:rustc-link-search=native={}", lib.join("lib").display());
    println!("cargo:rustc-link-lib=static=SvtAv1Enc");
}
