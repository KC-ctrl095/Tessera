//! Evidence from a request that ended without an HTTP status. Never expose a
//! URL, a proxy credential or the provider's raw diagnostic as the diagnosis.

use std::error::Error as _;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Failure {
    Dns,
    Connection,
    Tls,
    TimeoutAfterConnect,
    Auth,
    ClaudeExited,
    Unknown,
}

impl Failure {
    pub const ALL: [Self; 7] = [
        Self::Dns,
        Self::Connection,
        Self::Tls,
        Self::TimeoutAfterConnect,
        Self::Auth,
        Self::ClaudeExited,
        Self::Unknown,
    ];

    pub fn sentence(self) -> &'static str {
        match self {
            Self::Dns => "This server could not resolve the model provider's address.",
            Self::Connection => "This server could not connect to the model provider.",
            Self::Tls => "The secure connection to the model provider failed.",
            Self::TimeoutAfterConnect => "The model request timed out after connecting.",
            Self::Auth => crate::claude_code::SIGN_IN_ENDED,
            Self::ClaudeExited => "Claude Code exited before the turn finished.",
            Self::Unknown => "The model request failed, and Tessera could not tell why.",
        }
    }

    pub fn diagnosis(text: &str) -> Option<Self> {
        let text = text.to_ascii_lowercase();
        let has = |needles: &[&str]| needles.iter().any(|n| text.contains(n));
        if has(&[
            "eai_again",
            "enotfound",
            "eai_noname",
            "dns error",
            "dns lookup",
            "failed to lookup address",
            "name resolution",
            "name or service not known",
            "no such host",
        ]) {
            Some(Self::Dns)
        } else if has(&[
            "econnrefused",
            "ehostunreach",
            "enetunreach",
            "connection refused",
            "no route to host",
            "network is unreachable",
        ]) {
            Some(Self::Connection)
        } else if has(&[
            "tls",
            "certificate verify",
            "certificate expired",
            "unknownissuer",
            "self signed certificate",
            "unable_to_verify_leaf_signature",
        ]) {
            Some(Self::Tls)
        } else if has(&[
            "not logged in",
            "please run /login",
            "invalid api key",
            "authentication_error",
        ]) {
            Some(Self::Auth)
        } else if has(&["timed out after connecting", "response body timed out"]) {
            Some(Self::TimeoutAfterConnect)
        } else {
            None
        }
    }

    pub fn from_reqwest(e: &reqwest::Error, connected: bool) -> Self {
        // Inspect the nested causes, not reqwest's outer message, which may
        // contain the URL and often only says "error sending request".
        let mut source = e.source();
        for _ in 0..12 {
            let Some(s) = source else { break };
            if let Some(f) = Self::diagnosis(&s.to_string()).filter(|f| *f != Self::Auth) {
                return f;
            }
            if let Some(io) = s.downcast_ref::<std::io::Error>() {
                use std::io::ErrorKind::*;
                if matches!(
                    io.kind(),
                    ConnectionRefused | NetworkUnreachable | HostUnreachable
                ) {
                    return Self::Connection;
                }
            }
            source = s.source();
        }
        if e.is_timeout() && (connected || e.is_body()) && !e.is_connect() {
            Self::TimeoutAfterConnect
        } else {
            Self::Unknown
        }
    }
}
