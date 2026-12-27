use crate::tools::{redact, redact_authored, redact_known, redaction, scrub_patterns};
use serde_json::json;

const SAVED: &str = "fixture-value-123456";

// Number, source file, input, strict output, authored output. Keep both
// columns explicit, including the cases neither rule catches.
#[rustfmt::skip]
const CASES: [(usize, bool, &str, &str, &str); 132] = [
    (1, false, "token = os.environ[\"LIBRARY_TOKEN\"]", "token = [REDACTED]\"LIBRARY_TOKEN\"]", "token = os.environ[\"LIBRARY_TOKEN\"]"),
    (2, false, "token = os.environ.get('LIBRARY_TOKEN')", "token = [REDACTED]'LIBRARY_TOKEN')", "token = os.environ.get('LIBRARY_TOKEN')"),
    (3, false, "api_key = os.getenv(\"API_KEY\", \"dev-default-key-123\")", "api_key = [REDACTED]\"API_KEY\", \"dev-default-key-123\")", "api_key = os.getenv(\"API_KEY\", \"dev-default-key-123\")"),
    (4, false, "password = getpass.getpass()", "password = [REDACTED]", "password = getpass.getpass()"),
    (5, false, "password = input(\"Password: \")", "password = [REDACTED]\"Password: \")", "password = input(\"Password: \")"),
    (6, false, "token = resp.json()[\"access_token\"]", "token = [REDACTED]\"access_token\"]", "token = resp.json()[\"access_token\"]"),
    (7, false, "token = sys.argv[1]", "token = [REDACTED]", "token = sys.argv[1]"),
    (8, false, "token = parts[1]", "token = [REDACTED]", "token = parts[1]"),
    (9, false, "token_count = len(tokens)", "token_count = [REDACTED]", "token_count = len(tokens)"),
    (10, false, "token_count = 5", "token_count = 5", "token_count = 5"),
    (11, false, "    max_tokens=100000,", "    max_tokens=[REDACTED]", "    max_tokens=100000,"),
    (12, false, "auth = (user, pw)", "auth = [REDACTED] pw)", "auth = (user, pw)"),
    (13, false, "auth = HTTPBasicAuth(user, pw)", "auth = [REDACTED] pw)", "auth = HTTPBasicAuth(user, pw)"),
    (14, false, "        self.api_key = api_key", "        self.api_key = [REDACTED]", "        self.api_key = api_key"),
    (15, false, "password = args.password", "password = [REDACTED]", "password = args.password"),
    (16, false, "    password=password,", "    password=[REDACTED]", "    password=password,"),
    (17, false, "API_KEY = os.environ[\"API_KEY\"]", "API_KEY = [REDACTED]\"API_KEY\"]", "API_KEY = os.environ[\"API_KEY\"]"),
    (18, false, "token = cfg.access_token", "token = [REDACTED]", "token = [REDACTED]"),
    (19, true, "token = cfg.access_token", "token = [REDACTED]", "token = cfg.access_token"),
    (20, false, "password = default_pw or getpass.getpass()", "password = [REDACTED] or getpass.getpass()", "password = [REDACTED] or getpass.getpass()"),
    (21, false, "password = \"summer2-Example\"", "password = \"[REDACTED]\"", "password = \"[REDACTED]\""),
    (22, true, "password = \"summer2-Example\"", "password = \"[REDACTED]\"", "password = \"[REDACTED]\""),
    (23, false, "SECRET_KEY = 'django-insecure-abc123'", "SECRET_KEY = '[REDACTED]'", "SECRET_KEY = '[REDACTED]'"),
    (24, false, "auth = f\"Bearer {token}\"", "auth = f\"Bearer {token}\"", "auth = f\"Bearer {token}\""),
    (25, false, "    \"Authorization\": \"Bearer \" + token,", "    \"Authorization\": \"[REDACTED] \" + token,", "    \"Authorization\": \"Bearer \" + token,"),
    (26, false, "    \"Authorization\": \"Bearer {}\".format(token),", "    \"Authorization\": \"[REDACTED] {}\".format(token),", "    \"Authorization\": \"Bearer {}\".format(token),"),
    (27, false, "    \"Authorization\": \"Bearer {token}\",", "    \"Authorization\": \"Bearer [REDACTED]\",", "    \"Authorization\": \"Bearer {token}\","),
    (28, false, "    \"Authorization\": \"Bearer abcdef0123456789\",", "    \"Authorization\": \"Bearer [REDACTED]\",", "    \"Authorization\": \"Bearer [REDACTED]\","),
    (29, false, "token = base64.b64decode(\"c2VjcmV0LXZhbHVlLTEyMzQ1Ng==\")", "token = [REDACTED]\"c2VjcmV0LXZhbHVlLTEyMzQ1Ng==\")", "token = base64.b64decode(\"c2VjcmV0LXZhbHVlLTEyMzQ1Ng==\")"),
    (30, false, "password = \"c2VjcmV0LXZhbHVlLTEyMzQ1Ng==\"", "password = \"[REDACTED]\"", "password = \"[REDACTED]\""),
    (31, false, "password = decrypt(\"summer2-Example\")", "password = [REDACTED]\"summer2-Example\")", "password = decrypt(\"summer2-Example\")"),
    (32, false, "password =\n    \"summer2-Example\"", "password =\n    \"[REDACTED]\"", "password =\n    \"[REDACTED]\""),
    (33, false, "token = os.environ.get(\n    \"LIBRARY_TOKEN\",\n)", "token = [REDACTED]\n    \"LIBRARY_TOKEN\",\n)", "token = os.environ.get(\n    \"LIBRARY_TOKEN\",\n)"),
    (34, false, "tokenizer = AutoTokenizer.from_pretrained(\"gpt2\")", "tokenizer = [REDACTED]\"gpt2\")", "tokenizer = AutoTokenizer.from_pretrained(\"gpt2\")"),
    (35, false, "author = \"Shakespeare\"", "author = \"[REDACTED]\"", "author = \"Shakespeare\""),
    (36, false, "author = txt.split(\",\")[0]", "author = [REDACTED]\",\")[0]", "author = txt.split(\",\")[0]"),
    (37, false, "authorization = \"Bearer abcdef0123456789\"", "authorization = \"Bearer [REDACTED]\"", "authorization = \"Bearer [REDACTED]\""),
    (38, false, "export API_TOKEN=abc123def456", "export API_TOKEN=[REDACTED]", "export API_TOKEN=[REDACTED]"),
    (39, false, "PGPASSWORD=summer2-Example psql -U app", "PGPASSWORD=[REDACTED] psql -U app", "PGPASSWORD=[REDACTED] psql -U app"),
    (40, false, "TOKEN=$LIBRARY_TOKEN python3 loan_check.py --page 2", "TOKEN=$LIBRARY_TOKEN python3 loan_check.py --page 2", "TOKEN=$LIBRARY_TOKEN python3 loan_check.py --page 2"),
    (41, false, "TOKEN=$(cat ~/.config/app/token)", "TOKEN=$(cat ~/.config/app/token)", "TOKEN=$(cat ~/.config/app/token)"),
    (42, false, "curl -s -H \"Authorization: Bearer $LIBRARY_TOKEN\" https://library.example/api/v1/branches", "curl -s -H \"Authorization: Bearer $LIBRARY_TOKEN\" https://library.example/api/v1/branches", "curl -s -H \"Authorization: Bearer $LIBRARY_TOKEN\" https://library.example/api/v1/branches"),
    (43, false, "AUTH=\"Authorization: Bearer $LIBRARY_TOKEN\"", "AUTH=\"[REDACTED] Bearer $LIBRARY_TOKEN\"", "AUTH=\"Authorization: Bearer $LIBRARY_TOKEN\""),
    (44, false, "AUTH=\"Authorization: Bearer abcdef0123456789\"", "AUTH=\"[REDACTED] Bearer abcdef0123456789\"", "AUTH=\"Authorization: Bearer [REDACTED]\""),
    (45, false, "LIBRARY_TOKEN=$LIBRARY_TOKEN python3 - <<'EOF'\nimport os, requests\ntoken = os.environ[\"LIBRARY_TOKEN\"]\nr = requests.get(URL, headers={\"Authorization\": f\"Bearer {token}\"})\nprint(len(r.json()))\nEOF", "LIBRARY_TOKEN=$LIBRARY_TOKEN python3 - <<'EOF'\nimport os, requests\ntoken = [REDACTED]\"LIBRARY_TOKEN\"]\nr = requests.get(URL, headers={\"Authorization\": f\"Bearer {token}\"})\nprint(len(r.json()))\nEOF", "LIBRARY_TOKEN=$LIBRARY_TOKEN python3 - <<'EOF'\nimport os, requests\ntoken = os.environ[\"LIBRARY_TOKEN\"]\nr = requests.get(URL, headers={\"Authorization\": f\"Bearer {token}\"})\nprint(len(r.json()))\nEOF"),
    (46, false, "cat > .env <<EOF\nDB_PASSWORD=Tr0ub4dor-Example\nDEBUG=true\nPORT=8080\nEOF", "cat > .env <<EOF\nDB_PASSWORD=[REDACTED]\nDEBUG=true\nPORT=8080\nEOF", "cat > .env <<EOF\nDB_PASSWORD=[REDACTED]\nDEBUG=true\nPORT=8080\nEOF"),
    (47, false, "  apiKey: process.env.API_KEY,", "  apiKey: [REDACTED]", "  apiKey: process.env.API_KEY,"),
    (48, false, "    this.token = token;", "    this.token = [REDACTED]", "    this.token = token;"),
    (49, false, "  password: req.body.password,", "  password: [REDACTED]", "  password: req.body.password,"),
    (50, false, "  secret: crypto.randomBytes(32).toString(\"hex\"),", "  secret: [REDACTED]\"hex\"),", "  secret: crypto.randomBytes(32).toString(\"hex\"),"),
    (51, false, "  authorization: `Bearer ${token}`,", "  authorization: [REDACTED] ${token}`,", "  authorization: `Bearer ${token}`,"),
    (52, false, "  token: await getToken(),", "  token: await getToken(),", "  token: await getToken(),"),
    (53, false, "  apiKey: 'abcdef123456',", "  apiKey: '[REDACTED]',", "  apiKey: '[REDACTED]',"),
    (54, true, "  apiKey: 'abcdef123456',", "  apiKey: '[REDACTED]',", "  apiKey: '[REDACTED]',"),
    (55, false, "            SecretKind::Login", "            SecretKind:[REDACTED]", "            SecretKind:[REDACTED]"),
    (56, true, "            SecretKind::Login", "            SecretKind:[REDACTED]", "            SecretKind::Login"),
    (57, false, "    author: Option<String>,", "    author: [REDACTED]", "    author: Option<String>,"),
    (58, false, "    token: Option<String>,", "    token: [REDACTED]", "    token: [REDACTED]"),
    (59, true, "    token: Option<String>,", "    token: [REDACTED]", "    token: Option<String>,"),
    (60, false, "    password: self.password.clone(),", "    password: [REDACTED]", "    password: self.password.clone(),"),
    (61, false, "    secret: env::var(\"APP_SECRET\")?,", "    secret: [REDACTED]\"APP_SECRET\")?,", "    secret: env::var(\"APP_SECRET\")?,"),
    (62, true, "    api_key: \"abcdef123456\".into(),", "    api_key: \"[REDACTED]\".into(),", "    api_key: \"[REDACTED]\".into(),"),
    (63, false, "password: summer2-Example", "password: [REDACTED]", "password: [REDACTED]"),
    (64, false, "  api_key: \"abcdef123456\"", "  api_key: \"[REDACTED]\"", "  api_key: \"[REDACTED]\""),
    (65, false, "      POSTGRES_PASSWORD: Tr0ub4dor(x9)", "      POSTGRES_PASSWORD: [REDACTED]", "      POSTGRES_PASSWORD: [REDACTED]"),
    (66, false, "  token: ${{ secrets.GITHUB_TOKEN }}", "  token: ${{ secrets.GITHUB_TOKEN }}", "  token: ${{ secrets.GITHUB_TOKEN }}"),
    (67, false, "  password: {{ vault_db_password }}", "  password: {{ vault_db_password }}", "  password: {{ vault_db_password }}"),
    (68, false, "  password: <your-password>", "  password: [REDACTED]", "  password: <your-password>"),
    (69, false, "token_type: bearer", "token_type: [REDACTED]", "token_type: bearer"),
    (70, false, "  \"api_key\": \"abcdef123456\",", "  \"api_key\": \"[REDACTED]\",", "  \"api_key\": \"[REDACTED]\","),
    (71, false, "  \"max_tokens\": 100000,", "  \"max_tokens\": [REDACTED]", "  \"max_tokens\": 100000,"),
    (72, false, "  \"use_auth\": false,", "  \"use_auth\": [REDACTED]", "  \"use_auth\": false,"),
    (73, false, "  \"author\": \"Shakespeare\",", "  \"author\": \"[REDACTED]\",", "  \"author\": \"Shakespeare\","),
    (74, false, concat!("OPENAI_API_KEY=sk-proj-", "aaaaaaaaaaaaaaaaaaaaaaaa"), "OPENAI_API_KEY=[REDACTED]", "OPENAI_API_KEY=[REDACTED]"),
    (75, false, "SECRET_KEY=9f8e7d6c5b4a39281706f5e4d3c2b1a0", "SECRET_KEY=[REDACTED]", "SECRET_KEY=[REDACTED]"),
    (76, false, "API_KEY=your_api_key_here", "API_KEY=[REDACTED]", "API_KEY=[REDACTED]"),
    (77, false, "PASSWORD=password", "PASSWORD=[REDACTED]", "PASSWORD=[REDACTED]"),
    (78, false, "DB_PASSWORD=Summer(2024)", "DB_PASSWORD=[REDACTED]", "DB_PASSWORD=[REDACTED]"),
    (79, false, "DB_PASSWORD=letmein()", "DB_PASSWORD=[REDACTED]", "DB_PASSWORD=[REDACTED]"),
    (80, false, "PASSWORD=********", "PASSWORD=[REDACTED]", "PASSWORD=********"),
    (81, false, "AUTH_URL=https://app:summer2-Example@host.example/path", "AUTH_URL=[REDACTED]", "AUTH_URL=[REDACTED]"),
    (82, false, "DATABASE_URL=postgres://app:summer2-Example@db.example/app", "DATABASE_URL=postgres://app:summer2-Example@db.example/app", "DATABASE_URL=postgres://app:summer2-Example@db.example/app"),
    (83, false, concat!("aws_access_key_id = AKIA", "AAAAAAAAAAAAAAAA"), "aws_access_key_id = [REDACTED]", "aws_access_key_id = [REDACTED]"),
    (84, false, "password = summer2-Example", "password = [REDACTED]", "password = [REDACTED]"),
    (85, false, "password = Summer(2024)", "password = [REDACTED]", "password = [REDACTED]"),
    (86, false, "password = pass(word)", "password = [REDACTED]", "password = pass(word)"),
    (87, false, "password: letmein()", "password: [REDACTED]", "password: letmein()"),
    (88, false, concat!("token = \"eyJ", "aaaaaaaaaaaa", ".", "bbbbbbbbbbbb", ".", "cccccccccccc", "\""), "token = \"[REDACTED]\"", "token = \"[REDACTED]\""),
    (89, false, concat!("claims = jwt.decode(\"eyJ", "aaaaaaaaaaaa", ".", "bbbbbbbbbbbb", ".", "cccccccccccc", "\", key)"), "claims = jwt.decode(\"[REDACTED]\", key)", "claims = jwt.decode(\"[REDACTED]\", key)"),
    (90, false, concat!("token = os.environ.get(\"GH\", \"ghp_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "\")"), "token = [REDACTED]\"GH\", \"[REDACTED]\")", "token = os.environ.get(\"GH\", \"[REDACTED]\")"),
    (91, true, concat!("token = os.environ.get(\"GH\", \"ghp_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", "\")"), "token = [REDACTED]\"GH\", \"[REDACTED]\")", "token = os.environ.get(\"GH\", \"[REDACTED]\")"),
    (92, false, "cat > key.pem <<EOF\n-----BEGIN PRIVATE KEY-----\nZml4dHVyZQ==\nYWJjZA==\n-----END PRIVATE KEY-----\nEOF", "cat > key.pem <<EOF\n[REDACTED PRIVATE KEY]\nEOF", "cat > key.pem <<EOF\n[REDACTED PRIVATE KEY]\nEOF"),
    (93, false, "token = decode(\"fixture-value-123456\")", "token = [REDACTED]\"[REDACTED]\")", "token = decode(\"[REDACTED]\")"),
    (94, true, "token = decode(\"fixture-value-123456\")", "token = [REDACTED]\"[REDACTED]\")", "token = decode(\"[REDACTED]\")"),
    (95, false, "Authentication: required for all requests", "Authentication: [REDACTED] for all requests", "Authentication: [REDACTED] for all requests"),
    (96, false, "- token = the value from the settings page", "- token = the value from the settings page", "- token = the value from the settings page"),
    (97, false, "password = hash_password(password)", "password = [REDACTED]", "password = hash_password(password)"),
    (98, false, "token = tokens[0]", "token = [REDACTED]", "token = tokens[0]"),
    (99, false, "tokens = [t.strip() for t in raw.split(\",\")]", "tokens = [REDACTED] for t in raw.split(\",\")]", "tokens = [t.strip() for t in raw.split(\",\")]"),
    (100, false, "    password=getpass.getpass(),", "    password=[REDACTED]", "    password=getpass.getpass(),"),
    (101, false, "auth = requests.auth.HTTPBasicAuth(", "auth = [REDACTED]", "auth = [REDACTED]"),
    (102, false, "auth = requests.auth.HTTPBasicAuth(\n    user, pw)", "auth = [REDACTED]\n    user, pw)", "auth = requests.auth.HTTPBasicAuth(\n    user, pw)"),
    (103, false, "password: Optional[str] = None", "password: [REDACTED] = None", "password: [REDACTED] = None"),
    (104, true, "password: Optional[str] = None", "password: [REDACTED] = None", "password: Optional[str] = None"),
    (105, false, "token = Token(value)", "token = [REDACTED]", "token = [REDACTED]"),
    (106, false, "MAX_TOKENS=100000,", "MAX_TOKENS=[REDACTED]", "MAX_TOKENS=100000,"),
    (107, false, "password=\"summer2-Example\"", "password=\"[REDACTED]\"", "password=\"[REDACTED]\""),
    (108, false, "PASSWORD=<your-password>", "PASSWORD=[REDACTED]", "PASSWORD=<your-password>"),
    (109, false, "API_TOKEN='abc123def456' ./run.sh", "API_TOKEN='[REDACTED]' ./run.sh", "API_TOKEN='[REDACTED]' ./run.sh"),
    (110, false, "password: 'summer2-Example'  # note", "password: '[REDACTED]'  # note", "password: '[REDACTED]'  # note"),
    (111, false, "secret = `abcdef123456`", "secret = [REDACTED]", "secret = [REDACTED]"),
    (112, false, "  token: tokens[0],", "  token: [REDACTED]", "  token: [REDACTED]"),
    (113, false, "password = (summer2x)", "password = [REDACTED]", "password = [REDACTED]"),
    (114, false, "password = [summer2x]", "password = [REDACTED]", "password = [REDACTED]"),
    (115, false, "password = abc(def", "password = [REDACTED]", "password = [REDACTED]"),
    (116, false, "token = a+b(c)d", "token = [REDACTED]", "token = [REDACTED]"),
    (117, false, "db.password = summer2-Example", "db.password = [REDACTED]", "db.password = [REDACTED]"),
    (118, false, "password = john.doe1987", "password = [REDACTED]", "password = [REDACTED]"),
    (119, false, "token = hvs.CAESIJx7KqPbM2vL9", "token = [REDACTED]", "token = [REDACTED]"),
    (120, false, "pw = \"summer2-Example\"", "pw = \"summer2-Example\"", "pw = \"summer2-Example\""),
    (121, false, "# password = summer2-Example", "# password = summer2-Example", "# password = summer2-Example"),
    (122, false, "x = {\"password\": \"summer2-Example\"}", "x = {\"password\": \"summer2-Example\"}", "x = {\"password\": \"summer2-Example\"}"),
    (123, false, "password = \"hun\" + \"ter2-Example\"", "password = \"hun\" + \"ter2-Example\"", "password = \"hun\" + \"ter2-Example\""),
    (124, false, "mysql -u root -psummer2-Example", "mysql -u root -psummer2-Example", "mysql -u root -psummer2-Example"),
    (125, false, "{\"password\": \"summer2-Example\"}", "{\"password\": \"summer2-Example\"}", "{\"password\": \"summer2-Example\"}"),
    (126, false, "    token: String,", "    token: [REDACTED]", "    token: [REDACTED]"),
    (127, true, "    token: String,", "    token: [REDACTED]", "    token: String,"),
    (128, false, "secret = secrets.token_hex(32)", "secret = [REDACTED]", "secret = secrets.token_hex(32)"),
    (129, false, "api_key: str = os.environ[\"API_KEY\"]", "api_key: str = os.environ[\"API_KEY\"]", "api_key: str = os.environ[\"API_KEY\"]"),
    (130, false, "auth_url = \"https://login.example/oauth/token\"", "auth_url = \"[REDACTED]\"", "auth_url = \"[REDACTED]\""),
    (131, false, "token_type = \"Bearer\"", "token_type = \"[REDACTED]\"", "token_type = \"Bearer\""),
    (132, false, "password = \"mytoken123=\"", "password = \"[REDACTED]\"", "password = \"[REDACTED]\""),
];

