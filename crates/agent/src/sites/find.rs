//! Which websites a session's project is running: the ports its folder's processes listen on,
//! each asked once whether it is a website.

use crate::collect::{browser::inside, ctx::Ctx};
use crate::host::cmd::DEFAULT_TIMEOUT;
use crate::sites::forward::send;
use crate::sites::front::{debugging, refused};
use axum::body::Body;
use axum::http::header::{ACCEPT, CONTENT_TYPE, HOST};
use axum::http::Request;
use futures_util::{future::join_all, stream, StreamExt};
use serde::Serialize;
use std::collections::{BTreeMap, HashMap};
use std::net::Ipv4Addr;
use std::ops::RangeInclusive;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::time::{timeout_at, Instant};

#[derive(Debug, Serialize)]
pub struct Found {
    /// `project`, or `device` where a port cannot be matched to a folder.
    pub scope: &'static str,
    pub sites: Vec<Website>,
}

#[derive(Debug, PartialEq, Serialize)]
pub struct Website {
    pub port: u16,
    pub name: String,
}

/// For the page of one port, head and body. All are asked at once.
const ASK: Duration = Duration::from_secs(1);
/// As far into a page as its title is looked for.
const PAGE: usize = 64 * 1024;

/// The websites of the project in `dir`, sorted by port. Nothing about them is logged.
pub async fn find(ctx: &Ctx, dir: &str) -> Found {
    // A process's folder is canonical, so this side must be. A folder that is gone stays as it is.
    let dir = tokio::fs::canonicalize(dir).await.map_or_else(|_| dir.to_string(), |d| d.to_string_lossy().into_owned());
    let (scope, listeners) = if cfg!(target_os = "macos") {
        ("project", through_lsof(ctx, &dir).await)
    } else {
        match tokio::task::spawn_blocking(move || through_proc(&dir)).await.unwrap_or(Some(BTreeMap::new())) {
            Some(listeners) => ("project", listeners),
            // Android shows an app no table of ports.
            None => ("device", accepting(1024..=u16::MAX).await.into_iter().map(|p| (p, String::new())).collect()),
        }
    };
    let sites = join_all(listeners.into_iter().map(|(port, program)| async move {
        if refused(ctx, port).await {
            return None;
        }
        // Both at once: the debugging probe must not add to the second.
        let (page, browser) = tokio::join!(ask(port), debugging(port));
        let title = page.filter(|_| !browser)?;
        let name = title.or_else(|| clean(&program)).unwrap_or_else(|| format!("Port {port}"));
        Some(Website { port, name })
    }))
    .await;
    Found { scope, sites: sites.into_iter().flatten().collect() }
}

/// Port to program, for the processes whose folder is `dir` or under it. `None` without the
/// table of ports. Another user's process cannot be read, and is left out.
fn through_proc(dir: &str) -> Option<BTreeMap<u16, String>> {
    let mut ports = listening(&std::fs::read_to_string("/proc/net/tcp").ok()?);
    ports.extend(listening(&std::fs::read_to_string("/proc/net/tcp6").unwrap_or_default()));
    let mut found = BTreeMap::new();
    for process in std::fs::read_dir("/proc").into_iter().flatten().flatten() {
        let process = process.path();
        if !std::fs::read_link(process.join("cwd")).is_ok_and(|cwd| inside(&cwd.to_string_lossy(), dir)) {
            continue;
        }
        let program = std::fs::read_to_string(process.join("comm")).unwrap_or_default();
        for fd in std::fs::read_dir(process.join("fd")).into_iter().flatten().flatten() {
            let Ok(link) = std::fs::read_link(fd.path()) else { continue };
            let inode = link.to_str().and_then(|l| l.strip_prefix("socket:[")?.strip_suffix(']')?.parse().ok());
            if let Some(&port) = inode.and_then(|inode: u64| ports.get(&inode)) {
                found.entry(port).or_insert_with(|| program.clone());
            }
        }
    }
    Some(found)
}

