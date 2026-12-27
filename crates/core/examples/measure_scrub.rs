//! Count bare passwords that the usual scrub hides but the argument scrub keeps.
//! Run with `cargo run -p tessera-core --example measure_scrub`.
use rand::{Rng, SeedableRng, rngs::StdRng};
use tessera_core::tools::{scrub_authored, scrub_patterns};

const SEED: u64 = 0x5c_72_75_62;
const PREFIXES: [&str; 4] = [
    "DB_PASSWORD=",
    "  DB_PASSWORD: ",
    "db_password: ",
    "password = ",
];
const SAMPLE: usize = 150_000;

fn count(cell: usize) -> usize {
    let letters = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
    let alphabet = match cell % 3 {
        0 => ('!'..='~').collect::<String>(),
        1 => format!("{letters}!@#$%^&*()-_=+[]{{}}"),
        _ => format!("{letters}.-_"),
    };
    let mut rng = StdRng::seed_from_u64(SEED + cell as u64);
    let prefix = PREFIXES[cell / 3];
    let mut line = String::with_capacity(prefix.len() + 24);
    line.push_str(prefix);
    let mut kept = 0;
    for len in [8, 12, 16, 24] {
        for _ in 0..SAMPLE {
            line.truncate(prefix.len());
            for _ in 0..len {
                line.push(alphabet.as_bytes()[rng.random_range(0..alphabet.len())] as char);
            }
            if scrub_patterns(&line) != line && scrub_authored(&line, false) == line {
                kept += 1;
            }
        }
    }
    kept
}

fn main() {
    println!(
        "Kept per {} passwords (printable, symbols, .-_)",
        SAMPLE * 4
    );
    let jobs: Vec<_> = (0..12)
        .map(|cell| std::thread::spawn(move || count(cell)))
        .collect();
    let mut results = jobs.into_iter().map(|job| job.join().unwrap());
    for prefix in PREFIXES {
        let counts = results.by_ref().take(3).collect::<Vec<_>>();
        println!("{prefix:?} {counts:?}");
    }
}
