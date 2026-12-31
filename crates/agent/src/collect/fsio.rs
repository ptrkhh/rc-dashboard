use std::fs::File;
use std::io;
use std::path::{Path, PathBuf};
use tokio::io::{AsyncReadExt, AsyncSeekExt};

/// Only the tail of a transcript is ever wanted, and a transcript has no upper
/// size. Mirrors `TAIL_BYTES` in `lib/collect.js:64`.
pub const TAIL_BYTES: u64 = 128 * 1024;

/// Read a whole file, or `None` if it cannot be read for any reason.
/// Mirrors `readIf` (`lib/collect.js:29`).
pub async fn read_if(file: &Path) -> Option<String> {
    tokio::fs::read_to_string(file).await.ok()
}

/// `read_if` for a file of lines, where bytes that are no text cost at most their own line.
pub async fn read_lossy(file: &Path) -> Option<String> {
    let bytes = tokio::fs::read(file).await.ok()?;
    Some(String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned()))
}

/// Read at most the last `max` bytes of a file. A cut mid-character yields
/// U+FFFD, exactly as Node's `buf.toString('utf8')` did.
pub async fn read_tail(file: &Path, max: u64) -> Option<String> {
    let mut fh = tokio::fs::File::open(file).await.ok()?;
    let size = fh.metadata().await.ok()?.len();
    let start = size.saturating_sub(max);
    if start > 0 {
        fh.seek(std::io::SeekFrom::Start(start)).await.ok()?;
    }
    let mut buf = Vec::new();
    // `take` and not a bare `read_to_end`: the seek offset comes from a stat
    // taken moments earlier, and a live `claude` appends between the two. The
    // cap has to be on the read, or a session dumping tool output mid-poll is
    // buffered whole.
    fh.take(max).read_to_end(&mut buf).await.ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

/// Write-then-rename. A reader either sees the old file or the new one, never
/// a half-written one. `tmp_suffix` is a parameter because Node used two
/// different ones and both are observable on disk: `.cdash.tmp` for
/// `~/.claude.json` (`lib/collect.js:121`) and `.tmp` for the places file
/// (`lib/places.js:30`).
pub async fn write_atomic(file: &Path, contents: &str, tmp_suffix: &str) -> std::io::Result<()> {
    let mut tmp = file.as_os_str().to_os_string();
    tmp.push(tmp_suffix);
    let tmp = PathBuf::from(tmp);
    tokio::fs::write(&tmp, contents).await?;
    tokio::fs::rename(&tmp, file).await
}

/// `write_atomic` for secrets: the temp file is born 0600 (a stale one is
/// removed first, so an old mode cannot survive), then renamed over `file`.
/// Once this returned, a power loss brings back neither the old file nor half
/// of the new one, where the file system can sync: a schedule whose run was
/// forgotten would start it again.
pub async fn write_atomic_private(file: &Path, contents: &str) -> std::io::Result<()> {
    let tmp = write_private(file, contents, ".tmp").await?;
    let synced = tokio::fs::File::open(&tmp).await?.sync_all().await;
    synced.or_else(|e| if cannot_sync(&e) { Ok(()) } else { Err(e) })?;
    tokio::fs::rename(&tmp, file).await?;
    // The new name: the file is there all the same.
    if let Ok(dir) = tokio::fs::File::open(file.parent().unwrap_or(file)).await {
        let _ = dir.sync_all().await;
    }
    Ok(())
}

/// Whether the file system has no sync at all, such as a network share on a Mac.
/// Any other error can be a write that failed and shows only now: a full disk.
fn cannot_sync(e: &io::Error) -> bool {
    // By number: `ErrorKind::Unsupported` may not cover both of a Mac's ENOTSUP and EOPNOTSUPP.
    e.raw_os_error().is_some_and(|code| [libc::ENOTSUP, libc::EOPNOTSUPP, libc::EINVAL, libc::ENOSYS].contains(&code))
}

/// `write_atomic` for a file of the user's: it keeps its mode, and a new one is private.
pub async fn write_atomic_keeping_mode(file: &Path, contents: &str, tmp_suffix: &str) -> std::io::Result<()> {
    let tmp = write_private(file, contents, tmp_suffix).await?;
    if let Ok(old) = tokio::fs::metadata(file).await {
        tokio::fs::set_permissions(&tmp, old.permissions()).await?;
    }
    tokio::fs::rename(&tmp, file).await
}

/// A temp file beside `file` that only its owner can read.
async fn write_private(file: &Path, contents: &str, tmp_suffix: &str) -> std::io::Result<PathBuf> {
    use tokio::io::AsyncWriteExt;
    let mut tmp = file.as_os_str().to_os_string();
    tmp.push(tmp_suffix);
    let tmp = PathBuf::from(tmp);
    let _ = tokio::fs::remove_file(&tmp).await;
    let mut opts = tokio::fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    opts.mode(0o600);
    let mut fh = opts.open(&tmp).await?;
    fh.write_all(contents.as_bytes()).await?;
    fh.flush().await?;
    Ok(tmp)
}

/// `Ok(None)`: another open file description holds the lock, in this process or
/// another (`flock` locks belong to the open file, so two agents in one test
/// process exclude each other too). Closing the file frees it.
pub fn try_lock(path: &Path) -> io::Result<Option<File>> {
    use std::os::unix::fs::OpenOptionsExt;
    let f = std::fs::OpenOptions::new().write(true).create(true).truncate(false).mode(0o600).open(path)?;
    match rustix::fs::flock(&f, rustix::fs::FlockOperation::NonBlockingLockExclusive) {
        Ok(()) => Ok(Some(f)),
        Err(rustix::io::Errno::WOULDBLOCK) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tempdir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("cdash-fsio-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[tokio::test]
    async fn a_lock_is_taken_once_until_the_file_is_dropped() {
        let f = tempdir("lock").join("a.lock");
        let held = try_lock(&f).unwrap().expect("a free lock");
        assert!(try_lock(&f).unwrap().is_none());
        drop(held);
        // Another test's fork holds the descriptor for a moment, until its exec.
        crate::chat::tmux_io::tests::eventually("it is free again", || try_lock(&f).unwrap().is_some()).await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn write_atomic_private_leaves_a_0600_file() {
        use std::os::unix::fs::PermissionsExt;
        let f = tempdir("private").join("k.json");
        std::fs::write(&f, "old").unwrap();
        std::fs::set_permissions(&f, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_atomic_private(&f, "one").await.unwrap();
        write_atomic_private(&f, "two").await.unwrap();
        assert_eq!(std::fs::read_to_string(&f).unwrap(), "two");
        assert_eq!(std::fs::metadata(&f).unwrap().permissions().mode() & 0o777, 0o600);
    }

    #[test]
    fn only_a_file_system_that_cannot_sync_is_forgiven() {
        let forgiven = |code| cannot_sync(&io::Error::from_raw_os_error(code));
        assert!([libc::ENOTSUP, libc::EOPNOTSUPP, libc::EINVAL, libc::ENOSYS].into_iter().all(forgiven));
        assert!(![libc::ENOSPC, libc::EDQUOT, libc::EIO].into_iter().any(forgiven), "a write that failed");
        assert!(!cannot_sync(&io::Error::other("no number")));
    }

    #[tokio::test]
    async fn read_if_returns_none_for_a_missing_file() {
        assert_eq!(read_if(Path::new("/no/such/cdash-file")).await, None);
    }

    #[tokio::test]
    async fn read_tail_returns_a_whole_short_file() {
        let dir = tempdir("short");
        let f = dir.join("a.jsonl");
        tokio::fs::write(&f, "hello\n").await.unwrap();
        assert_eq!(read_tail(&f, TAIL_BYTES).await.as_deref(), Some("hello\n"));
    }

    #[tokio::test]
    async fn read_tail_reads_only_the_last_128_kib() {
        // The bound exists because a long session's transcript can be tens of
        // MiB and only the last assistant turn is wanted.
        let dir = tempdir("long");
        let f = dir.join("big.jsonl");
        let filler = "x".repeat(TAIL_BYTES as usize);
        tokio::fs::write(&f, format!("HEAD{filler}TAIL")).await.unwrap();

        let got = read_tail(&f, TAIL_BYTES).await.unwrap();
        assert_eq!(got.len(), TAIL_BYTES as usize);
        assert!(got.ends_with("TAIL"));
        assert!(!got.contains("HEAD"), "the head of an oversized file must not be read");
    }

    #[tokio::test]
    async fn read_tail_caps_a_file_that_grows_after_the_stat() {
        // The seek offset is chosen from a stat; by the time the read runs the
        // file is longer. Only a cap on the read itself survives that.
        let dir = tempdir("growing");
        let f = dir.join("live.jsonl");
        tokio::fs::write(&f, "x".repeat(1024)).await.unwrap();

        let mut fh = tokio::fs::File::open(&f).await.unwrap();
        let size = fh.metadata().await.unwrap().len();
        let start = size.saturating_sub(TAIL_BYTES);
        tokio::fs::write(&f, "x".repeat(4 * TAIL_BYTES as usize)).await.unwrap();

        if start > 0 {
            fh.seek(std::io::SeekFrom::Start(start)).await.unwrap();
        }
        let mut buf = Vec::new();
        fh.take(TAIL_BYTES).read_to_end(&mut buf).await.unwrap();
        assert_eq!(buf.len() as u64, TAIL_BYTES);
    }

    #[tokio::test]
    async fn write_atomic_leaves_no_temp_file_behind() {
        let dir = tempdir("atomic");
        let f = dir.join("places.json");
        write_atomic(&f, "{\"a\":1}", ".tmp").await.unwrap();
        assert_eq!(tokio::fs::read_to_string(&f).await.unwrap(), "{\"a\":1}");
        assert!(!dir.join("places.json.tmp").exists(), "temp file must be renamed, not left");
    }

    #[tokio::test]
    async fn write_atomic_replaces_existing_content_wholesale() {
        let dir = tempdir("replace");
        let f = dir.join("x.json");
        write_atomic(&f, "old", ".cdash.tmp").await.unwrap();
        write_atomic(&f, "new", ".cdash.tmp").await.unwrap();
        assert_eq!(tokio::fs::read_to_string(&f).await.unwrap(), "new");
    }
}
