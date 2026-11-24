use futures_util::{Sink, Stream};
use std::io;
use std::pin::Pin;
use std::task::{ready, Context, Poll};
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::time::{Interval, MissedTickBehavior};
use tokio_tungstenite::tungstenite::{Bytes, Message};
use tokio_tungstenite::WebSocketStream;

/// A WebSocket as a byte stream: each write is one Binary message, reads
/// concatenate Binary payloads, Close is EOF.
pub struct WsIo<S> {
    ws: WebSocketStream<S>,
    /// The unread rest of the last Binary message.
    left: Bytes,
    ping: Option<Interval>,
    heard: bool,
}

impl<S> WsIo<S> {
    /// With `ping`, sends a Ping every interval and fails the read side with
    /// `TimedOut` when nothing arrived since the previous one.
    pub fn new(ws: WebSocketStream<S>, ping: Option<Duration>) -> Self {
        let ping = ping.map(|every| {
            let mut i = tokio::time::interval(every);
            i.set_missed_tick_behavior(MissedTickBehavior::Delay);
            i
        });
        WsIo { ws, left: Bytes::new(), ping, heard: true }
    }
}

fn io_err(e: tokio_tungstenite::tungstenite::Error) -> io::Error {
    io::Error::other(e)
}

impl<S: AsyncRead + AsyncWrite + Unpin> AsyncRead for WsIo<S> {
    fn poll_read(self: Pin<&mut Self>, cx: &mut Context<'_>, out: &mut ReadBuf<'_>) -> Poll<io::Result<()>> {
        let this = self.get_mut();
        // Same rule as chat/ws.rs: a tick with nothing heard since the last one is a dead peer.
        if let Some(i) = this.ping.as_mut() {
            // `while`, not `if`: only a Pending poll arms the timer's waker, and an idle
            // tunnel has nothing else to wake this reader.
            while i.poll_tick(cx).is_ready() {
                if !std::mem::take(&mut this.heard) {
                    return Poll::Ready(Err(io::ErrorKind::TimedOut.into()));
                }
                // A sink still busy flushing skips this Ping; the next tick judges by `heard` alone.
                if let Poll::Ready(r) = Pin::new(&mut this.ws).poll_ready(cx) {
                    r.and_then(|()| Pin::new(&mut this.ws).start_send(Message::Ping(Bytes::new()))).map_err(io_err)?;
                    if let Poll::Ready(Err(e)) = Pin::new(&mut this.ws).poll_flush(cx) {
                        return Poll::Ready(Err(io_err(e)));
                    }
                }
            }
        }
        loop {
            if !this.left.is_empty() {
                let n = this.left.len().min(out.remaining());
                out.put_slice(&this.left.split_to(n));
                return Poll::Ready(Ok(()));
            }
            match ready!(Pin::new(&mut this.ws).poll_next(cx)) {
                Some(Ok(m)) => {
                    this.heard = true;
                    match m {
                        Message::Binary(b) => this.left = b,
                        // tungstenite queues the Pong itself.
                        Message::Ping(_) | Message::Pong(_) | Message::Frame(_) => {}
                        Message::Text(_) => return Poll::Ready(Err(io::ErrorKind::InvalidData.into())),
                        Message::Close(_) => return Poll::Ready(Ok(())),
                    }
                }
                Some(Err(e)) => return Poll::Ready(Err(io_err(e))),
                None => return Poll::Ready(Ok(())),
            }
        }
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> AsyncWrite for WsIo<S> {
    fn poll_write(self: Pin<&mut Self>, cx: &mut Context<'_>, buf: &[u8]) -> Poll<io::Result<usize>> {
        let ws = &mut self.get_mut().ws;
        ready!(Pin::new(&mut *ws).poll_ready(cx)).map_err(io_err)?;
        Pin::new(ws).start_send(Message::Binary(Bytes::copy_from_slice(buf))).map_err(io_err)?;
        Poll::Ready(Ok(buf.len()))
    }

    fn poll_flush(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().ws).poll_flush(cx).map_err(io_err)
    }

    fn poll_shutdown(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.get_mut().ws).poll_close(cx).map_err(io_err)
    }
}

#[cfg(test)]
mod tests {
    use super::WsIo;
    use std::time::Duration;
    use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt, DuplexStream};
    use tokio_tungstenite::{tungstenite::protocol::Role, WebSocketStream};

    async fn pair(ping: Option<Duration>) -> (WsIo<DuplexStream>, WsIo<DuplexStream>) {
        let (a, b) = duplex(64 * 1024);
        let a = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let b = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        (WsIo::new(a, ping), WsIo::new(b, None))
    }

    #[tokio::test]
    async fn bytes_round_trip() {
        let (mut a, mut b) = pair(None).await;
        let sent: Vec<u8> = (0..200 * 1024).map(|i| (i % 251) as u8).collect();
        let data = sent.clone();
        let writer = tokio::spawn(async move {
            a.write_all(&data).await.unwrap();
            a.flush().await.unwrap();
            a
        });
        let mut got = vec![0; sent.len()];
        b.read_exact(&mut got).await.unwrap();
        assert!(got == sent);
        writer.await.unwrap();
    }

    #[tokio::test]
    async fn close_is_eof() {
        let (mut a, mut b) = pair(None).await;
        a.write_all(b"hi").await.unwrap();
        a.shutdown().await.unwrap();
        let mut got = Vec::new();
        b.read_to_end(&mut got).await.unwrap();
        assert_eq!(got, b"hi");
    }

    #[tokio::test(start_paused = true)]
    async fn silent_peer_times_out() {
        let every = Duration::from_millis(50);
        // The peer never reads, so it never answers a Ping. No `timeout` around the
        // read: its timer would re-poll the read and hide a missing interval waker.
        let (mut a, _silent) = pair(Some(every)).await;
        let reader = tokio::spawn(async move { a.read(&mut [0; 16]).await });
        tokio::time::sleep(every * 3).await;
        assert!(reader.is_finished(), "errors within 3 intervals on its own timer");
        assert_eq!(reader.await.unwrap().unwrap_err().kind(), std::io::ErrorKind::TimedOut);
    }

    #[tokio::test(start_paused = true)]
    async fn idle_reader_keeps_pinging_an_answering_peer() {
        use futures_util::StreamExt;
        let every = Duration::from_millis(50);
        let (a, b) = duplex(64 * 1024);
        let a = WebSocketStream::from_raw_socket(a, Role::Client, None).await;
        let mut b = WebSocketStream::from_raw_socket(b, Role::Server, None).await;
        let mut a = WsIo::new(a, Some(every));
        let reader = tokio::spawn(async move { a.read(&mut [0; 16]).await });
        // Reading is what makes tungstenite send the Pong.
        let pings = tokio::spawn(async move {
            let mut n = 0;
            while let Some(Ok(m)) = b.next().await {
                if m.is_ping() {
                    n += 1;
                }
            }
            n
        });
        tokio::time::sleep(every * 10).await;
        assert!(!reader.is_finished(), "an answering peer is never timed out");
        reader.abort();
        let n = pings.await.unwrap();
        assert!(n >= 9, "one Ping per interval while idle, got {n}");
    }
}
