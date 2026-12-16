//! A local client can finish writing its complete request with FIN and
//! still read the reply. Hyper normally cancels immediately on EOF. Give
//! pending replies a short flush window, while bounding how long a vanished
//! client can hold a connection slot. Resets and other errors stay immediate.
use std::{
    io,
    pin::Pin,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    io::{AsyncRead, AsyncWrite, ReadBuf},
    net::TcpStream,
    time::{Sleep, sleep},
};

pub(super) struct LocalStream {
    stream: TcpStream,
    eof: Option<Pin<Box<Sleep>>>,
}
impl LocalStream {
    pub(super) fn new(stream: TcpStream) -> Self {
        Self { stream, eof: None }
    }
}
impl AsyncRead for LocalStream {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if self.eof.is_none() {
            let before = buf.filled().len();
            std::task::ready!(Pin::new(&mut self.stream).poll_read(cx, buf))?;
            if buf.filled().len() != before || buf.remaining() == 0 {
                return Poll::Ready(Ok(()));
            }
        }
        self.eof
            .get_or_insert_with(|| Box::pin(sleep(Duration::from_millis(250))))
            .as_mut()
            .poll(cx)
            .map(Ok)
    }
}
impl AsyncWrite for LocalStream {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.stream).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.stream).poll_shutdown(cx)
    }
}
