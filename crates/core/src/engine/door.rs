//! Where the server listens, changed while it runs ("Allow other devices on
//! the network"): the switch opens or closes the way in from the network at
//! once, nobody has to start Tessera again. The socket itself belongs to
//! `tessera-server`, which moves it when asked here ([`DoorMove`]).

use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::time::Duration;

use tokio::sync::{mpsc, oneshot};

use super::*;

/// How long the server may take to move its socket.
const MOVE_TIME: Duration = Duration::from_secs(5);

/// The wish to listen at `to` from now on; `done` hears how it went. Nobody
/// waits any more when `done` is closed: then nothing must move.
pub struct DoorMove {
    pub to: SocketAddr,
    pub done: oneshot::Sender<std::io::Result<()>>,
}

#[derive(Default)]
pub(super) struct Door {
    /// The running server's ear; also makes one move wait for another.
    server: tokio::sync::Mutex<Option<mpsc::Sender<DoorMove>>>,
    /// The `--bind` this server was started with, if any.
    given: RwLock<Option<String>>,
}

impl Engine {
    /// Record where `tessera serve` listens, for pairing links, and the
    /// `--bind` it was started with (a background service always has one).
    pub fn set_listen_addr(&self, bind: &str, given: Option<&str>) {
        *self.0.listen.write() = Some(bind.to_string());
        *self.0.door.given.write() = given.map(str::to_string);
    }

    /// The running server takes over moving its socket.
    pub async fn door(&self) -> mpsc::Receiver<DoorMove> {
        let (tx, rx) = mpsc::channel(1);
        *self.0.door.server.lock().await = Some(tx);
        rx
    }
}

/// This computer reaches Tessera at 127.0.0.1 with either address: programs
/// here that know the running server go on finding it.
fn moves_live(from: &str, to: SocketAddr) -> bool {
    let plain = |ip: IpAddr| ip == Ipv4Addr::LOCALHOST || ip == Ipv4Addr::UNSPECIFIED;
    from.parse::<SocketAddr>()
        .is_ok_and(|from| from.port() == to.port() && plain(from.ip()) && plain(to.ip()))
}

impl Inner {
    /// Listen at `to`: now where that is possible, else from the next start.
    pub(super) async fn set_bind(&self, to: SocketAddr) -> Result<(), ApiError> {
        let server = self.door.server.lock().await;
        let before = self.config.read().server.clone();
        self.save_bind(to.to_string(), {
            let given = self.door.given.read().clone();
            given.or(before.bind_instead_of.clone())
        })?;
        let from = self.listen.read().clone();
        let Some((server, from)) = server.as_ref().zip(from) else {
            return Ok(());
        };
        if from == to.to_string() || !moves_live(&from, to) {
            return Ok(());
        }
        let (done, moved) = oneshot::channel();
        let asked = server.try_send(DoorMove { to, done }).is_ok();
        let error = match tokio::time::timeout(MOVE_TIME, moved).await {
            _ if !asked => "the server is busy".to_string(),
            Ok(Ok(Ok(()))) => {
                *self.listen.write() = Some(to.to_string());
                return Ok(());
            }
            Ok(Ok(Err(e))) => e.to_string(),
            _ => "it took too long".to_string(),
        };
        // Nothing changed, so nothing is saved either.
        self.save_bind(before.bind, before.bind_instead_of)?;
        tracing::warn!("couldn't listen on {to}: {error}");
        Err(ApiError::new(
            ErrorCode::Internal,
            format!("Tessera couldn't change who may connect ({error}). Try again."),
        ))
    }

    fn save_bind(&self, bind: String, instead_of: Option<String>) -> Result<(), ApiError> {
        let mut c = self.config.write();
        c.server.bind_instead_of = instead_of.filter(|b| *b != bind);
        c.server.bind = bind;
        c.save(&self.paths).map_err(internal)
    }

    /// Where the next start listens.
    pub(super) fn next_bind(&self) -> String {
        let given = self.door.given.read().clone();
        self.config.read().server.start_bind(given)
    }
}
