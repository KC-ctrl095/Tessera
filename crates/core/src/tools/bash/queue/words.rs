//! What a command is, by its words.

use std::hash::{BuildHasher, RandomState};
use std::sync::LazyLock;

use crate::engine::verify::unwrap_command;

mod inside;

/// Programs that hardly use the processor, or only for a moment: they read, move files, wait, or ask a server that
/// does the work elsewhere.
const LIGHT: &[&str] = &[
    ".",
    ":",
    "[",
    "[[",
    "alias",
    "awk",
    "basename",
    "break",
    "cat",
    "cd",
    "chgrp",
    "chmod",
    "chown",
    "cmp",
    "column",
    "comm",
    "continue",
    "cp",
    "crontab",
    "curl",
    "cut",
    "date",
    "declare",
    "df",
    "diff",
    "dig",
    "dirname",
    "docker",
    "du",
    "echo",
    "egrep",
    "exit",
    "export",
    "false",
    "fd",
    "fgrep",
    "file",
    "find",
    "free",
    "fuser",
    "gawk",
    "getent",
    "gh",
    "git",
    "grep",
    "groups",
    "hash",
    "head",
    "host",
    "hostname",
    "id",
    "ip",
    "jobs",
    "journalctl",
    "jq",
    "kill",
    "kubectl",
    "less",
    "ln",
    "local",
    "loginctl",
    "ls",
    "lsblk",
    "lscpu",
    "lsof",
    "man",
    "mkdir",
    "mktemp",
    "mount",
    "mv",
    "nc",
    "netstat",
    "nl",
    "nproc",
    "nslookup",
    "od",
    "paste",
    "pgrep",
    "pidof",
    "ping",
    "pkill",
    "popd",
    "printenv",
    "printf",
    "ps",
    "pushd",
    "pwd",
    "read",
    "readlink",
    "realpath",
    "return",
    "rev",
    "rg",
    "rm",
    "rmdir",
    "scp",
    "sed",
    "seq",
    "set",
    "sftp",
    "shift",
    "shopt",
    "sleep",
    "sort",
    "source",
    "ss",
    "ssh",
    "stat",
    "sync",
    "systemctl",
    "systemd-run",
    "tac",
    "tail",
    "tee",
    "test",
    "tmux",
    "top",
    "touch",
    "tr",
    "trap",
    "tree",
    "true",
    "type",
    "ulimit",
    "umask",
    "uname",
    "uniq",
    "unset",
    "uptime",
    "wait",
    "wc",
    "wget",
    "which",
    "who",
    "whoami",
    "xxd",
    "yes",
    "yq",
];

/// Words of the shell itself, before the program or without one.
const SHELL: &[&str] = &[
    "!", "{", "}", "do", "done", "elif", "else", "esac", "fi", "if", "then", "until", "while",
];

/// Programs that only start another one: which of their options have a value of their own, and how many words come
/// before that other one. (`verify.rs` has more of them. It only guesses, here it must be certain.)
const STARTERS: &[(&str, &str, usize)] = &[
    ("command", "", 0),
    ("env", "uC", 0),
    ("exec", "a", 0),
    ("flock", "wE", 1),
    ("ionice", "cnp", 0),
    ("nice", "n", 0),
    ("nohup", "", 0),
    ("setsid", "", 0),
    ("stdbuf", "ioe", 0),
    ("sudo", "ugpChrtTUDR", 0),
    ("time", "of", 0),
    ("timeout", "ks", 1),
    ("xargs", "InPLdsEa", 0),
];

/// Where a system keeps its programs. Anywhere else one may be called `git` and be anything.
const SYSTEM: &[&str] = &[
    "/bin/",
    "/usr/bin/",
    "/usr/local/bin/",
    "/sbin/",
    "/usr/sbin/",
    "/opt/homebrew/bin/",
];

/// Asked for these alone, any program only says something about itself.
const ABOUT: &[&str] = &["--help", "--version", "-V", "-h", "-version", "version"];

/// Whether nothing in this command line is known to need the processor for long.
pub(super) fn light(command: &str) -> bool {
    inside::read(command).is_some_and(|found| {
        let mut all = found.own.iter().chain(&found.inside);
        all.all(|words| light_program(from_program(words)))
    })
}

