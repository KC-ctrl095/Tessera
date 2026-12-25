//! Usage summed by day or hour (`get_usage`).
//!
//! Every model request is a row of `usage`: hundreds of thousands in a busy
//! year. So that a chart over years needn't read them all, rows are summed by
//! the half hour (`usage_sums`) when somebody looks. The sums are only a
//! shortcut: rows that came since, also from an older Tessera, are read one by
//! one until the next time, and `usage` itself never changes.

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, params};
use tessera_proto::{UsageTotals, UtcOffset};

use super::{Store, UsageGroup};

pub(super) const SCHEMA: &str = r#"
CREATE TABLE IF NOT EXISTS usage_sums (
    slot        INTEGER NOT NULL, -- half hours since 1970 (UTC)
    provider    TEXT NOT NULL,
    model       TEXT NOT NULL,
    kind        TEXT NOT NULL,
    fast        INTEGER NOT NULL,
    requests    INTEGER NOT NULL,
    input       INTEGER NOT NULL,
    output      INTEGER NOT NULL,
    cache_read  INTEGER NOT NULL,
    cache_write INTEGER NOT NULL,
    cost        REAL,
    api_cost    REAL,
    -- The tokens of the requests that came with an API cost.
    r_input       INTEGER NOT NULL,
    r_output      INTEGER NOT NULL,
    r_cache_read  INTEGER NOT NULL,
    r_cache_write INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_sums_slot ON usage_sums(slot);
"#;

/// Up to which row of `usage` the sums go (`meta`).
const SUMMED: &str = "usage_summed";
/// Half an hour: the days of nearly all time zones begin with one.
const SLOT: i64 = 1_800_000;
/// Rows summed at a go. In between everybody else gets to the database.
const AT_ONCE: i64 = 10_000;
/// Fewer new rows than this are read one by one.
const FEW: i64 = 2_000;
/// The longest time one read covers, for the same reason as `AT_ONCE`.
const STRETCH: i64 = 56 * 86_400_000;

/// A row of `usage` in the columns of the sums (after the first five).
const ROW: &str = "1, input, output, cache_read, cache_write, cost, api_cost, \
     iif(api_cost IS NULL, 0, input), iif(api_cost IS NULL, 0, output), \
     iif(api_cost IS NULL, 0, cache_read), iif(api_cost IS NULL, 0, cache_write)";
const COLUMNS: &str = "ts, provider, model, kind, fast, requests, input, output, cache_read, cache_write, \
     cost, api_cost, r_input, r_output, r_cache_read, r_cache_write";
/// Unknown costs stay unknown.
const SUMS: &str = "SUM(requests), SUM(input), SUM(output), SUM(cache_read), SUM(cache_write), \
     SUM(cost), SUM(api_cost), SUM(r_input), SUM(r_output), SUM(r_cache_read), SUM(r_cache_write)";

/// The SQL for a usage row's day (`YYYY-MM-DD`, with `hours` also ` HH`): in
/// the device's time zone as `offsets` describe it (see
/// [`Store::usage_groups`]), else this computer's. Only numbers go into it,
/// and the engine checks them first.
pub(super) fn day_sql(offsets: &[UtcOffset], hours: bool) -> String {
    let day = if hours {
        "strftime('%Y-%m-%d %H', "
    } else {
        "date("
    };
    let Some((first, rest)) = offsets.split_first() else {
        return format!("{day}ts / 1000, 'unixepoch', 'localtime')");
    };
    if rest.is_empty() {
        return format!(
            "{day}(ts + {}) / 1000, 'unixepoch')",
            i64::from(first.minutes) * 60_000
        );
    }
    // The latest offset that has begun wins; earlier rows use the first.
    let mut case = String::from("CASE");
    for o in rest.iter().rev() {
        case.push_str(&format!(
            " WHEN ts >= {} THEN {}",
            o.since,
            i64::from(o.minutes) * 60_000
        ));
    }
    case.push_str(&format!(" ELSE {} END", i64::from(first.minutes) * 60_000));
    format!("{day}(ts + ({case})) / 1000, 'unixepoch')")
}

fn summed(conn: &Connection) -> Result<i64> {
    let upto: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key = ?1", [SUMMED], |r| {
            r.get(0)
        })
        .optional()?;
    Ok(upto.and_then(|v| v.parse().ok()).unwrap_or(0))
}

