//! The server's socket, moved while it runs ("Allow other devices on the
//! network"; the wish comes from `tessera_core`'s `engine/door.rs`).

use std::io;
use std::net::SocketAddr;
use std::pin::Pin;
use std::task::{Context, Poll};
use std::time::Duration;

use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
use tokio::net::{TcpListener, TcpStream};
use tokio_util::sync::{CancellationToken, WaitForCancellationFutureOwned};

/// A device that switched itself off still gets the answer.
const GOODBYE: Duration = Duration::from_millis(500);

/// Listen at `to` instead: the listener that counts now, and how it went.
/// Connections already accepted stay. An error only when there is none left.
pub(crate) async fn listen_at(
    old: TcpListener,
    to: SocketAddr,
) -> io::Result<(TcpListener, io::Result<()>)> {
    // Windows and macOS allow it beside the old one, Linux doesn't.
    if let Ok(new) = TcpListener::bind(to).await {
        return Ok((new, Ok(())));
    }
    let back = old.local_addr()?;
    drop(old);
    match TcpListener::bind(to).await {
        Ok(new) => Ok((new, Ok(()))),
        Err(e) => Ok((TcpListener::bind(back).await?, Err(e))),
    }
}

pub(crate) fn end_soon(connections: CancellationToken) {
    tokio::spawn(async move {
        tokio::time::sleep(GOODBYE).await;
        connections.cancel();
    });
}

/// A connection that ends when `cut` is cancelled, also the WebSocket it
/// became. `None`: from this computer, it stays.
pub(crate) struct Cut {
    tcp: TcpStream,
    cut: Option<(CancellationToken, Pin<Box<WaitForCancellationFutureOwned>>)>,
}

impl Cut {
    pub fn new(tcp: TcpStream, cut: Option<CancellationToken>) -> Self {
        let cut = cut.map(|c| (c.clone(), Box::pin(c.cancelled_owned())));
        Self { tcp, cut }
    }

    fn open(&self) -> io::Result<()> {
        match &self.cut {
            Some((c, _)) if c.is_cancelled() => Err(io::ErrorKind::BrokenPipe.into()),
            _ => Ok(()),
        }
    }
}

impl AsyncRead for Cut {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        if let Some((_, cut)) = &mut self.cut
            && cut.as_mut().poll(cx).is_ready()
        {
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.tcp).poll_read(cx, buf)
    }
}

impl AsyncWrite for Cut {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<io::Result<usize>> {
        self.open()?;
        Pin::new(&mut self.tcp).poll_write(cx, buf)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bufs: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        self.open()?;
        Pin::new(&mut self.tcp).poll_write_vectored(cx, bufs)
    }

    fn is_write_vectored(&self) -> bool {
        self.tcp.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.tcp).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use tessera_client::{Client, ServerConfig};
    use tessera_core::config::{Config, Paths};
    use tessera_proto::{PairingCode, Request, SetupStatus};

    use super::*;

    async fn answers(url: &str) -> bool {
        let plain = reqwest::Client::builder().no_proxy().build().unwrap();
        plain
            .get(format!("{url}/api/health"))
            .timeout(Duration::from_secs(3))
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
    }

    async fn paired(engine: &tessera_core::Engine, url: &str) -> Client {
        let code = engine.handle(Request::CreatePairing, None).await.unwrap();
        let code: PairingCode = serde_json::from_value(code).unwrap();
        let urls = [url.to_string()];
        let (_, grant) = tessera_client::pair(&urls, &BTreeMap::new(), &code.code, "Phone")
            .await
            .unwrap();
        let token = grant.token;
        let client = Client::connect(ServerConfig {
            endpoints: urls.to_vec(),
            headers: BTreeMap::new(),
            token,
            server_key: grant.server_key,
        });
        client
            .wait_connected(Duration::from_secs(10))
            .await
            .unwrap();
        client
    }

    /// A server started as a background service: always with the same address.
    async fn started(paths: &Paths) -> (tessera_core::Engine, u16) {
        let engine = tessera_core::Engine::open(paths.clone(), Default::default())
            .await
            .unwrap();
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let here = format!("127.0.0.1:{port}");
        engine.set_listen_addr(&here, Some(&here));
        let router = crate::router(engine.clone(), None).unwrap();
        let moves = Some(engine.door().await);
        tokio::spawn(crate::serve_until(
            listener,
            router,
            moves,
            std::future::pending(),
        ));
        (engine, port)
    }