#[test]
fn assignments_in_arguments_and_output() {
    let secrets = redaction::Known::from(vec![SAVED.to_owned()]);
    for (index, (n, source, input, strict, authored)) in CASES.into_iter().enumerate() {
        assert_eq!(n, index + 1);
        assert_eq!(redact(input, &secrets), strict, "strict {n}");
        assert_eq!(
            redact_authored(input, &secrets, source),
            authored,
            "authored {n}"
        );
        let path = if source { "app.py" } else { ".env" };
        let mut args = json!({"path": path, input: [input, 3, true, null]});
        assert_eq!(redaction::writes_source(&args), source);
        redaction::authored_value(&mut args, &secrets, true, source);
        assert_eq!(
            args,
            json!({"path":path, strict: [authored, 3, true, null]}),
            "JSON {n}"
        );
        let mut raw = json!({input: [input]});
        redaction::authored_value(&mut raw, &secrets, false, source);
        let known = redact_known(input, &secrets);
        assert_eq!(raw, json!({(known.clone()): [known]}), "patterns off {n}");
    }
}

#[test]
fn generated_arguments_only_spare_runs_the_output_scrub_would_hide() {
    use rand::{Rng, SeedableRng, rngs::StdRng};
    const COUNT: usize = 24_000;
    const NAMES: &[&str] = &[
        "DB_PASSWORD",
        "export API_TOKEN",
        "pwd",
        "  \"Authorization\"",
        "token",
        "  author",
        "self.api_key",
        "client-secret",
        "passwOrd",
        "key",
        "tokenizer",
        "max_tokens",
        "toKen",
    ];
    const VALUES: &[&str] = &[
        "getpass()",
        "password",
        "user.name",
        "value[3]",
        "env.get(\"A\")",
        "(user, pw)",
        "false,",
        "[REDACTED]",
        "$VARIABLE",
        "<token>",
        "value[",
        "{{key}}",
        "value(foo)",
        "values[1:3]",
        "123456",
        "☀日例abcdef",
    ];
    const CHARS: &[u8] = b"abcDEF019*+&!_ #/.,:'\"`()[]{};^-?=$";
    let mut rng = StdRng::seed_from_u64(0x5c72_7562);
    let secrets = redaction::Known::from(vec![SAVED.to_owned()]);
    let mut headers = 0;
    for _ in 0..COUNT {
        let source = rng.random();
        let mut lines = Vec::new();
        for _ in 0..rng.random_range(1..=4) {
            let name = NAMES[rng.random_range(0..NAMES.len())];
            let sep = ["=", " = ", "\t=\t", ": ", ":"][rng.random_range(0..5)];
            let quote = ["", "", "", "'", "\"", "`"][rng.random_range(0..6)];
            let scheme = ["", "", "", "Basic ", "Bearer "][rng.random_range(0..5)];
            let value = VALUES[rng.random_range(0..VALUES.len())];
            let extra: String = (0..rng.random_range(0..=14))
                .map(|_| CHARS[rng.random_range(0..CHARS.len())] as char)
                .collect();
            lines.push(format!("{name}{sep}{quote}{scheme}{value}{extra}{quote}"));
        }
        // Include a whole-string pass on every trial. These are the known
        // results before assignment matching, not computed by either path.
        let (raw, clean) = match rng.random_range(0..4) {
            0 => (CASES[91].2, CASES[91].3),
            1 => (CASES[88].2, CASES[88].3),
            2 => (CASES[89].2, CASES[89].4),
            _ => (CASES[92].2, CASES[92].4),
        };
        if rng.random_ratio(1, 100) {
            lines.push(CASES[43].2.to_owned());
        }
        let body = lines.join("\n");
        let input = format!("{body}\n{raw}");
        let before = format!("{body}\n{clean}");
        let strict = scrub_patterns(&before);
        assert_eq!(redact(&input, &secrets), strict);
        assert_eq!(redaction::text(&input, &secrets, true), strict);
        let mut value = json!({(input.clone()): [input]});
        redaction::value(&mut value, &secrets, true);
        assert_eq!(value, json!({(strict.clone()): [strict]}));
        let result = redact_authored(&input, &secrets, source);
        assert_eq!(result.lines().count(), before.lines().count());
        let mut header = false;
        for ((original, old), new) in before.lines().zip(strict.lines()).zip(result.lines()) {
            if original == CASES[43].2 {
                assert_eq!(new, CASES[43].4);
                header = true;
            } else if new != original && new != old {
                // Random punctuation can turn a quoted name into a header
                // too. Only its following data run may change.
                let (head, tail) = new.rsplit_once("[REDACTED]").unwrap();
                let w = original
                    .strip_prefix(head)
                    .unwrap()
                    .strip_suffix(tail)
                    .unwrap();
                let name = head.trim_end_matches([' ', '\t']);
                assert!(
                    name.ends_with([':', '=']) && name.contains(['\'', '"', '`']),
                    "{original:?}"
                );
                assert!(w.chars().count() >= 6 && !w.contains([' ', '\t', '\'', '"', '`', '#']));
                header = true;
            }
        }
        if header {
            headers += 1;
        } else {
            assert_eq!(scrub_patterns(&result), strict, "{input:?}");
        }
    }
    assert!(COUNT - headers >= 20_000 && headers > 0);
    eprintln!(
        "{COUNT} texts, {headers} nested replacements, {} re-scrubs",
        COUNT - headers
    );
}

