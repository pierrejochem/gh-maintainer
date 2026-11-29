//! Settings-page support: what the page may see of the stored settings, the
//! "Test connection" result wording and the `/info` (server version) body.

use serde::{Deserialize, Serialize};

use crate::ServerUrl;

/// The stored settings as shown to the bundled settings page. Carries no
/// password, only whether one is stored.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SettingsView {
    /// A server URL is stored (enables "Cancel" and "Forget server").
    pub configured: bool,
    /// Server address without credentials ("" when not configured).
    pub server: String,
    pub username: String,
    pub has_password: bool,
    pub notifications: bool,
    pub autostart: bool,
    pub always_on_top: bool,
}

impl SettingsView {
    pub fn new(
        stored: Option<&ServerUrl>,
        notifications: bool,
        autostart: bool,
        always_on_top: bool,
    ) -> Self {
        let (username, has_password) = match stored.and_then(|s| s.credentials()) {
            Some((u, p)) => (u.to_owned(), !p.is_empty()),
            None => (String::new(), false),
        };
        SettingsView {
            configured: stored.is_some(),
            server: stored.map(ServerUrl::display_base).unwrap_or_default(),
            username,
            has_password,
            notifications,
            autostart,
            always_on_top,
        }
    }
}

/// Why a request never got an HTTP status.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportFailure {
    Timeout,
    /// Certificate or handshake problem.
    Tls,
    /// Host name does not resolve.
    Dns,
    Refused,
    Other,
}

/// Classifies a transport error from its flags and the `Display` text of its
/// `source()` chain (reqwest/hyper/rustls do not expose typed kinds for all
/// of these).
pub fn classify_transport(is_timeout: bool, chain: &[String]) -> TransportFailure {
    let text = chain.join(" | ").to_lowercase();
    let has = |needles: &[&str]| needles.iter().any(|n| text.contains(n));
    if has(&["certificate", "tls", "ssl", "handshake", "unknownissuer"]) {
        TransportFailure::Tls
    } else if is_timeout || has(&["timed out", "timeout"]) {
        TransportFailure::Timeout
    } else if has(&[
        "dns error",
        "failed to lookup address",
        "name or service not known",
        "no such host",
        "nodename nor servname",
    ]) {
        TransportFailure::Dns
    } else if has(&["connection refused", "actively refused"]) {
        TransportFailure::Refused
    } else {
        TransportFailure::Other
    }
}

/// Outcome of the "Test connection" probe (`GET <base>/state`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    /// An HTTP answer. `state_ok`: the body parsed as a `/state` snapshot
    /// (only meaningful for 2xx).
    Status {
        code: u16,
        state_ok: bool,
    },
    Failed(TransportFailure),
}

/// Result shown on the settings page.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConnectionCheck {
    pub ok: bool,
    pub message: String,
}

/// Human wording for a probe result. `server` is the redacted address,
/// `has_credentials` whether a username was sent.
pub fn connection_check(server: &str, has_credentials: bool, probe: Probe) -> ConnectionCheck {
    let fail = |m: String| ConnectionCheck {
        ok: false,
        message: m,
    };
    match probe {
        Probe::Status { code, state_ok } if (200..300).contains(&code) => {
            if state_ok {
                ConnectionCheck {
                    ok: true,
                    message: format!("Connected to {server}."),
                }
            } else {
                fail(format!(
                    "{server} answered, but not like a gh-maintainer status server. \
                     Check the address."
                ))
            }
        }
        Probe::Status { code: 401, .. } if has_credentials => {
            fail("Wrong username or password (HTTP 401).".into())
        }
        Probe::Status { code: 401, .. } => {
            fail("The server needs a username and password (HTTP 401).".into())
        }
        Probe::Status { code: 403, .. } => fail("Access denied (HTTP 403).".into()),
        Probe::Status { code: 404, .. } => {
            fail("No /state at this address (HTTP 404). Use the status-server root URL.".into())
        }
        Probe::Status { code, .. } if code >= 500 => fail(format!(
            "The server (or its proxy) failed (HTTP {code}). Try again later."
        )),
        Probe::Status { code, .. } => fail(format!("Unexpected answer: HTTP {code}.")),
        Probe::Failed(TransportFailure::Tls) => fail(
            "TLS error: the server certificate is not trusted. Install the gh-maintainer \
             CA system-wide, or check the address."
                .into(),
        ),
        Probe::Failed(TransportFailure::Timeout) => {
            fail(format!("{server} did not answer in time."))
        }
        Probe::Failed(TransportFailure::Dns) => {
            fail("Cannot resolve the host name. Check the address.".into())
        }
        Probe::Failed(TransportFailure::Refused) => fail(format!(
            "Connection refused: nothing is listening at {server}."
        )),
        Probe::Failed(TransportFailure::Other) => fail(format!("{server} is unreachable.")),
    }
}