    async fn listen(engine: &tessera_core::Engine, to: &str) -> SetupStatus {
        let to = Request::SetServerBind { bind: to.into() };
        serde_json::from_value(engine.handle(to, None).await.unwrap()).unwrap()
    }

    /// One press lets a phone in, the next keeps other computers out again;
    /// nobody starts Tessera anew, and this computer stays connected.
    #[tokio::test]
    async fn the_network_opens_and_closes_while_the_server_runs() {
        let dir = tempfile::tempdir().unwrap();
        let paths = Paths::at(dir.path());
        let (engine, port) = started(&paths).await;
        let (here, everywhere) = (format!("127.0.0.1:{port}"), format!("0.0.0.0:{port}"));
        let bind = async |to: &str| listen(&engine, to).await;
        let mine = format!("http://{here}");
        let local = paired(&engine, &mine).await;

        let st = bind(&everywhere).await;
        assert!(st.lan && !st.restart_needed, "{st:?}");
        assert_eq!(st.bind, everywhere);
        // The next start of the service, with the address it always gets.
        let next = || Config::load(&paths).unwrap().server;
        assert_eq!(next().start_bind(Some(here.clone())), everywhere);
        assert_eq!(next().start_bind(Some("[::1]:1".into())), "[::1]:1");
        assert!(answers(&mine).await);
        assert!(local.call(Request::SetupStatus).await.is_ok());

        // A computer without a network has no other address to try.
        let phone = match tessera_core::util::lan_ip() {
            None => None,
            Some(ip) => {
                let url = format!("http://{ip}:{port}");
                assert!(answers(&url).await, "{url}");
                Some((paired(&engine, &url).await, url))
            }
        };

        let st = bind(&here).await;
        assert!(!st.lan && !st.restart_needed, "{st:?}");
        assert_eq!(next().start_bind(Some(here.clone())), here);
        if let Some((phone, url)) = phone {
            assert!(!answers(&url).await);
            tokio::time::sleep(GOODBYE * 2).await;
            let ask = phone.call(Request::SetupStatus);
            let ask = tokio::time::timeout(Duration::from_secs(3), ask).await;
            assert!(!matches!(ask, Ok(Ok(_))), "its connection had to end");
        }
        assert!(answers(&mine).await);
        assert!(local.call(Request::SetupStatus).await.is_ok());

        // Another port can't be reached by the apps that know this one.
        let st = bind("127.0.0.1:1").await;
        assert!(st.restart_needed && !st.lan, "{st:?}");
        assert!(answers(&mine).await);
    }

    /// Whoever holds every place can't keep the network open.
    #[tokio::test]
    async fn the_network_closes_while_all_places_are_taken() {
        let dir = tempfile::tempdir().unwrap();
        let (engine, port) = started(&Paths::at(dir.path())).await;
        let mine = format!("http://127.0.0.1:{port}");
        assert!(listen(&engine, &format!("0.0.0.0:{port}")).await.lan);
        // A computer without a network has only itself to come from.
        let lan = tessera_core::util::lan_ip();
        let from = lan.unwrap_or(std::net::Ipv4Addr::LOCALHOST.into());
        let mut held = Vec::new();
        for _ in 0..crate::MAX_CONNECTIONS {
            held.push(TcpStream::connect((from, port)).await.unwrap());
        }
        assert!(!answers(&mine).await, "a place was left");

        let st = listen(&engine, &format!("127.0.0.1:{port}")).await;
        assert!(!st.lan && !st.restart_needed, "{st:?}");
        // They are sent away, and this computer gets in again.
        if lan.is_some() {
            tokio::time::sleep(GOODBYE * 2).await;
            assert!(answers(&mine).await);
        }
        drop(held);
        assert!(answers(&mine).await);
    }

    /// Somebody else has the port there: the old address goes on.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn an_address_that_is_taken_changes_nothing() {
        let taken = TcpListener::bind("127.0.0.2:0").await.unwrap();
        let port = taken.local_addr().unwrap().port();
        let old = TcpListener::bind(("127.0.0.1", port)).await.unwrap();
        let to = SocketAddr::from(([0, 0, 0, 0], port));
        let (now, moved) = listen_at(old, to).await.unwrap();
        assert!(moved.is_err());
        assert_eq!(
            now.local_addr().unwrap().to_string(),
            format!("127.0.0.1:{port}")
        );
    }
}