#[test]
fn only_explicit_source_extensions_count() {
    for field in ["path", "file_path"] {
        assert!(!redaction::writes_source(
            &json!({field:"app.py", "command":"python app.py"})
        ));
    }
    for ext in "py pyi js mjs cjs jsx ts mts cts tsx rs go java kt kts scala c h cc cpp cxx hpp cs swift rb php lua dart ex exs hs ml zig".split_whitespace() {
        let path = format!("a/b/test.{ext}").to_ascii_uppercase();
        assert!(redaction::writes_source(&json!({"path":path})));
        assert!(redaction::writes_source(&json!({"path":".env", "file_path":path})));
    }
    for path in "x.sh x.bash x.zsh x.fish x.ps1 .env x.yml x.yaml x.json x.toml x.ini x.cfg x.conf x.properties x.tf x.sql x.md x.txt .rs dir.py/file".split_whitespace() {
        assert!(!redaction::writes_source(&json!({"path":path})));
    }
    assert!(!redaction::writes_source(
        &json!({"action":"run", "command":"python check.py", "files":[{"path":"file.rs"}]})
    ));
}

#[test]
fn narrow_guesses_stop_at_their_boundaries() {
    for input in [
        "toKen = lookup()",
        "passWord = fetch(\"é\\\"\") // end",
        "access_key = self?.accessKey?;",
        "secret = self->part[-2::+1]",
        "token = ctx::parts[]",
        "token = response.field(item.id)",
        "token = lookup(a, b)); # end",
        "token = obj.get(  # start\n  arg)",
        "token = -1_234.50;",
        "token = undefined,",
        "auth = \"Authorization: Token {obj.token}\"",
        "tokeniser: 'example'",
    ] {
        assert_ne!(scrub_patterns(input), input);
        assert_eq!(redact_authored(input, &Default::default(), false), input);
    }
    for input in [
        "toKen = sampletext",
        "author_token = 'example'",
        "authorisation: 'example'",
        "TOKEN=parts[0]",
        "token = lookup(\"unclosed)",
        "token = lookup(\"x\"]",
        "token = lookup(\"x\") ) extra",
        "token = lookup(\"x\") @",
        "token = lookup(é, b)",
        "token = lookup(#start\n  b)",
        "  token = lookup(\n  b)",
        "token = lookup(\n\n  b)",
        "token = name(Arg)",
        "token = abc[1:4]",
        "token = {obj.token}",
        "token = '123456,'",
    ] {
        let strict = scrub_patterns(input);
        assert_ne!(strict, input);
        assert_eq!(redact_authored(input, &Default::default(), false), strict);
    }
    for size in [4096, 4097] {
        let input = format!(
            "token = lookup(\"{}\")",
            "a".repeat(size - "lookup(\"\")".len())
        );
        assert_eq!(
            redact_authored(&input, &Default::default(), false) == input,
            size == 4096
        );
    }
    let headers =
        "AUTH=`Authorization: Basic sampletext`\nAUTH=\"X-Token: sampletext\"\ntoken = lookup()";
    assert_eq!(
        redact_authored(headers, &Default::default(), true),
        headers.replace("sampletext", "[REDACTED]")
    );
}
