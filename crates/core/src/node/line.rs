//! What a machine tells the server in order, without a way there and back
//! between one message and the next: a command's output and its result, a
//! terminal's. The server handles a machine's messages one after the other,
//! so all it takes is that they leave in order.

use std::sync::Arc;
use std::time::Duration;

use tessera_proto::Request;
use tokio::sync::{Semaphore, mpsc};
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use super::Link;

/// What may be on its way without an answer, of all commands and terminals
/// together. Everything else on the connection waits behind it: a letter's
/// echo half a second at 2 Mbit/s. A server 150 ms there and back away still
/// gets about 7 Mbit/s.
const BYTES: usize = 128 << 10;
/// …and in messages. The client has 128 places for all the connection
/// carries, so that none of these ever waits for one: that keeps their order
/// (`Link::call`).
pub const MESSAGES: usize = 48;
/// Up to this size (a letter's echo) a message waits for no bytes.
const SMALL: usize = 1 << 10;

/// One connection to the server, with the room its commands and terminals
/// share. (Both parts serve who waits longest first.)
pub(super) struct Line {
    link: Arc<dyn Link>,
    bytes: Arc<Semaphore>,
    messages: Arc<Semaphore>,
}

impl Line {
    pub fn new(link: Arc<dyn Link>) -> Arc<Self> {
        Arc::new(Self {
            link,
            bytes: Arc::new(Semaphore::new(BYTES)),
            messages: Arc::new(Semaphore::new(MESSAGES)),
        })
    }

    /// `req` (about `bytes` long) leaves as soon as there is room, behind
    /// all that left before. Then nothing takes it back: the connection ends
    /// when a message breaks off.
    pub async fn send(&self, req: Request, bytes: usize) {
        // (Never closed.)
        let bytes = match bytes {
            ..=SMALL => None,
            _ => {
                let many = bytes.min(BYTES) as u32;
                Some(self.bytes.clone().acquire_many_owned(many).await)
            }
        };
        let message = self.messages.clone().acquire_owned().await;
        let mut call = self.link.call(req);
        // The first look gives it its place on the connection (`Link::call`),
        // also when tokio would like this task to pause.
        let first = tokio::task::unconstrained(&mut call);
        if futures::poll!(std::pin::pin!(first)).is_pending() {
            tokio::spawn(async move {
                // An error: the connection is going, and what ran for it too.
                let _ = call.await;
                drop((bytes, message));
            });
        }
    }
}

/// Output goes out in pieces of about this size at most.
pub(super) const PIECE: usize = 16 << 10;
/// What a command prints in quick succession goes out together, this often:
/// sooner than a screen can show it.
const EVERY: Duration = Duration::from_millis(10);
/// So long a command that has ended waits for its output to leave, and this
/// stands there instead of the rest.
const LATE: Duration = Duration::from_secs(5);
const CUT: &str = "\n[The connection was too slow for the rest of this output]\n";