/// Whether a command line starts something that runs on when the line is over: `nohup train &`, `systemd-run --user
/// train`. Not where the line itself waits for its end. What a program does without a word nobody can tell.
pub(crate) fn runs_on(command: &str) -> bool {
    // (Most lines have none of these, and aren't taken apart.)
    let signs = ["&", "systemd-run", "setsid", "tmux", "screen", "Start-"];
    if !signs.iter().any(|sign| command.contains(sign)) {
        return false;
    }
    inside::read(command).is_some_and(|found| {
        let mut all = found.own.iter().chain(&found.inside);
        found.runs_on || all.any(|words| lets_go(words))
    })
}

/// A program that starts another one and lets go of it. `words`: a whole command.
fn lets_go(words: &[String]) -> bool {
    let words = words.iter().map(String::as_str).skip_while(|word| {
        SHELL.contains(word) || sets_variable(word) || matches!(*word, "sudo" | "env" | "nohup")
    });
    let words: Vec<&str> = words.collect();
    let Some((program, words)) = words.split_first() else {
        return false;
    };
    // Its own options stand before the other program, some with a word of their own (`-p Nice=5`).
    let mut value = false;
    let own = words.iter().take_while(|word| {
        let own = value || word.starts_with('-');
        value = matches!(
            **word,
            "-p" | "-u" | "-E" | "-M" | "-H" | "-S" | "--unit" | "--property"
        );
        own
    });
    let own: Vec<&str> = own.copied().collect();
    // (Single letters may be one word: `-dmS`.)
    let letter = |words: &[&str], c: char| {
        let mut short = words.iter().filter(|word| !word.starts_with("--"));
        short.any(|word| word.starts_with('-') && word.contains(c))
    };
    match name_of(program) {
        "systemd-run" => {
            let stays = ["--wait", "--pipe", "-P", "--pty", "-t", "--scope", "--help"];
            !own.iter().any(|word| stays.contains(word))
        }
        "setsid" => own.contains(&"--fork") || letter(&own, 'f'),
        "screen" => letter(&own, 'd') && letter(&own, 'm'),
        "tmux" => {
            let new = |word: &&str| matches!(*word, "new" | "new-session");
            words.iter().any(new) && letter(words, 'd')
        }
        "Start-Process" | "Start-Job" => !words.contains(&"-Wait"),
        // What is handed to a shell, also on another computer.
        "bash" | "sh" | "zsh" | "ssh" => words.iter().any(|w| w.contains(' ') && runs_on(w)),
        _ => false,
    }
}

/// Without what stands before the program: words of the shell, variables, and programs that only start it.
fn from_program(mut words: &[String]) -> &[String] {
    while let Some((first, mut rest)) = words.split_first() {
        let starter = STARTERS.iter().find(|(name, ..)| *name == name_of(first));
        if let Some((name, values, more)) = starter {
            while let Some(option) = rest.first().and_then(|word| word.strip_prefix('-')) {
                // `command -v x` only asks where `x` is.
                if *name == "command" && matches!(option, "v" | "V") {
                    return &[];
                }
                // Nobody knows whether the next word belongs to it: `--user git`.
                if option.len() > 1 && option.starts_with('-') && !option.contains('=') {
                    return rest;
                }
                // (`-Hu git`, but `-uroot`.)
                let value = option.find(|c: char| values.contains(c));
                let next = value.is_some_and(|at| at + 1 == option.len());
                rest = &rest[(1 + usize::from(next)).min(rest.len())..];
            }
            rest = &rest[(*more).min(rest.len())..];
        } else if !SHELL.contains(&first.as_str()) && !sets_variable(first) {
            break;
        }
        words = rest;
    }
    words
}

fn name_of(program: &str) -> &str {
    let (folder, name) = program.split_at(program.rfind('/').map_or(0, |at| at + 1));
    if SYSTEM.contains(&folder) {
        name
    } else {
        program
    }
}