impl Store {
    /// When the first model request was recorded, if any.
    pub fn first_usage(&self) -> Result<Option<u64>> {
        store_call!(self.first_usage());
        let conn = self.conn.lock();
        let ts: Option<i64> = conn.query_row("SELECT MIN(ts) FROM usage", [], |r| r.get(0))?;
        Ok(ts.map(|t| t.max(0) as u64))
    }

    /// Add the rows that came since the last time to the sums.
    fn sum_usage(&self) -> Result<()> {
        loop {
            let conn = self.conn.lock();
            let last: i64 =
                conn.query_row("SELECT IFNULL(MAX(rowid), 0) FROM usage", [], |r| r.get(0))?;
            let mut done = summed(&conn)?;
            if last >= done && last - done < FEW {
                return Ok(());
            }
            let tx = conn.unchecked_transaction()?;
            if last < done {
                // Fewer rows than were summed: another history. Start over.
                tx.execute("DELETE FROM usage_sums", [])?;
                done = 0;
            }
            let upto = last.min(done + AT_ONCE);
            tx.execute(
                &format!(
                    "WITH u({COLUMNS}) AS (SELECT ts, provider, model, kind, fast, {ROW} \
                                           FROM usage WHERE rowid > ?1 AND rowid <= ?2) \
                     INSERT INTO usage_sums SELECT ts / {SLOT}, provider, model, kind, fast, {SUMS} \
                     FROM u GROUP BY 1, 2, 3, 4, 5"
                ),
                [done, upto],
            )?;
            tx.execute(
                "INSERT INTO meta(key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = ?2",
                params![SUMMED, upto.to_string()],
            )?;
            tx.commit()?;
        }
    }