/// The same for macOS, which has no `/proc`.
async fn through_lsof(ctx: &Ctx, dir: &str) -> BTreeMap<u16, String> {
    // Not `run`: lsof also exits 1 after printing what it found, when one process has just ended.
    let lsof = |args: Vec<String>| async move {
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let out = ctx.runner.run_capped("/usr/sbin/lsof", &args, "sites lsof", DEFAULT_TIMEOUT, 4 << 20).await;
        out.map(|c| c.out).unwrap_or_default()
    };
    let listeners = lsof_listeners(&lsof(["-nP", "-iTCP", "-sTCP:LISTEN", "-Fpcn"].map(String::from).to_vec()).await);
    let pids = listeners.iter().map(|l| l.0.to_string()).collect::<Vec<_>>().join(",");
    if pids.is_empty() {
        return BTreeMap::new();
    }
    // shortcut: lsof writes a byte its locale cannot print as `\xNN`, so such a folder may not
    // match there; decode them when a Mac user's project is missing for it.
    let folders = lsof_folders(&lsof(["-a", "-p", &pids, "-d", "cwd", "-Fpn"].map(String::from).to_vec()).await);
    let mut found = BTreeMap::new();
    for (pid, program, port) in listeners {
        if folders.get(&pid).is_some_and(|folder| inside(folder, dir)) {
            found.entry(port).or_insert(program);
        }
    }
    found
}

/// `None` if `port` holds no website: a page, a redirect (not followed) or a wish to sign in.
/// Only a page that loads names its site, so nothing else is read.
async fn ask(port: u16) -> Option<Option<String>> {
    let end = Instant::now() + ASK;
    let req = Request::get("/").header(HOST, format!("localhost:{port}")).header(ACCEPT, "text/html").body(Body::empty()).ok()?;
    let resp = timeout_at(end, send(port, req)).await.ok()?.ok()?;
    let status = resp.status();
    if matches!(status.as_u16(), 401 | 403) || status.is_redirection() {
        return Some(None);
    }
    let kind = resp.headers().get(CONTENT_TYPE).map_or(&b""[..], |v| v.as_bytes());
    let html = kind.get(..9).is_some_and(|k| k.eq_ignore_ascii_case(b"text/html"));
    if !(status.is_success() && html) {
        return None;
    }
    // Piece by piece: a page that never ends still has a title in what did come.
    let mut body = resp.into_body().into_data_stream();
    let mut page = Vec::new();
    while page.len() < PAGE {
        let Ok(Some(Ok(piece))) = timeout_at(end, body.next()).await else { break };
        page.extend_from_slice(&piece[..piece.len().min(PAGE - page.len())]);
    }
    Some(title(&String::from_utf8_lossy(&page)))
}

/// Every port of `127.0.0.1` in `ports` that accepts, 64 tried at a time, in order.
async fn accepting(ports: RangeInclusive<u16>) -> Vec<u16> {
    stream::iter(ports)
        .map(|port| async move {
            // A stuck server with a full backlog would keep the connection waiting for minutes.
            let connect = TcpStream::connect((Ipv4Addr::LOCALHOST, port));
            tokio::time::timeout(ASK, connect).await.ok()?.ok().map(|_| port)
        })
        .buffered(64)
        .filter_map(std::future::ready)
        .collect()
        .await
}

/// Inode to port, for the listening rows of /proc/net/tcp or tcp6.
fn listening(table: &str) -> HashMap<u64, u16> {
    table
        .lines()
        .filter_map(|line| {
            let row: Vec<&str> = line.split_whitespace().collect();
            let port = u16::from_str_radix(row.get(1)?.rsplit_once(':')?.1, 16).ok()?;
            (*row.get(3)? == "0A").then_some((row.get(9)?.parse().ok()?, port))
        })
        .collect()
}

