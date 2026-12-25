# Tests of the desktop app's start

A small crate of its own, outside the workspace. It takes the app's real modules by path and tests, without a
window, a server or a model, how the app starts the server of this computer and keeps its logins:

- `server_config.rs`: the saved servers with their revision. A save from an old view of the list is refused whole;
  a failed write publishes nothing.
- `credential_write.rs`, `cli_run`, `start_job`: one job at a time issues a login, saves it, reads it back, and only
  then retires the one before.
- `profile_owner.rs`: one app per profile. A second one, or a folder that can't be locked, is refused.
- `ui-config.test.mjs`: what Settings writes keeps the revision it read, and never tries again by itself.

```sh
cargo test --manifest-path apps/tessera/tests/startup/Cargo.toml
node --test apps/tessera/tests/startup/ui-config.test.mjs   # needs the UI's node_modules, or TYPESCRIPT_PATH
```

Locks work between updated apps only: an older app or another program that ignores the lock is outside of them.
