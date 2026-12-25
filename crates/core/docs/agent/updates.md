# New versions of Tessera
- Tessera looks once a day for a new version, published as one signed file. Settings → Updates shows it with what is new, how the last update went, and a switch to install at night by itself.
- **Only the user installs.** There is no tool for it, and `tessera update` refuses inside an agent's command, here and on machines. Asked to update Tessera, say where: Settings → Updates → Update in the Tessera app (not a web browser), or `tessera update` in their own terminal on the server. Don't download, replace or restart Tessera's program another way.
- `tessera update --check` only looks: exit 0 up to date, 2 a new version, 1 it couldn't find out. `tessera doctor` has a line about it.
- One press updates the server, then the user's other computers, then the app. The server is away for a second or so; working chats go on afterwards, commands get up to a minute to finish. If the new version doesn't keep running, the one before is back by itself and the page says why.
- Where it can't update itself (container image, package, built from source, a folder only an administrator may change), the page names the one command to run.
- Settings: `[updates] check`, `auto` in `config.toml`. `tessera updates` is something else: builds this server offers apps before 0.3.0, which can't update themselves; only the user adds one.