fn sets_variable(word: &str) -> bool {
    let of_name = |b: u8| b.is_ascii_alphanumeric() || b"_+[]".contains(&b);
    (word.split_once('=')).is_some_and(|(name, _)| !name.is_empty() && name.bytes().all(of_name))
}

/// `words`: from the program on.
fn light_program(words: &[String]) -> bool {
    let Some((program, words)) = words.split_first() else {
        return true;
    };
    let words: Vec<&str> = words.iter().map(String::as_str).collect();
    match (name_of(program), words.as_slice()) {
        // (`for x do make`, `for ((…)) { make`)
        ("for" | "case" | "select", words) => !words.iter().any(|w| matches!(*w, "do" | "{")),
        ("bash" | "sh", ["-c" | "-lc", script, ..]) => light(script),
        ("node" | "npm" | "pnpm" | "yarn", ["-v"]) => true,
        (_, [word]) if ABOUT.contains(word) => true,
        (program, words) => {
            // (After `--` it is for something else: `cargo run -- --help`.)
            let mut own = words.iter().take_while(|word| **word != "--");
            LIGHT.contains(&program) || own.any(|word| *word == "--help")
        }
    }
}

/// What a command line runs, in a few words: each program that may need the processor, with the first two words after
/// it. `None` for programs whose code is written into the command itself: those have only the name in common.
pub(super) fn alike(command: &str) -> Option<String> {
    // (Without what runs inside of its words.)
    let found = inside::read(command)?;
    let inline = |word: &String| matches!(word.as_str(), "-" | "-c" | "-e" | "-p" | "--eval");
    let mut out = String::new();
    for words in &found.own {
        let words = from_program(words);
        if light_program(words) {
            continue;
        }
        let Some((program, words)) = unwrap_command(words).split_first() else {
            continue;
        };
        if found.with_text || words.first().is_some_and(inline) {
            return None;
        }
        out.push_str(program);
        for word in words.iter().filter(|word| !word.starts_with('-')).take(2) {
            out.push(' ');
            out.push_str(word);
        }
        out.push('\n');
    }
    (!out.is_empty()).then_some(out)
}

