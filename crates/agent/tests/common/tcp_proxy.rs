//! A TCP forwarder a test can pause, cut and point elsewhere, so the agent's tunnel
//! can be starved, dropped and moved to another relay without the relay knowing.
//! Also `black_hole`, a server that takes a connection and never says a word.
//!
//! Included with `#[path]` by the suites that need it.
#![allow(dead_code)]

use std::io::Read;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::tcp::{OwnedReadHalf, OwnedWriteHalf};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;
use tokio::task::JoinHandle;

pub struct TcpProxy {
    pub addr: SocketAddr,
    target: Arc<Mutex<SocketAddr>>,
    paused: watch::Sender<bool>,
    /// Bumped to cut every connection made before it.
    epoch: watch::Sender<u64>,
    accepting: JoinHandle<()>,
}

impl TcpProxy {
    pub async fn start(target: SocketAddr) -> TcpProxy {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let target = Arc::new(Mutex::new(target));
        let (paused, _) = watch::channel(false);
        let (epoch, _) = watch::channel(0u64);
        let accepting = {
            let (target, paused, epoch) = (Arc::clone(&target), paused.clone(), epoch.clone());
            tokio::spawn(async move {
                while let Ok((client, _)) = listener.accept().await {
                    // Subscribed before the target is read: a `retarget` in between
                    // cuts this connection instead of leaving it on the old target.
                    let cut = epoch.subscribe();
                    let to = *target.lock().unwrap();
                    tokio::spawn(connection(client, to, paused.subscribe(), cut));
                }
            })
        };
        TcpProxy {
            addr,
            target,
            paused,
            epoch,
            accepting,
        }
    }

    /// Stop or resume forwarding. Sockets stay open and nothing is dropped: what
    /// arrives meanwhile waits and goes through on resume.
    pub fn pause(&self, on: bool) {
        self.paused.send_replace(on);
    }

    /// Cut every connection; new ones go to `target`.
    pub fn retarget(&self, target: SocketAddr) {
        *self.target.lock().unwrap() = target;
        self.epoch.send_modify(|e| *e += 1);
    }
}

impl Drop for TcpProxy {
    fn drop(&mut self) {
        self.accepting.abort();
    }
}

async fn connection(
    client: TcpStream,
    to: SocketAddr,
    paused: watch::Receiver<bool>,
    mut cut: watch::Receiver<u64>,
) {
    let Ok(server) = TcpStream::connect(to).await else {
        return;
    };
    let (cr, cw) = client.into_split();
    let (sr, sw) = server.into_split();
    let both = async { tokio::join!(forward(cr, sw, paused.clone()), forward(sr, cw, paused)) };
    // Whichever way this ends, the halves are dropped and both sockets close.
    tokio::select! {
        _ = both => {}
        _ = cut.changed() => {}
    }
}

async fn forward(
    mut from: OwnedReadHalf,
    mut to: OwnedWriteHalf,
    mut paused: watch::Receiver<bool>,
) {
    let mut buf = vec![0u8; 16 << 10];
    loop {
        if paused.wait_for(|p| !*p).await.is_err() {
            return;
        }
        let n = match from.read(&mut buf).await {
            Ok(n) if n > 0 => n,
            _ => break,
        };
        // Read just before the pause: held until it ends.
        if paused.wait_for(|p| !*p).await.is_err() || to.write_all(&buf[..n]).await.is_err() {
            return;
        }
    }
    let _ = to.shutdown().await;
}

/// A listener that accepts every connection and reads nothing back, with the count
/// of connections so far. It runs on plain threads, so it outlives the test's runtime
/// and one can serve every test of a binary.
pub fn black_hole() -> (SocketAddr, Arc<AtomicUsize>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let addr = listener.local_addr().unwrap();
    let accepted = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&accepted);
    std::thread::spawn(move || {
        while let Ok((mut s, _)) = listener.accept() {
            count.fetch_add(1, Ordering::SeqCst);
            // Ends when the dialler gives up and closes its side.
            std::thread::spawn(move || while matches!(s.read(&mut [0u8; 256]), Ok(n) if n > 0) {});
        }
    });
    (addr, accepted)
}