/// Sends a command's live output, until `LATE` after the command has
/// `ended`. Says whether there was any.
pub(super) async fn live_output(
    line: Arc<Line>,
    call_id: String,
    mut rx: mpsc::UnboundedReceiver<(String, &'static str)>,
    ended: CancellationToken,
) -> bool {
    let send = |chunk: String, stream: &str| {
        let bytes = chunk.len();
        let piece = Request::NodeProgress {
            call_id: call_id.clone(),
            chunk,
            stream: Some(stream.into()),
        };
        line.send(piece, bytes)
    };
    let mut late = std::pin::pin!(async {
        ended.cancelled().await;
        tokio::time::sleep(LATE).await;
    });
    let mut any = false;
    let mut next = None;
    let mut wait_until = Instant::now();
    loop {
        if next.is_none() {
            next = tokio::select! {
                biased;
                more = rx.recv() => more,
                () = &mut late => None,
            };
        }
        let Some((mut chunk, stream)) = next.take() else {
            return any;
        };
        while chunk.len() < PIECE {
            match tokio::time::timeout_at(wait_until, rx.recv()).await {
                Ok(Some((more, s))) if s == stream => chunk.push_str(&more),
                // The two streams stay in the order they came in.
                Ok(other) => {
                    next = other;
                    break;
                }
                Err(_) => break,
            }
        }
        wait_until = Instant::now() + EVERY;
        any = true;
        tokio::select! {
            biased;
            () = &mut late => {
                send(CUT.into(), stream).await;
                return true;
            }
            () = send(chunk, stream) => {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::future::BoxFuture;
    use parking_lot::Mutex;
    use serde_json::Value;
    use tessera_proto::ApiError;

    /// Writes down what leaves (whose it is, its text). It has places like
    /// the client; each answer waits for a permit.
    struct Far {
        left: Arc<Mutex<Vec<(String, String)>>>,
        places: Arc<Semaphore>,
        answers: Arc<Semaphore>,
    }

    impl Far {
        fn new() -> Arc<Self> {
            Arc::new(Self {
                left: Arc::default(),
                places: Arc::new(Semaphore::new(1000)),
                answers: Arc::new(Semaphore::new(0)),
            })
        }
        fn bytes(&self) -> usize {
            self.left.lock().iter().map(|(_, t)| t.len()).sum()
        }
        fn of(&self, id: &str) -> String {
            let left = self.left.lock();
            left.iter()
                .filter(|(i, _)| i == id)
                .map(|(_, t)| t.as_str())
                .collect()
        }
    }

    impl Link for Far {
        fn call(&self, req: Request) -> BoxFuture<'static, Result<Value, ApiError>> {
            let (left, places, answers) =
                (self.left.clone(), self.places.clone(), self.answers.clone());
            Box::pin(async move {
                let _place = places.acquire().await.unwrap();
                if let Request::NodeProgress { call_id, chunk, .. } = req {
                    left.lock().push((call_id, chunk));
                }
                answers.acquire().await.unwrap().forget();
                Ok(Value::Null)
            })
        }
    }

    type Feed = mpsc::UnboundedSender<(String, &'static str)>;

    /// A command `id` whose output goes along `line`.
    fn output(line: &Arc<Line>, id: &str) -> (Feed, tokio::task::JoinHandle<bool>) {
        let (tx, live, _) = ending_output(line, id);
        (tx, live)
    }

    fn ending_output(
        line: &Arc<Line>,
        id: &str,
    ) -> (Feed, tokio::task::JoinHandle<bool>, CancellationToken) {
        let (tx, rx) = mpsc::unbounded_channel();
        let ended = CancellationToken::new();
        let live = live_output(line.clone(), id.into(), rx, ended.clone());
        (tx, tokio::spawn(live), ended)
    }

    fn echo(text: &str) -> Request {
        Request::NodeProgress {
            call_id: "echo".into(),
            chunk: text.into(),
            stream: None,
        }
    }

    async fn a_moment() {
        tokio::time::sleep(EVERY * 2).await;
    }

    /// All of it is on its way, though nothing was answered yet.
    async fn all_left(live: tokio::task::JoinHandle<bool>) {
        let any = tokio::time::timeout(Duration::from_secs(60), live).await;
        assert!(any.expect("it waits for an answer").unwrap());
    }

    #[tokio::test(start_paused = true)]
    async fn a_piece_leaves_before_the_one_before_is_answered() {
        let far = Far::new();
        let (tx, live) = output(&Line::new(far.clone()), "c");
        for line in ["one", "two", "three"] {
            tx.send((line.into(), "stdout")).unwrap();
            a_moment().await;
        }
        drop(tx);
        all_left(live).await;
        let left: Vec<_> = far.left.lock().iter().map(|(_, t)| t.clone()).collect();
        assert_eq!(left, ["one", "two", "three"]);
    }

    #[tokio::test(start_paused = true)]
    async fn quick_pieces_leave_together_and_the_streams_keep_their_order() {
        let far = Far::new();
        let (tx, live) = output(&Line::new(far.clone()), "c");
        for i in 0..1000 {
            tx.send((format!("{i} "), "stdout")).unwrap();
        }
        tx.send(("oops".into(), "stderr")).unwrap();
        tx.send(("on".into(), "stdout")).unwrap();
        drop(tx);
        all_left(live).await;
        let left: Vec<_> = far.left.lock().iter().map(|(_, t)| t.clone()).collect();
        let all: String = (0..1000).map(|i| format!("{i} ")).collect();
        assert_eq!(left, [all.as_str(), "oops", "on"]);
    }

    /// However many commands run: whatever else goes over the connection
    /// never waits behind more, a letter's echo passes what waits for room,
    /// and who waits longest is next.
    #[tokio::test(start_paused = true)]
    async fn all_of_them_share_one_room() {
        let far = Far::new();
        let line = Line::new(far.clone());
        let ids = ["a", "b", "c", "d"];
        let all: Vec<String> = (0..25).map(|n| format!("{n:<PIECE$}")).collect();
        let lives = ids.map(|id| {
            let (tx, live) = output(&line, id);
            for piece in &all {
                tx.send((piece.clone(), "stdout")).unwrap();
            }
            live
        });
        a_moment().await;
        assert_eq!(far.bytes(), BYTES);
        let letter = line.send(echo("x"), 1);
        tokio::time::timeout(EVERY, letter).await.expect("it waits");
        assert_eq!(far.of("echo"), "x");
        // (The first of them had all the room.)
        for _ in 0..2 * ids.len() {
            far.answers.add_permits(1);
            a_moment().await;
        }
        for id in &ids[1..] {
            assert_eq!(far.of(id).len(), 2 * PIECE);
        }
        far.answers.add_permits(1000);
        for live in lives {
            all_left(live).await;
        }
        for id in ids {
            assert!(far.of(id) == all.concat(), "{id} came in another order");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn output_a_slow_connection_leaves_out_is_named() {
        let far = Far::new();
        let (tx, live, ended) = ending_output(&Line::new(far.clone()), "c");
        for _ in 0..100 {
            tx.send(("x".repeat(PIECE), "stdout")).unwrap();
        }
        drop(tx);
        a_moment().await;
        ended.cancel();
        let end = Instant::now();
        all_left(live).await;
        assert!((LATE..LATE + EVERY).contains(&end.elapsed()));
        assert_eq!(far.of("c"), format!("{}{CUT}", "x".repeat(BYTES)));
    }

    /// What a command left running may hold its output open.
    #[tokio::test(start_paused = true)]
    async fn nothing_is_named_when_nothing_is_missing() {
        let far = Far::new();
        let (tx, live, ended) = ending_output(&Line::new(far.clone()), "c");
        tx.send(("done".into(), "stdout")).unwrap();
        ended.cancel();
        all_left(live).await;
        assert_eq!(far.of("c"), "done");
        drop(tx);
    }

    #[tokio::test(start_paused = true)]
    async fn so_many_messages_and_no_more_are_on_their_way() {
        let far = Far::new();
        let line = Line::new(far.clone());
        for _ in 0..MESSAGES {
            let sent = line.send(echo("x"), 1);
            tokio::time::timeout(EVERY, sent).await.expect("it waits");
        }
        let mut one_more = std::pin::pin!(line.send(echo("y"), 1));
        let early = tokio::time::timeout(EVERY, &mut one_more).await;
        assert!(early.is_err());
        assert_eq!(far.bytes(), MESSAGES);
        far.answers.add_permits(1);
        one_more.await;
        assert_eq!(far.bytes(), MESSAGES + 1);
    }

    #[tokio::test(start_paused = true)]
    async fn a_message_larger_than_the_room_takes_all_of_it() {
        let far = Far::new();
        let line = Line::new(far.clone());
        let large = line.send(echo("large"), 2 * BYTES);
        tokio::time::timeout(EVERY, large).await.expect("it waits");
        let next = line.send(echo("next"), SMALL + 1);
        assert!(tokio::time::timeout(EVERY, next).await.is_err());
        assert_eq!(far.of("echo"), "large");
    }

    /// Tokio lets a busy task pause now and then, also in the middle of
    /// finding its place: the message after it could then come first.
    #[tokio::test(start_paused = true)]
    async fn a_message_has_its_place_whatever_the_task_did_before() {
        let far = Far::new();
        far.answers.add_permits(1000);
        let line = Line::new(far.clone());
        for busy in 0..200 {
            // (A new turn: whatever tokio allows in one, some `busy` is just
            // before its end.)
            tokio::task::yield_now().await;
            for _ in 0..busy {
                tokio::task::consume_budget().await;
            }
            line.send(echo("x"), 1).await;
            assert_eq!(far.bytes(), busy + 1);
        }
    }
}