/// From `lsof -nP -iTCP -sTCP:LISTEN -Fpcn`: pid, program, port.
fn lsof_listeners(out: &str) -> Vec<(i32, String, u16)> {
    let (mut pid, mut program) = (None, "");
    let mut listeners = Vec::new();
    for line in out.lines() {
        if let Some(p) = line.strip_prefix('p') {
            (pid, program) = (p.parse().ok(), "");
        } else if let Some(c) = line.strip_prefix('c') {
            program = c;
        } else if let Some(address) = line.strip_prefix('n') {
            let port = address.rsplit_once(':').and_then(|(_, port)| port.parse().ok());
            if let (Some(pid), Some(port)) = (pid, port) {
                listeners.push((pid, program.to_string(), port));
            }
        }
    }
    listeners
}

/// From `lsof -a -p <pids> -d cwd -Fpn`.
fn lsof_folders(out: &str) -> HashMap<i32, String> {
    let mut pid = None;
    let mut folders = HashMap::new();
    for line in out.lines() {
        if let Some(p) = line.strip_prefix('p') {
            pid = p.parse().ok();
        } else if let (Some(pid), Some(folder)) = (pid, line.strip_prefix('n')) {
            folders.insert(pid, folder.to_string());
        }
    }
    folders
}

/// At most 60 characters, white space collapsed, the five basic entities decoded.
fn title(html: &str) -> Option<String> {
    // Lower-casing ASCII keeps every byte where it was.
    let lower = html.to_ascii_lowercase();
    let tag = lower
        .match_indices("<title")
        .map(|(at, tag)| at + tag.len())
        .find(|&at| lower[at..].starts_with(|c: char| c == '>' || c.is_ascii_whitespace()))?;
    let start = tag + lower[tag..].find('>')? + 1;
    let end = start + lower[start..].find("</title")?;

    // In one pass, so `&amp;lt;` stays what the page shows: `&lt;`.
    let mut parts = html[start..end].split('&');
    let mut text = parts.next().unwrap_or_default().to_string();
    for part in parts {
        let entities = [("amp;", '&'), ("lt;", '<'), ("gt;", '>'), ("quot;", '"'), ("apos;", '\''), ("#39;", '\''), ("#x27;", '\'')];
        let (c, rest) = entities.iter().find_map(|&(name, c)| Some((c, part.strip_prefix(name)?))).unwrap_or(('&', part));
        text.push(c);
        text.push_str(rest);
    }
    clean(&text)
}