/// `GET /info` body of newer status servers.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
pub struct ServerInfo {
    #[serde(default)]
    pub version: Option<String>,
    #[serde(default)]
    pub commit: Option<String>,
}

impl ServerInfo {
    /// Parses the `/info` body; unknown fields are ignored. The commit is
    /// shortened to 7 characters for display.
    pub fn from_json(json: &str) -> Result<Self, serde_json::Error> {
        let mut info: ServerInfo = serde_json::from_str(json)?;
        let clean = |s: Option<String>| s.map(|v| v.trim().to_owned()).filter(|v| !v.is_empty());
        info.version = clean(info.version);
        info.commit = clean(info.commit).map(|c| c.chars().take(7).collect());
        Ok(info)
    }
}

/// What the About window shows for the configured server.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
pub struct InfoLine {
    /// The server answered `/info` (2xx, or 404 from an older server).
    pub reachable: bool,
    pub version: Option<String>,
    pub commit: Option<String>,
    /// Shown instead of (or next to) the version; `None` when all is well.
    pub note: Option<String>,
}

/// Describes the `GET /info` result: `Ok((status, body))` or a transport
/// failure. Older servers answer 404 (no `/info` yet).
pub fn describe_info(
    server: &str,
    has_credentials: bool,
    result: Result<(u16, String), TransportFailure>,
) -> InfoLine {
    let note = |m: &str| InfoLine {
        reachable: true,
        note: Some(m.to_owned()),
        ..InfoLine::default()
    };
    match result {
        Ok((code, body)) if (200..300).contains(&code) => match ServerInfo::from_json(&body) {
            Ok(ServerInfo {
                version: Some(version),
                commit,
            }) => InfoLine {
                reachable: true,
                version: Some(version),
                commit,
                note: None,
            },
            _ => note("Reachable; the server does not report its version."),
        },
        Ok((404, _)) => note("Reachable; version unknown (older server without /info)."),
        Ok((code, _)) => {
            let check = connection_check(
                server,
                has_credentials,
                Probe::Status {
                    code,
                    state_ok: false,
                },
            );
            InfoLine {
                note: Some(check.message),
                ..InfoLine::default()
            }
        }
        Err(failure) => InfoLine {
            note: Some(connection_check(server, has_credentials, Probe::Failed(failure)).message),
            ..InfoLine::default()
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn view_never_contains_the_password() {
        let s = ServerUrl::parse("https://jo:hunter2@h.example.com").unwrap();
        let v = SettingsView::new(Some(&s), true, false, true);
        assert_eq!(v.server, "https://h.example.com");
        assert_eq!(v.username, "jo");
        assert!(v.has_password && v.configured && v.notifications && v.always_on_top);
        let json = serde_json::to_string(&v).unwrap();
        assert!(!json.contains("hunter2"), "{json}");
        assert!(json.contains("\"hasPassword\":true"), "{json}");
        assert!(json.contains("\"alwaysOnTop\":true"), "{json}");
    }

    #[test]
    fn view_without_server_or_password() {
        let v = SettingsView::new(None, true, false, false);
        assert!(!v.configured && !v.has_password);
        assert_eq!((v.server.as_str(), v.username.as_str()), ("", ""));
        let s = ServerUrl::parse("https://jo@h.example.com").unwrap();
        let v = SettingsView::new(Some(&s), false, true, false);
        assert_eq!(v.username, "jo");
        assert!(!v.has_password);
    }

    #[test]
    fn transport_errors_are_classified() {
        let c = |t: bool, s: &[&str]| {
            classify_transport(t, &s.iter().map(|x| x.to_string()).collect::<Vec<_>>())
        };
        assert_eq!(
            c(
                false,
                &[
                    "error sending request",
                    "client error (Connect)",
                    "invalid peer certificate: UnknownIssuer"
                ]
            ),
            TransportFailure::Tls
        );
        assert_eq!(c(true, &["operation timed out"]), TransportFailure::Timeout);
        assert_eq!(c(true, &[]), TransportFailure::Timeout);
        assert_eq!(
            c(
                false,
                &[
                    "dns error",
                    "failed to lookup address information: Name or service not known"
                ]
            ),
            TransportFailure::Dns
        );
        assert_eq!(
            c(
                false,
                &["tcp connect error", "Connection refused (os error 111)"]
            ),
            TransportFailure::Refused
        );
        assert_eq!(c(false, &["something else"]), TransportFailure::Other);
    }

    #[test]
    fn probe_messages() {
        let s = "https://h.example.com";
        let ok = connection_check(
            s,
            true,
            Probe::Status {
                code: 200,
                state_ok: true,
            },
        );
        assert!(ok.ok && ok.message.contains(s));
        let html = connection_check(
            s,
            true,
            Probe::Status {
                code: 200,
                state_ok: false,
            },
        );
        assert!(!html.ok && html.message.contains("not like"));
        let m = |c: bool, p: Probe| connection_check(s, c, p).message;
        assert!(m(
            true,
            Probe::Status {
                code: 401,
                state_ok: false
            }
        )
        .contains("Wrong username"));
        assert!(m(
            false,
            Probe::Status {
                code: 401,
                state_ok: false
            }
        )
        .contains("needs a username"));
        assert!(m(
            true,
            Probe::Status {
                code: 404,
                state_ok: false
            }
        )
        .contains("root URL"));
        assert!(m(
            true,
            Probe::Status {
                code: 502,
                state_ok: false
            }
        )
        .contains("HTTP 502"));
        assert!(m(
            true,
            Probe::Status {
                code: 302,
                state_ok: false
            }
        )
        .contains("HTTP 302"));
        assert!(m(true, Probe::Failed(TransportFailure::Tls)).starts_with("TLS error"));
        assert!(m(true, Probe::Failed(TransportFailure::Refused)).contains("refused"));
        assert!(m(true, Probe::Failed(TransportFailure::Other)).contains("unreachable"));
        for p in [
            Probe::Status {
                code: 401,
                state_ok: false,
            },
            Probe::Failed(TransportFailure::Timeout),
            Probe::Failed(TransportFailure::Dns),
        ] {
            assert!(!connection_check(s, true, p).ok);
        }
    }

    #[test]
    fn server_info_parsing() {
        let i = ServerInfo::from_json(r#"{"version":"1.4.0","commit":"0123456789abcdef","x":1}"#)
            .unwrap();
        assert_eq!(i.version.as_deref(), Some("1.4.0"));
        assert_eq!(i.commit.as_deref(), Some("0123456"));
        let i = ServerInfo::from_json(r#"{"version":" ","commit":null}"#).unwrap();
        assert_eq!(i, ServerInfo::default());
        assert!(ServerInfo::from_json("<html>").is_err());
    }

    #[test]
    fn info_lines() {
        let s = "https://h.example.com";
        let l = describe_info(
            s,
            true,
            Ok((200, r#"{"version":"1.2.3","commit":"abcdef0123"}"#.into())),
        );
        assert_eq!(l.version.as_deref(), Some("1.2.3"));
        assert_eq!(l.commit.as_deref(), Some("abcdef0"));
        assert_eq!(l.note, None);
        assert!(l.reachable);
        let l = describe_info(s, true, Ok((404, "Not found".into())));
        assert!(l.reachable && l.version.is_none() && l.note.unwrap().contains("older server"));
        let l = describe_info(s, true, Ok((200, "<html>".into())));
        assert!(l.note.unwrap().contains("does not report"));
        let l = describe_info(s, true, Ok((401, String::new())));
        assert!(!l.reachable);
        assert!(l.note.unwrap().contains("Wrong username"));
        let l = describe_info(s, true, Err(TransportFailure::Refused));
        assert!(!l.reachable && l.version.is_none() && l.note.unwrap().contains("refused"));
    }
}
