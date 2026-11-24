use cdash_relay::{serve, Config};

#[tokio::main]
async fn main() {
    let cfg = match Config::from_env() {
        Ok(c) => c,
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(2);
        }
    };
    // Held, not dropped: dropping it would stop the server.
    let _bound = match serve(cfg).await {
        Ok(b) => {
            println!("cdash-relay {} on http://{}", env!("CARGO_PKG_VERSION"), b.addr);
            b
        }
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    };
    std::future::pending::<()>().await;
}
