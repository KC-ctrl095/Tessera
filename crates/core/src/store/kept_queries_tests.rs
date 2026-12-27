//! Queries that are asked again and again are compiled once.

use super::*;
use std::sync::atomic::Ordering::Relaxed;

/// All that this connection keeps (and four more: those of `search.rs` that
/// its reader asks).
const SOURCES: [&str; 6] = [
    include_str!("../store.rs"),
    include_str!("history.rs"),
    include_str!("job_runs.rs"),
    include_str!("notify.rs"),
    include_str!("search.rs"),
    include_str!("usage.rs"),
];

#[test]
fn every_kept_query_has_its_place() {
    let kept = SOURCES.map(|s| s.matches(".prepare_cached(").count());
    let kept: usize = kept.iter().sum();
    assert!((20..=KEPT_QUERIES).contains(&kept), "{kept} queries");

    let store = Store::in_memory().unwrap();
    let compiled = store.count_compiled();
    let conn = store.conn.lock();
    for round in 1..=2 {
        for n in 0..kept {
            let query = format!("SELECT count(*) + {n} FROM sessions");
            let mut stmt = conn.prepare_cached(&query).unwrap();
            let all: usize = stmt.query_row([], |r| r.get(0)).unwrap();
            assert_eq!(all, n);
        }
        assert_eq!(compiled.load(Relaxed), kept, "round {round}");
    }
}