/// What a page or a program calls itself, as the menu shows it: nothing that could turn the row
/// around or hide in it, white space collapsed, at most 60 characters.
fn clean(name: &str) -> Option<String> {
    let hidden = |c: char| {
        // Controls, the marks that set the writing direction, and two that take no room.
        let marks = matches!(c, '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
        c.is_control() || marks || matches!(c, '\u{200b}' | '\u{feff}')
    };
    let shown: String = name.chars().filter(|&c| c.is_whitespace() || !hidden(c)).collect();
    let words = shown.split_whitespace().collect::<Vec<_>>().join(" ");
    let short: String = words.chars().take(60).collect();
    (!short.is_empty()).then(|| short.trim_end().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio::time::timeout;

    #[test]
    fn only_listening_rows_count_and_their_port_is_hex() {
        let v4 = "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
            \x20  0: 0100007F:1435 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 41234 1 0 100 0 0 10 0\n\
            \x20  1: 0100007F:1F90 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 41235 1 0 20 4 30 10 -1\n";
        assert_eq!(listening(v4), HashMap::from([(41234, 5173)]));
        let v6 = "  sl  local_address                         remote_address                        st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n\
            \x20  0: 00000000000000000000000000000000:22B8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 555 1 0 100 0 0 10 0\n";
        assert_eq!(listening(v6), HashMap::from([(555, 8888)]));
        assert!(listening("").is_empty() && listening("garbage\nmore garbage here\n").is_empty());
    }

    #[test]
    fn lsof_names_each_listener_and_its_folder() {
        let out = "p123\ncpython3\nf3\nn*:5173\np456\ncnode\nf19\nn127.0.0.1:3000\nf20\nn[::1]:8888\n";
        let row = |pid, program: &str, port| (pid, program.to_string(), port);
        assert_eq!(lsof_listeners(out), [row(123, "python3", 5173), row(456, "node", 3000), row(456, "node", 8888)]);
        let out = "p123\nfcwd\nn/Users/x/shop\np456\nfcwd\nn/Users/x/my shop\n";
        assert_eq!(lsof_folders(out), HashMap::from([(123, "/Users/x/shop".into()), (456, "/Users/x/my shop".into())]));
        assert!(lsof_listeners("").is_empty() && lsof_folders("").is_empty());
    }

    #[test]
    fn a_title_is_short_plain_text() {
        let is = |html: &str, want: &str| assert_eq!(title(html).as_deref(), Some(want), "{html}");
        is("<html><head><title>\n My  shop &amp; co </title>", "My shop & co");
        is("<TITLE lang=en>Shop</TITLE>", "Shop");
        is("<title>&lt;b&gt; &quot;a&quot; &apos;b&#39; &amp;lt; & &nbsp;</title>", "<b> \"a\" 'b' &lt; & &nbsp;");
        is("<title>Pat&#x27;s shop</title>", "Pat's shop");
        is(&format!("<title>{}</title>", "é".repeat(200)), &"é".repeat(60));
        // Nothing that could turn the row around or hide in it.
        is("<title>a\u{202e}b\u{7}c\u{200f}d\u{2066}e\u{0}</title>", "abcde");
        is("<title>a \u{200f} b</title>", "a b");
        is("<titlebar>no</titlebar><title>yes</title>", "yes");
        for none in ["", "<p>no title", "<title>unclosed", "<title", "<title>  \u{202e} </title>"] {
            assert_eq!(title(none), None, "{none:?}");
        }
    }

    /// A port that says `answer` to whoever asks and then says no more, holding on. The
    /// receiver gets what was asked, once the other side gives the connection up.
    async fn saying(answer: impl Into<Vec<u8>>) -> (u16, mpsc::UnboundedReceiver<String>) {
        let answer = answer.into();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let (closed, is_closed) = mpsc::unbounded_channel();
        tokio::spawn(async move {
            loop {
                let (mut s, _) = listener.accept().await.unwrap();
                let (answer, closed) = (answer.clone(), closed.clone());
                tokio::spawn(async move {
                    let mut buf = [0; 4096];
                    let n = s.read(&mut buf).await.unwrap_or(0);
                    let asked = String::from_utf8_lossy(&buf[..n]).into_owned();
                    // The asker may hang up before it has all of it.
                    let _ = s.write_all(&answer).await;
                    while s.read(&mut buf).await.is_ok_and(|n| n > 0) {}
                    let _ = closed.send(asked);
                });
            }
        });
        (port, is_closed)
    }

    fn page(status: &str, kind: &str, body: &str) -> String {
        format!("HTTP/1.1 {status}\r\ncontent-type: {kind}\r\ncontent-length: {}\r\n\r\n{body}", body.len())
    }

    #[tokio::test]
    async fn a_website_answers_with_a_page_a_redirect_or_a_sign_in() {
        let shop = "<title>Shop</title>";
        let (elsewhere, _closed) = saying(page("200 OK", "text/html", shop)).await;
        let moved = page(&format!("302 Found\r\nlocation: http://127.0.0.1:{elsewhere}/"), "text/html", "<title>Redirecting...</title>");
        for (answer, want) in [
            (page("200 OK", "text/html", shop), Some(Some("Shop"))),
            (page("200 OK", "Text/HTML; charset=utf-8", "hi"), Some(None)),
            (page("401 Unauthorized", "text/html", "<title>401 Unauthorized</title>"), Some(None)),
            (page("403 Forbidden", "text/plain", ""), Some(None)),
            (moved, Some(None)),
            (page("200 OK", "application/json", "{}"), None),
            (page("404 Not Found", "text/html", shop), None),
            (page("500 Internal Server Error", "text/html", shop), None),
            ("SSH-2.0-OpenSSH\r\n\r\n".into(), None),
        ] {
            let (port, _closed) = saying(answer.clone()).await;
            assert_eq!(ask(port).await, want.map(|t| t.map(String::from)), "{answer}");
        }
    }

    #[tokio::test]
    async fn a_port_is_asked_for_its_front_page_as_localhost() {
        let (port, mut closed) = saying(page("200 OK", "text/html", "")).await;
        ask(port).await;
        let asked = timeout(Duration::from_secs(1), closed.recv()).await.unwrap().unwrap().to_ascii_lowercase();
        assert!(asked.starts_with("get / http/1.1\r\n"), "{asked}");
        assert!(asked.contains(&format!("\r\nhost: localhost:{port}\r\n")) && asked.contains("\r\naccept: text/html\r\n"), "{asked}");
    }

    #[tokio::test]
    async fn a_port_that_never_stops_costs_a_second_and_64_kib() {
        const HEAD: &str = "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\n\r\n";
        let far = format!("{HEAD}{}<title>too far</title>", " ".repeat(64 * 1024));
        let huge = format!("{HEAD}<title>{}</title>", "x".repeat(4 << 20));
        for (case, answer, want) in [
            ("never answers", String::new(), None),
            ("half a head", "HTTP/1.1 200 OK\r\n".into(), None),
            ("a page without end", format!("{HEAD}<title>Stream</title>"), Some(Some("Stream".to_string()))),
            ("a title past the first 64 KiB", far, Some(None)),
            ("a title of megabytes", huge, Some(None)),
        ] {
            let (port, mut closed) = saying(answer).await;
            let got = timeout(Duration::from_secs(2), ask(port)).await.expect(case);
            assert_eq!(got, want, "{case}");
            timeout(Duration::from_secs(1), closed.recv()).await.unwrap_or_else(|_| panic!("{case}: still connected"));
        }
    }

    #[tokio::test]
    async fn every_port_that_accepts_is_found_without_proc() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let open = listener.local_addr().unwrap().port();
        let closed = TcpListener::bind("127.0.0.1:0").await.unwrap().local_addr().unwrap().port();
        assert_eq!(accepting(open..=open).await, [open]);
        assert_eq!(accepting(closed..=closed).await, [] as [u16; 0]);
        let around = accepting(open.saturating_sub(100)..=open.saturating_add(100)).await;
        assert!(around.contains(&open) && around.is_sorted(), "{around:?}");
    }

    #[cfg(any(target_os = "linux", target_os = "macos"))]
    mod running {
        use super::*;
        use crate::host::{cmd::Runner, init::Host, log::LogBuffer, sample::Sampler};
        use std::path::{Path, PathBuf};
        use std::sync::Arc;
        use tokio::io::{AsyncBufReadExt, BufReader};
        use tokio::process::Child;

        /// Listens and never accepts. It ends when the test lets go of its stdin.
        const SILENT: &str = "import socket, sys\n\
            s = socket.create_server(('127.0.0.1', 0))\n\
            print('on port', s.getsockname()[1], flush=True)\n\
            sys.stdin.read()";
        const NOT_HTTP: &str = "import socket\n\
            s = socket.create_server(('127.0.0.1', 0))\n\
            print('on port', s.getsockname()[1], flush=True)\n\
            while True:\n\
            \x20   c = s.accept()[0]\n\
            \x20   c.sendall(b'220 ready\\r\\n')\n\
            \x20   c.close()";
        /// Says who connected, one line each.
        const RECORDING: &str = "import socket\n\
            s = socket.create_server(('127.0.0.1', 0))\n\
            print('on port', s.getsockname()[1], flush=True)\n\
            while True:\n\
            \x20   c, peer = s.accept()\n\
            \x20   print(peer[1], flush=True)\n\
            \x20   c.close()";
        /// The web server, its socket held by a second process too, as a forking server's is.
        const FORKING: &str = "import http.server, os, sys\n\
            s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), http.server.SimpleHTTPRequestHandler)\n\
            if os.fork() == 0:\n\
            \x20   sys.stdin.read()\n\
            \x20   os._exit(0)\n\
            print('on port', s.server_port, flush=True)\n\
            s.serve_forever()";

        /// Answers every request with the status and the title it was started with.
        const TITLED: &str = "import http.server, sys\n\
            class H(http.server.BaseHTTPRequestHandler):\n\
            \x20   def do_GET(self):\n\
            \x20       self.send_response(int(sys.argv[1]))\n\
            \x20       self.send_header('Content-Type', 'text/html')\n\
            \x20       self.end_headers()\n\
            \x20       self.wfile.write(('<title>%s</title>' % sys.argv[2]).encode())\n\
            s = http.server.ThreadingHTTPServer(('127.0.0.1', 0), H)\n\
            print('on port', s.server_port, flush=True)\n\
            s.serve_forever()";

        /// A project's folder with what is in it, and a context that reads its port map there.
        fn project(tag: &str, files: &[(&str, &str)]) -> (PathBuf, Ctx) {
            let root = std::env::temp_dir().join(format!("cdash-find-{tag}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&root);
            std::fs::create_dir_all(root.join("shop")).unwrap();
            for (file, text) in files {
                let file = root.join(file);
                std::fs::create_dir_all(file.parent().unwrap()).unwrap();
                std::fs::write(file, text).unwrap();
            }
            let log = Arc::new(LogBuffer::new());
            let path = std::env::var("PATH").unwrap_or_default();
            let host = Host { runner: Runner::new(path.clone(), Arc::clone(&log)), log, path, sampler: std::sync::Mutex::new(Sampler::new()) };
            let ctx = Ctx::new(host, root.clone(), None);
            (root, ctx)
        }

        /// `python3 -u` in `cwd`, and the port it says it is on. Dropping the child kills it.
        async fn python(ctx: &Ctx, cwd: &Path, args: &[&str]) -> (Child, u16) {
            let args = [&["-u"], args].concat();
            let mut child = ctx.runner.spawn_piped("python3", &args, cwd).unwrap();
            // Borrowed: a test may read on.
            let mut lines = BufReader::new(child.stdout.as_mut().unwrap()).lines();
            let line = timeout(Duration::from_secs(20), lines.next_line()).await.unwrap().unwrap().unwrap();
            let port = line.split(" port ").nth(1).and_then(|s| s.split_whitespace().next()).unwrap();
            (child, port.parse().unwrap())
        }

        async fn web(ctx: &Ctx, cwd: &Path) -> (Child, u16) {
            python(ctx, cwd, &["-m", "http.server", "0", "--bind", "127.0.0.1"]).await
        }

        /// macOS calls it `Python`.
        fn is_python(name: &str) -> bool {
            name.to_ascii_lowercase().starts_with("python")
        }

        fn site(port: u16, name: &str) -> Website {
            Website { port, name: name.into() }
        }

        async fn sites(ctx: &Ctx, dir: &Path) -> Vec<Website> {
            let found = find(ctx, dir.to_str().unwrap()).await;
            assert_eq!(found.scope, "project");
            found.sites
        }

        #[tokio::test]
        async fn lists_what_runs_in_the_folder_or_under_it() {
            let (root, ctx) = project("under", &[
                ("shop/index.html", "<title>My shop</title>"),
                ("shop/web/index.html", "no title"),
                ("shop-2/index.html", "<title>Beside</title>"),
            ]);
            let shop = root.join("shop");
            let (_a, a) = web(&ctx, &shop).await;
            let (_b, b) = web(&ctx, &shop.join("web")).await;
            let (_c, c) = web(&ctx, &root.join("shop-2")).await;
            let found = sites(&ctx, &shop).await;
            assert_eq!(found.iter().map(|s| s.port).collect::<Vec<_>>(), [a.min(b), a.max(b)], "by port, and not {c}");
            let name = |port| found.iter().find(|s| s.port == port).unwrap().name.as_str();
            assert_eq!(name(a), "My shop");
            assert!(is_python(name(b)), "the program's name, not {}", name(b));
            assert_eq!(sites(&ctx, &shop.join("web")).await.len(), 1);

            std::os::unix::fs::symlink(&shop, root.join("link")).unwrap();
            assert_eq!(sites(&ctx, &root.join("link")).await, found);
            assert!(sites(&ctx, &root.join("gone")).await.is_empty());
        }

        #[tokio::test]
        async fn only_a_page_that_loads_names_its_site() {
            let (root, ctx) = project("named", &[]);
            let shop = root.join("shop");
            let (_a, a) = python(&ctx, &shop, &["-c", TITLED, "302", "Redirecting..."]).await;
            let (_b, b) = python(&ctx, &shop, &["-c", TITLED, "401", "401 Unauthorized"]).await;
            let found = sites(&ctx, &shop).await;
            assert_eq!(found.iter().map(|s| s.port).collect::<Vec<_>>(), [a.min(b), a.max(b)]);
            assert!(found.iter().all(|s| is_python(&s.name)), "{found:?}");
        }

        #[tokio::test]
        async fn a_port_held_twice_is_listed_once() {
            let (root, ctx) = project("forking", &[("shop/index.html", "<title>Forks</title>")]);
            let (_a, a) = python(&ctx, &root.join("shop"), &["-c", FORKING]).await;
            assert_eq!(sites(&ctx, &root.join("shop")).await, [site(a, "Forks")]);
        }

        #[tokio::test]
        async fn what_is_no_website_is_left_out_within_two_seconds() {
            let (root, ctx) = project("others", &[
                ("shop/index.html", "<title>Shop</title>"),
                ("shop/browser/json/version", r#"{"webSocketDebuggerUrl":"ws://localhost/devtools/browser/x"}"#),
            ]);
            let shop = root.join("shop");
            let (_a, a) = web(&ctx, &shop).await;
            let (_silent, _) = python(&ctx, &shop, &["-c", SILENT]).await;
            let (_other, _) = python(&ctx, &shop, &["-c", NOT_HTTP]).await;
            let (_browser, _) = web(&ctx, &shop.join("browser")).await;
            let (mut recording, mapped) = python(&ctx, &shop, &["-c", RECORDING]).await;
            std::fs::write(root.join("cdash-browsers.json"), format!(r#"{{"/elsewhere":{mapped}}}"#)).unwrap();
            // The two seconds hold on Linux: on macOS `lsof` takes its own time first.
            let limit = Duration::from_secs(if cfg!(target_os = "linux") { 2 } else { 15 });
            let found = timeout(limit, sites(&ctx, &shop)).await.unwrap();
            assert_eq!(found, [site(a, "Shop")]);

            // Connections are taken in turn, so ours is heard of first only if none came before.
            let ours = tokio::net::TcpStream::connect(("127.0.0.1", mapped)).await.unwrap();
            let mut lines = BufReader::new(recording.stdout.as_mut().unwrap()).lines();
            let first = timeout(Duration::from_secs(5), lines.next_line()).await.unwrap().unwrap().unwrap();
            assert_eq!(first, ours.local_addr().unwrap().port().to_string(), "the mapped port was connected to");
        }
    }
}
