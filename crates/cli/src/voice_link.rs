//! Headless Voice Link. Stdout carries only PCM during a conversation.
use anyhow::{Context, Result, bail};
use clap::Subcommand;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::time::Duration;
use tessera_client::{Client, ClientEvent, ServerConfig};
use tessera_core::config::{Paths, write_atomic};
use tessera_proto::voice_link::{CHUNK_BYTES, CHUNK_MS, SAMPLE_RATE};
use tessera_proto::*;

#[derive(clap::Args)]
pub struct Args {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Pair using the one-time voice code on stdin.
    Pair {
        #[arg(long)]
        url: String,
        #[arg(long)]
        fingerprint: String,
    },
    /// Pipe 16 kHz mono signed 16-bit little-endian PCM in and out.
    Run {
        /// Write JSON state lines here instead of stderr. Must not already exist.
        #[arg(long)]
        state_file: Option<PathBuf>,
    },
}

pub async fn run(paths: &Paths, args: Args) -> Result<()> {
    let file = paths.data_dir.join("voice-link.json");
    match args.command {
        Command::Pair { url, fingerprint } => {
            if file.symlink_metadata().is_ok() {
                bail!(
                    "a voice login is already saved here. Revoke it before setting up a replacement."
                );
            }
            if !url.starts_with("http://") && !url.starts_with("https://") {
                bail!("give the server's HTTP or HTTPS address");
            }
            let mut code = zeroize::Zeroizing::new(String::new());
            std::io::stdin().lock().take(64).read_to_string(&mut code)?;
            let endpoints = vec![url];
            let (endpoint, grant) =
                tessera_client::pair_voice_link(&endpoints, &Default::default(), &code).await?;
            if tessera_client::key_fingerprint(&grant.server_key).as_deref()
                != Some(fingerprint.as_str())
            {
                bail!("the server's key does not match. No login was saved.");
            }
            let config = ServerConfig {
                endpoints: vec![endpoint],
                headers: Default::default(),
                token: grant.token,
                server_key: grant.server_key,
            };
            write_atomic(&file, &serde_json::to_vec(&config)?, true)?;
            eprintln!("Voice device paired.");
            Ok(())
        }
        Command::Run { state_file } => {
            let config: ServerConfig = serde_json::from_slice(
                &std::fs::read(file).context("pair this voice device first")?,
            )?;
            if tessera_client::key_fingerprint(&config.server_key).is_none() {
                bail!("the saved voice login is missing its server key");
            }
            let mut state: Box<dyn Write + Send> = if let Some(path) = state_file {
                let mut opts = std::fs::OpenOptions::new();
                opts.write(true).create_new(true);
                #[cfg(unix)]
                {
                    use std::os::unix::fs::OpenOptionsExt;
                    opts.mode(0o600);
                }
                Box::new(opts.open(path)?)
            } else {
                Box::new(std::io::stderr())
            };
            let client = Client::connect(config);
            let result = conversation(&client, &mut *state).await;
            client.close();
            result
        }
    }
}

async fn conversation(client: &Client, state: &mut (dyn Write + Send)) -> Result<()> {
    const WAIT: Duration = Duration::from_secs(5);
    let mut events = client.subscribe();
    client.wait_connected(WAIT).await?;
    if !client.status().encrypted {
        bail!("Voice Link requires encryption");
    }
    let epoch = client.connected_epoch().context("connection closed")?;
    let call = |request| client.call_timeout_in_epoch(epoch, request, WAIT);
    let open = call(Request::VoiceLinkOpen(VoiceLinkOpen {})).await?;
    if open["sample_rate"] != SAMPLE_RATE || open["chunk_ms"] != CHUNK_MS {
        bail!("this server uses a different Voice Link audio format");
    }
    let (tx, mut rx) = tokio::sync::mpsc::channel(1);
    // stdin may be a microphone that never closes. Do not make Tokio wait
    // for the blocked read when the network is revoked or the service exits.
    std::thread::spawn(move || {
        let mut input = std::io::stdin().lock();
        loop {
            let mut buf = vec![0; CHUNK_BYTES];
            let mut len = 0;
            while len < buf.len() {
                match input.read(&mut buf[len..]) {
                    Ok(0) => break,
                    Ok(n) => len += n,
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => {
                        let _ = tx.blocking_send(Err(e));
                        return;
                    }
                }
            }
            if len % 2 != 0 {
                let _ = tx.blocking_send(Err(std::io::Error::other("incomplete PCM sample")));
                return;
            }
            if len == 0 || tx.blocking_send(Ok(buf)).is_err() {
                break;
            }
        }
    });
    let feed = async {
        let mut seq = 0u32;
        let mut next = tokio::time::Instant::now();
        while let Some(chunk) = rx.recv().await {
            tokio::time::sleep_until(next).await;
            next = tokio::time::Instant::now() + Duration::from_millis(CHUNK_MS.into());
            let audio = tessera_secure::b64(&chunk?);
            call(Request::VoiceLinkAudio(VoiceLinkAudio { seq, audio })).await?;
            seq = seq.checked_add(1).context("voice link was open too long")?;
        }
        call(Request::VoiceLinkControl(VoiceLinkControl {
            action: VoiceLinkAction::End,
        }))
        .await?;
        Ok::<_, anyhow::Error>(())
    };
    tokio::pin!(feed);
    let mut feeding = true;
    let mut stdout = std::io::stdout();
    loop {
        tokio::select! {
            event = events.recv() => match event? {
                ClientEvent::Event(Event::VoiceLink { update: VoiceLinkUpdate::Audio { audio } }) => {
                    if audio.len() > CHUNK_BYTES.div_ceil(3) * 4 { bail!("invalid answer audio"); }
                    let pcm = tessera_secure::unb64(&audio)?;
                    if pcm.is_empty() || pcm.len() > CHUNK_BYTES || pcm.len() % 2 != 0 { bail!("invalid answer audio"); }
                    stdout.write_all(&pcm)?;
                    stdout.flush()?;
                }
                ClientEvent::Event(Event::VoiceLink { update: VoiceLinkUpdate::Words { .. } }) => {
                    // The headless service does not write transcripts to logs.
                    writeln!(state, "{{\"kind\":\"words\"}}")?;
                    state.flush()?;
                }
                ClientEvent::Event(Event::VoiceLink { update }) => {
                    serde_json::to_writer(&mut *state, &update)?;
                    writeln!(state)?;
                    state.flush()?;
                    if matches!(update, VoiceLinkUpdate::State { state: VoiceLinkState::Idle }) { break; }
                }
                ClientEvent::Status(s) if s.state != tessera_client::ConnState::Connected && client.connected_epoch() != Some(epoch) => bail!("Voice Link disconnected"),
                _ => {}
            },
            result = &mut feed, if feeding => {
                result?;
                feeding = false;
            }
        }
    }
    let _ = call(Request::VoiceLinkClose).await;
    Ok(())
}