/// One number for texts that differ only in the numbers in them. Nobody can read the text again from it.
pub(super) fn number_of(text: &str) -> u64 {
    static HASH: LazyLock<RandomState> = LazyLock::new(RandomState::new);
    let mut digit = false;
    let same: String = text
        .chars()
        .filter_map(|c| {
            let again = std::mem::replace(&mut digit, c.is_ascii_digit());
            match (digit, again) {
                (false, _) => Some(c),
                (true, false) => Some('0'),
                (true, true) => None,
            }
        })
        .collect();
    HASH.hash_one(same)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_that_runs_on_by_itself_is_known() {
        for command in [
            "nohup sh train.sh > train.log 2>&1 &",
            "cd ~/p && nohup python3 train.py > train.log 2>&1 & echo $!",
            "(setsid ./train >/dev/null 2>&1 &)",
            "nohup sh train.sh > train.log 2>&1 &\nsleep 2; pgrep -af train.sh; cat train.log",
            "for i in 1 2 3; do python3 train.py $i & done",
            "pid=$(nohup ./train > log & echo $!)",
            "nohup ./train & sleep 1; kill -0 $! && echo it runs",
            "sudo systemd-run --unit train -p Nice=5 python3 train.py -t 3",
            "systemd-run --user --unit=train sh -c 'cd p && exec python3 train.py > log 2>&1'",
            "setsid -f ./train",
            "tmux new-session -d -s train 'python3 train.py'",
            "tmux new -ds train python3 train.py",
            "screen -dmS train python3 train.py",
            "ssh box 'cd p; nohup ./train > log 2>&1 &'",
            "bash -c \"nohup ./train > log 2>&1 &\"",
            "Start-Process python -ArgumentList train.py",
        ] {
            assert!(runs_on(command), "{command}");
        }
        for command in [
            "python3 train.py",
            "make 2>&1 | tail -5 && echo built",
            "make |& tee log; make &> log",
            "make & make test & wait",
            "sleep 60 & pid=$!; ./look; kill $pid",
            "nohup ./train > log & pid=$!; while kill -0 $pid; do sleep 5; done; tail log",
            "./train > log & tail --pid=$! -f log",
            "systemd-run --user --wait python3 train.py",
            "systemd-run --user --pty -p Nice=5 ./train",
            "systemd-run --scope ./train",
            "tmux ls; screen -ls; tmux kill-session -t train",
            "grep -rn 'nohup x &' docs; echo \"a & b\"",
            "cat > run.sh <<'EOF'\nnohup ./train &\nEOF\nls",
            "ssh box 'tail -3 log'",
            "Start-Process python train.py -Wait",
            "echo '",
        ] {
            assert!(!runs_on(command), "{command}");
        }
    }

    #[test]
    fn commands_that_hardly_use_the_processor_are_known() {
        for command in [
            "git status --short && ls -la src | head -20",
            "cd ~/x; grep -rn 'fn main' . | wc -l",
            "for i in 1 2 3; do curl -s localhost:80/$i; sleep 1; done",
            "if [ -f a ]; then cat a; else echo none; fi",
            "timeout 60 ssh host 'cargo build'",
            "FOO=1 sleep 300 &",
            "while ! nc -z localhost 80; do sleep 1; done",
            "(cd a && git log -3)",
            "cat > notes.md <<'EOF'\ncargo build everything\nEOF\nls notes.md",
            "cat > notes.md <<'EOF'\nuse `make` and $(cargo build)\nEOF",
            "git commit -m \"$(cat <<'EOF'\nFix it (don't ask)\n\nIt's `x`.\nEOF\n)\"",
            "cd \"$(git rev-parse --show-toplevel)\" && git status",
            "git commit -m 'Use `make` here, $(or not)'",
            "ls `git rev-parse --show-toplevel`",
            "echo $((1 + 2)) \"$(date +%s)\"",
            "diff <(sort a) <(sort b)",
            "rg -l foo | xargs -n 1 -I {} sed -i s/a/b/ {}",
            "find . -print0 | xargs -0",
            "# Don't build here\ngit status # but look",
            "node --version && npm -v; cargo test --help | head",
            "echo $((1 << 2)); ls",
            "x=$((1 + $(nproc) * (2 + 3))) && ((x > 3)) && echo $x",
            "for ((i = 0; i < 3; i++)); do sleep 1; done",
            "echo $'it\\'s'; ls",
            "while read -r x; do echo \"$x\"; done < list",
            "{ date; ls; } > log 2>&1; ls &>/dev/null",
            "command -v node; if ! command -v jq >/dev/null; then echo no; fi",
            "case $1 in -h) echo help;; *) date;; esac",
            "case $1 in\n  a) ls ;;\n  *) (cd a; ls) ;;\nesac",
            "for i in 1 2; do timeout -k 5 9 curl -s localhost && break; done",
            "/usr/bin/git status",
            "bash -c 'cd a && ls'; sh -c \"echo it\\'s\"",
            "sudo -n systemctl status x; time -p ls; env | sort",
            "sudo -Hu git git gc; sudo -uroot ls; timeout --signal=KILL 5 curl -s x",
            "cat <<A >a; cat <<\"B C\" >b\nmake\nA\nmake\nB C\nls",
            "cat <<A <<B\nmake\nA\nmake\nB\nls",
            "echo ${x%)}${y#(} ${#x} a#b",
            "cat <<< 'make'; >log",
            "if true; then\n\tcat <<-EOF\n\tmake\n\tEOF\nfi",
        ] {
            assert!(light(command), "{command}");
        }
        for command in [
            "cargo test",
            "cd a && make -j8",
            "python3 check.py | tail -5",
            "echo $(python3 check.py)",
            "for i in 1 2; do ./run.sh $i; done",
            "npx vite build",
            "nice -n 19 node build.mjs",
            "ls && ./configure",
            "echo \"$(cat <<'EOF'\nx\nEOF\npython3 check.py)\"",
            "cat <<EOF\nit's $(python3 check.py)\nEOF",
            "echo `python3 check.py`",
            "ls $(cat a; echo $(python3 check.py))",
            "$(which python3) check.py",
            "diff <(python3 a.py) b",
            "ls *.c | xargs -P 8 -n 1 gcc -c",
            "pytest -v",
            "cat > a <<'EOF'\nx\nEOF\nmake",
            "echo $((1<<2)); make",
            "echo $((1 + $(python3 a.py)))",
            "((cd a; make); ls)",
            "echo $'it\\'s'; make",
            "echo \"it's\" '\"'; make",
            "npx",
            "while read -r x; do make $x; done < list",
            "{ make; } > log",
            "> log make",
            "case $1 in a) make;; esac",
            "case $1 in a) ls;; *) (make);; esac",
            "echo $(case $1 in a) make;; esac)",
            "echo \"$(case $1 in\n a) make;; esac)\"",
            "(case $1 in a) ls;; *) date;; esac; make)",
            "for ((i = 0; i < 3; i++)) { make; }",
            "for i in 1 2; do timeout 5 make; done",
            "./git status",
            "bash -c 'make all'",
            "bash -c $'ls\\nmake'",
            "bash -c \"echo it\\'s; make; echo it\\'s\"",
            "sudo -n make",
            "sudo -Hu git make",
            "sudo --user git make",
            "flock -n lock make",
            "time -p make",
            "env -i make",
            "cargo run -- --help",
            "make ${x%)}",
            "cat <<EOF>a\nx\nEOF\nmake",
            "cat <<'THE END'\nx\nTHE END\nmake",
            "cat <<A <<B\nx\nA\ny\nB\nmake",
            "x=$(cat <<A\nx\nA)\nmake\ncat <<A\ny\nA",
            "x=$(cat <<A\nx\nA )\nmake\ncat <<A\ny\nA",
            "cat <<A\n A\necho '\nA\nmake\necho 'a'",
            "echo ${ make; }",
            "echo \"${x#<(make)}\"",
            "cat <<A\n${x#<(make)}\nA",
            "echo \"${x#'\"'}\"; make; echo 'a' \"'}\"",
            "make $( (case $1 in a) ls;; esac) )",
            "for i do make; done",
            "command -- make",
        ] {
            assert!(!light(command), "{command}");
        }
        // However many are inside of each other, or one after the other.
        assert!(!light(&"echo $(".repeat(1_000)));
        assert!(!light(&"(($( ".repeat(20_000)));
        assert!(light(&format!("cat <<'A'\n{}\nA", "`a` ".repeat(1_000))));
        assert!(light(&"cat <<A\nA\n".repeat(5_000)));
        assert!(light(&"xargs ".repeat(20_000)));
        // Nobody reads a book to find out.
        assert!(!light(&"ls;".repeat(100_000)));
    }

    #[test]
    fn commands_are_the_same_whatever_numbers_are_in_them() {
        assert_eq!(
            number_of("python3 check_7.py --seed 41"),
            number_of("python3 check_12.py --seed 9")
        );
        assert_ne!(number_of("python3 a.py"), number_of("python3 b.py"));
        for (command, words) in [
            (
                "cd ~/x && cargo test -p core --lib | tail -5",
                "cargo test core\n",
            ),
            ("nice -n 19 npm run build", "npm run build\n"),
            ("FOO=1 python3 -u check.py --fast", "python3 check.py\n"),
            ("make -j8 && ./run.sh a b c", "make\n./run.sh a b\n"),
            (
                "# Don't\nmake a # it's all\ncargo test $(cat a)",
                "make a\ncargo test $()\n",
            ),
            (
                "(cd a && cargo test 2>&1 >log) || uv run pytest a.py",
                "cargo test\npytest a.py\n",
            ),
            (
                "command -v node >/dev/null && npm run build",
                "npm run build\n",
            ),
        ] {
            assert_eq!(alike(command).as_deref(), Some(words), "{command}");
        }
        for command in [
            "git status",
            "python3 -c 'print(1)'",
            "python3 - <<'EOF'\nprint(1)\nEOF",
            "python3 <<< 'print(1)'",
            "bash -c 'make all'",
            "command -v node",
            "npx",
        ] {
            assert_eq!(alike(command), None, "{command}");
        }
    }
}
