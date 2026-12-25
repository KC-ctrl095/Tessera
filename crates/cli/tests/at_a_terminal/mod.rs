//! What the tests of sign-ins do at a terminal: read what a program writes there, and how it ends.
use std::time::Duration;

use tessera_core::pty::Spawned;

/// Reads on until `words` are on the screen.
pub async fn until(at: &mut Spawned, screen: &mut String, words: &str) {
    let mut buf = [0; 4096];
    while !screen.contains(words) {
        let n = tokio::time::timeout(Duration::from_secs(60), at.pty.read(&mut buf))
            .await
            .unwrap_or_else(|_| panic!("“{words}” never came: {screen}"))
            .unwrap_or(0);
        assert!(n > 0, "it ended without “{words}”: {screen}");
        screen.push_str(&String::from_utf8_lossy(&buf[..n]));
    }
}

/// Whether it ended well. On a Mac a program that still has words in its terminal stays until they were read, so they
/// are read meanwhile.
pub async fn ended_well(mut at: Spawned, screen: &mut String) -> bool {
    let mut buf = [0; 4096];
    let end = async {
        loop {
            tokio::select! {
                end = at.child.wait() => return end.unwrap().success(),
                read = at.pty.read(&mut buf) => match read.unwrap_or(0) {
                    0 => return at.child.wait().await.unwrap().success(),
                    n => screen.push_str(&String::from_utf8_lossy(&buf[..n])),
                },
            }
        }
    };
    (tokio::time::timeout(Duration::from_secs(60), end).await).expect("it never ended")
}
