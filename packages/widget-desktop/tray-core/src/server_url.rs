use url::Url;

/// The configured status-server URL, split into a clean base URL and optional
/// basic-auth credentials (`https://user:pass@host`). The credentials never
/// appear in [`ServerUrl::redacted`] or in the `Debug` output.
#[derive(Clone, PartialEq)]
pub struct ServerUrl {
    /// Base URL without credentials, always ending in `/`.
    base: Url,
    /// Percent-decoded `(user, password)`.
    credentials: Option<(String, String)>,
}

impl ServerUrl {
    /// Parses and validates a user-entered URL (http/https only).
    pub fn parse(input: &str) -> Result<Self, String> {
        // url's error messages never include the input, so they are safe to show.
        let mut url = Url::parse(input.trim()).map_err(|e| format!("invalid URL: {e}"))?;
        if !matches!(url.scheme(), "http" | "https") {
            return Err(format!(
                "unsupported scheme '{}': use http or https",
                url.scheme()
            ));
        }
        if url.host_str().is_none_or(str::is_empty) {
            return Err("URL has no host".into());
        }
        let decode = |s: &str| {
            percent_encoding::percent_decode_str(s)
                .decode_utf8_lossy()
                .into_owned()
        };
        let credentials = if url.username().is_empty() && url.password().is_none() {
            None
        } else {
            Some((decode(url.username()), decode(url.password().unwrap_or(""))))
        };
        // Cannot fail for http(s) URLs with a host.
        let _ = url.set_username("");
        let _ = url.set_password(None);
        url.set_query(None);
        url.set_fragment(None);
        if url.path() != "/" {
            return Err(
                "the server URL must point at the root (e.g. https://ghm.example.com): \
                 the widget uses root-absolute paths like /state"
                    .into(),
            );
        }
        Ok(ServerUrl {
            base: url,
            credentials,
        })
    }

    /// Clean base URL (no credentials).
    pub fn base(&self) -> &Url {
        &self.base
    }

    pub fn credentials(&self) -> Option<(&str, &str)> {
        self.credentials
            .as_ref()
            .map(|(u, p)| (u.as_str(), p.as_str()))
    }

    /// Safe for logs: never contains the credentials.
    pub fn redacted(&self) -> String {
        self.base.to_string()
    }

    /// `GET /state` (no credentials; send them as a Basic auth header).
    pub fn state_url(&self) -> Url {
        self.endpoint("state")
    }

    /// `GET /stream?lastEventId=<n>`.
    pub fn stream_url(&self, last_event_id: u64) -> Url {
        let mut u = self.endpoint("stream");
        u.query_pairs_mut()
            .append_pair("lastEventId", &last_event_id.to_string());
        u
    }

    fn endpoint(&self, path: &str) -> Url {
        // base always ends in '/', so join appends instead of replacing.
        self.base
            .join(path)
            .expect("relative path joins onto an http(s) base")
    }

    fn with_credentials(&self, mut u: Url) -> Url {
        if let Some((user, pass)) = &self.credentials {
            let _ = u.set_username(user);
            let _ = u.set_password(if pass.is_empty() { None } else { Some(pass) });
        }
        u
    }

    /// `/state` with the credentials embedded: the webview loads it once so it
    /// caches the basic-auth credentials, then moves on to [`Self::base`].
    /// (A page loaded from a URL with credentials cannot `fetch()` relative
    /// URLs in Chromium-based webviews, so the widget itself is loaded clean.)
    /// None when there are no credentials.
    pub fn auth_prime_url(&self) -> Option<Url> {
        self.credentials.as_ref()?;
        Some(self.with_credentials(self.state_url()))
    }

    /// The original URL, credentials included, for storing in settings.
    pub fn to_stored_string(&self) -> String {
        self.with_credentials(self.base.clone()).to_string()
    }
}

impl std::fmt::Debug for ServerUrl {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ServerUrl")
            .field("base", &self.redacted())
            .field("has_credentials", &self.credentials.is_some())
            .finish()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plain_url_gets_trailing_slash_and_no_credentials() {
        let u = ServerUrl::parse("https://ghm.example.com").unwrap();
        assert_eq!(u.base().as_str(), "https://ghm.example.com/");
        assert_eq!(u.credentials(), None);
        assert_eq!(u.auth_prime_url(), None);
        assert_eq!(u.state_url().as_str(), "https://ghm.example.com/state");
        assert_eq!(
            u.stream_url(42).as_str(),
            "https://ghm.example.com/stream?lastEventId=42"
        );
    }

    #[test]
    fn credentials_are_split_off_and_decoded() {
        let u = ServerUrl::parse("  https://jo:p%40ss%3Aword@ghm.example.com:8443/  ").unwrap();
        assert_eq!(u.base().as_str(), "https://ghm.example.com:8443/");
        assert_eq!(u.credentials(), Some(("jo", "p@ss:word")));
        assert_eq!(u.state_url().as_str(), "https://ghm.example.com:8443/state");
        assert_eq!(
            u.stream_url(0).as_str(),
            "https://ghm.example.com:8443/stream?lastEventId=0"
        );
        let prime = u.auth_prime_url().unwrap();
        assert_eq!(prime.username(), "jo");
        assert_eq!(prime.password(), Some("p%40ss%3Aword"));
        assert_eq!(prime.path(), "/state");
        assert_eq!(
            u.to_stored_string(),
            "https://jo:p%40ss%3Aword@ghm.example.com:8443/"
        );
    }

    #[test]
    fn redacted_and_debug_never_show_the_password() {
        let u = ServerUrl::parse("https://jo:secret@ghm.example.com").unwrap();
        assert_eq!(u.redacted(), "https://ghm.example.com/");
        let dbg = format!("{u:?}");
        assert!(!dbg.contains("secret") && !dbg.contains("jo:"), "{dbg}");
    }

    #[test]
    fn user_without_password_counts_as_credentials() {
        let u = ServerUrl::parse("http://jo@localhost:8080").unwrap();
        assert_eq!(u.credentials(), Some(("jo", "")));
    }

    #[test]
    fn non_root_path_is_rejected() {
        // widget-web uses root-absolute paths (/state, /stream, /approve).
        for bad in [
            "https://h.example.com/ghm",
            "https://h.example.com/ghm/",
            "https://jo:pw@h.example.com/a/b",
        ] {
            let err = ServerUrl::parse(bad).unwrap_err();
            assert!(err.contains("root"), "{err}");
            assert!(!err.contains("pw"), "{err}");
        }
        assert!(ServerUrl::parse("https://h.example.com/").is_ok());
    }

    #[test]
    fn query_and_fragment_are_dropped() {
        let u = ServerUrl::parse("https://h.example.com/?x=1#y").unwrap();
        assert_eq!(u.base().as_str(), "https://h.example.com/");
    }

    #[test]
    fn rejects_bad_input() {
        assert!(ServerUrl::parse("").is_err());
        assert!(ServerUrl::parse("not a url").is_err());
        assert!(ServerUrl::parse("ftp://h.example.com").is_err());
        assert!(ServerUrl::parse("file:///etc/passwd").is_err());
    }

    #[test]
    fn error_message_does_not_echo_credentials() {
        let err = ServerUrl::parse("ftp://jo:secret@h.example.com").unwrap_err();
        assert!(!err.contains("secret"), "{err}");
    }
}