    /// Usage between `from` and `to` (unix ms, inclusive), summed by day,
    /// model, kind and speed, in the order of the days (a day may come in two
    /// parts). Days are the asking device's (`offsets`: its offset
    /// from UTC, in minutes, from each instant on, oldest first, the first
    /// also standing for everything before it), else this computer's own.
    /// With `hours` the days are cut into hours (`YYYY-MM-DD HH`).
    pub fn usage_groups(
        &self,
        from: u64,
        to: u64,
        offsets: &[UtcOffset],
        hours: bool,
    ) -> Result<Vec<UsageGroup>> {
        store_call!(self.usage_groups(from, to, offsets, hours));
        let ends: (Option<i64>, Option<i64>) = self.conn.lock().query_row(
            "SELECT (SELECT MIN(ts) FROM usage), (SELECT MAX(ts) FROM usage)",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        let (Some(first), Some(last)) = ends else {
            return Ok(Vec::new());
        };
        let to = last.min(i64::try_from(to).unwrap_or(i64::MAX));
        // Half hours can stand for their rows where days begin with one.
        let sums = !offsets.is_empty()
            && offsets
                .iter()
                .all(|o| o.minutes % 30 == 0 && o.since as i64 % SLOT == 0);
        if sums {
            self.sum_usage()?;
        }
        let day = day_sql(offsets, hours);
        let stretch = if sums { STRETCH } else { STRETCH / 8 };
        let mut out = Vec::new();
        let mut from = first.max(i64::try_from(from).unwrap_or(i64::MAX));
        while from <= to {
            // Parts meet between two half hours.
            let end = to.min((from + stretch) / SLOT * SLOT - 1);
            self.usage_part(from, end, &day, sums, &mut out)?;
            from = end + 1;
        }
        Ok(out)
    }

    fn usage_part(
        &self,
        from: i64,
        to: i64,
        day: &str,
        sums: bool,
        out: &mut Vec<UsageGroup>,
    ) -> Result<()> {
        let conn = self.conn.lock();
        let done = if sums { summed(&conn)? } else { 0 };
        // The half hours that lie wholly in the period.
        let slots = ((from + SLOT - 1) / SLOT, (to + 1) / SLOT);
        let rows = if done > 0 && slots.0 < slots.1 {
            let (a, b) = (slots.0 * SLOT, slots.1 * SLOT);
            format!(
                "SELECT slot * {SLOT} AS ts, provider, model, kind, fast, requests, input, output, cache_read, \
                        cache_write, cost, api_cost, r_input, r_output, r_cache_read, r_cache_write \
                 FROM usage_sums WHERE slot >= {} AND slot < {} \
                 UNION ALL SELECT ts, provider, model, kind, fast, {ROW} FROM usage \
                 WHERE rowid > {done} AND +ts >= ?1 AND +ts <= ?2 \
                 UNION ALL SELECT ts, provider, model, kind, fast, {ROW} FROM usage \
                 WHERE +rowid <= {done} AND ts >= ?1 AND ts < {a} \
                 UNION ALL SELECT ts, provider, model, kind, fast, {ROW} FROM usage \
                 WHERE +rowid <= {done} AND ts >= {b} AND ts <= ?2",
                slots.0, slots.1
            )
        } else {
            format!(
                "SELECT ts, provider, model, kind, fast, {ROW} FROM usage WHERE ts >= ?1 AND ts <= ?2"
            )
        };
        let mut stmt = conn.prepare(&format!(
            "WITH u({COLUMNS}) AS ({rows}) \
             SELECT {day} AS day, provider, model, kind, fast, {SUMS} \
             FROM u GROUP BY day, provider, model, kind, fast ORDER BY day"
        ))?;
        let groups = stmt.query_map([from, to], |r| {
            let n = |i: usize| r.get::<_, i64>(i).map(|v| v as u64);
            Ok(UsageGroup {
                day: r.get(0)?,
                provider: r.get(1)?,
                model: r.get(2)?,
                kind: r.get(3)?,
                fast: r.get(4)?,
                totals: UsageTotals {
                    requests: n(5)?,
                    input: n(6)?,
                    output: n(7)?,
                    cache_read: n(8)?,
                    cache_write: n(9)?,
                    cost_usd: r.get(10)?,
                    ..Default::default()
                },
                reported: match r.get::<_, Option<f64>>(11)? {
                    Some(cost) => Some((cost, [n(12)?, n(13)?, n(14)?, n(15)?])),
                    None => None,
                },
            })
        })?;
        for g in groups {
            out.push(g?);
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    const DAY: i64 = 86_400_000;

    fn add(s: &Store, rows: impl Iterator<Item = (i64, usize)>) {
        let conn = s.conn.lock();
        let tx = conn.unchecked_transaction().unwrap();
        for (ts, i) in rows {
            tx.execute(
                "INSERT INTO usage(ts, session_id, provider, model, kind, input, output, cache_read, cache_write, cost, api_cost, fast) \
                 VALUES (?1, 's', 'p', ?2, ?3, ?4, 1, 7, 2, ?5, ?6, ?7)",
                params![
                    ts,
                    format!("m{}", i % 4),
                    if i % 5 == 0 { "subagent" } else { "chat" },
                    i as i64,
                    (i % 4 == 1).then_some(0.25),
                    (i % 3 == 0).then_some(0.5),
                    i % 7 == 0,
                ],
            )
            .unwrap();
        }
        tx.commit().unwrap();
    }

    type Numbers = (UsageTotals, Option<(f64, [u64; 4])>);
    /// The groups by their key, the two parts of a day added up.
    fn table(groups: Vec<UsageGroup>) -> BTreeMap<(String, String, String, bool), Numbers> {
        let mut out: BTreeMap<_, Numbers> = BTreeMap::new();
        for g in groups {
            let t = out.entry((g.day, g.model, g.kind, g.fast)).or_default();
            t.0.requests += g.totals.requests;
            t.0.input += g.totals.input;
            t.0.output += g.totals.output;
            t.0.cache_read += g.totals.cache_read;
            t.0.cache_write += g.totals.cache_write;
            if let Some(c) = g.totals.cost_usd {
                *t.0.cost_usd.get_or_insert(0.0) += c;
            }
            if let Some((c, tokens)) = g.reported {
                let r = t.1.get_or_insert((0.0, [0; 4]));
                r.0 += c;
                for (a, b) in r.1.iter_mut().zip(tokens) {
                    *a += b;
                }
            }
        }
        out
    }

    /// The sums say what every single row says, wherever the period begins and
    /// ends, and rows that came after them count too.
    #[test]
    fn usage_sums_say_what_the_rows_say() {
        let dir = tempfile::tempdir().unwrap();
        let s = Store::open(&dir.path().join("t.db")).unwrap();
        let start = 1_780_000_000_000_i64;
        let ts = |i: usize| start + i as i64 * 977_731 % (130 * DAY);
        add(&s, (0..11_000).map(|i| (ts(i), i)));
        let zone = [
            UtcOffset {
                since: 0,
                minutes: 330,
            },
            UtcOffset {
                since: 1_785_002_400_000,
                minutes: 270,
            },
        ];
        let same = |from: i64, to: i64, hours: bool| {
            let mut rows = Vec::new();
            s.usage_part(from, to, &day_sql(&zone, hours), false, &mut rows)
                .unwrap();
            let sums = s
                .usage_groups(from as u64, to as u64, &zone, hours)
                .unwrap();
            assert!(!sums.is_empty() || rows.is_empty());
            assert_eq!(table(sums), table(rows), "{from} to {to}");
        };
        same(start, start + 131 * DAY, false);
        // Ten thousand at a go; the last thousand are too few to sum and are read one by one.
        assert_eq!(summed(&s.conn.lock()).unwrap(), 10_000);
        same(start + 3 * DAY + 12_345, start + 70 * DAY + 999, false);
        same(start + 9 * DAY + 1, start + 10 * DAY, true);
        same(start + 9 * DAY + 60_000, start + 9 * DAY + 120_000, true);
        // A few more: the sums stay, the new rows are read one by one.
        add(&s, (0..500).map(|i| (ts(i * 3) + 7, i)));
        same(start, start + 131 * DAY, false);
        assert_eq!(summed(&s.conn.lock()).unwrap(), 10_000);
        // Many more: summed too, whatever wrote them.
        add(&s, (0..2_000).map(|i| (ts(i * 5) + 9, i)));
        same(start + DAY, start + 131 * DAY, false);
        assert_eq!(summed(&s.conn.lock()).unwrap(), 13_500);
        // Another history in the same place.
        s.conn.lock().execute("DELETE FROM usage", []).unwrap();
        assert!(
            s.usage_groups(0, u64::MAX, &zone, false)
                .unwrap()
                .is_empty()
        );
        add(&s, (0..30).map(|i| (ts(i), i)));
        same(start, start + 131 * DAY, false);
    }

    /// Where days begin at a quarter to the hour (Nepal), every row is read.
    #[test]
    fn usage_days_begin_at_any_quarter_hour() {
        let s = Store::in_memory().unwrap();
        // 18:15 UTC is midnight there.
        let midnight = 1_780_000_000_000_i64 / DAY * DAY + 18 * 3_600_000 + 15 * 60_000;
        add(
            &s,
            (0..2_500).map(|i| (midnight + i as i64 % 2 * 60_000 - 30_000, 1)),
        );
        let nepal = [UtcOffset {
            since: 0,
            minutes: 345,
        }];
        let days = s.usage_groups(0, u64::MAX, &nepal, false).unwrap();
        let requests: Vec<u64> = days.iter().map(|g| g.totals.requests).collect();
        assert_eq!(requests, [1_250, 1_250]);
        assert_eq!(summed(&s.conn.lock()).unwrap(), 0);
    }
}
