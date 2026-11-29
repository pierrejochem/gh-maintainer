use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use url::Url;

/// Everything but RFC 3986 unreserved characters. Stricter than the url
/// crate's userinfo set, which leaves `%` alone: a literal `%` in a password
/// would otherwise not survive a store/parse round trip.
const USERINFO: &AsciiSet = &NON_ALPHANUMERIC
    .remove(b'-')
    .remove(b'.')
    .remove(b'_')
    .remove(b'~');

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
            // Pre-encoded to ASCII alphanumerics, unreserved and `%XX`, which
            // the url crate keeps verbatim.
            let enc = |s: &str| utf8_percent_encode(s, USERINFO).to_string();
            let _ = u.set_username(&enc(user));
            let pass = enc(pass);
            let _ = u.set_password(if pass.is_empty() { None } else { Some(&pass) });
        }
        u
    }

    /// Builds the server URL from the settings form: a plain server address
    /// plus separate username / password fields (no hand-encoding needed).
    ///
    /// - Empty `username`: no credentials, unless the address itself carries
    ///   them (`https://user:pass@host`, accepted for backward compatibility).
    /// - `password` `None` or empty means "unchanged": the stored password is
    ///   kept, but only for the same origin, so a changed address never
    ///   silently receives the old password.
    pub fn from_form(
        server: &str,
        username: &str,
        password: Option<&str>,
        stored: Option<&ServerUrl>,
    ) -> Result<Self, String> {
        if server.len() > 2048 || username.len() > 512 || password.is_some_and(|p| p.len() > 1024) {
            return Err("input too long".into());
        }
        let parsed = Self::parse(server)?;
        let user = username.trim();
        let new_pass = password.filter(|p| !p.is_empty());
        if user.is_empty() {
            if new_pass.is_some() {
                return Err("enter a username for the password".into());
            }
            return Ok(parsed);
        }
        if parsed.credentials.is_some() {
            return Err(
                "put the username and password in their own fields, not in the server URL".into(),
            );
        }
        let pass = match new_pass {
            Some(p) => p.to_owned(),
            None => match stored.and_then(|s| s.credentials()) {
                Some((_, "")) => String::new(),
                Some((_, old)) => {
                    let same = stored.is_some_and(|s| crate::same_origin(s.base(), parsed.base()));
                    if !same {
                        return Err("the server address changed: enter the password again".into());
                    }
                    old.to_owned()
                }
                None => String::new(),
            },
        };
        Ok(ServerUrl {
            base: parsed.base,
            credentials: Some((user.to_owned(), pass)),
        })
    }

    /// Base URL for display: no credentials and no trailing `/` on a bare host.
    pub fn display_base(&self) -> String {
        self.base.as_str().trim_end_matches('/').to_owned()
    }

    /// `GET /info` (server version; newer status servers only).
    pub fn info_url(&self) -> Url {
        self.endpoint("info")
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
    fn special_characters_round_trip_through_the_stored_string() {
        let pass = "a%41@:/ #?é\\";
        let u = ServerUrl::from_form("https://h.example.com", "jo@corp", Some(pass), None).unwrap();
        let stored = u.to_stored_string();
        assert!(
            stored
                .starts_with("https://jo%40corp:a%2541%40%3A%2F%20%23%3F%C3%A9%5C@h.example.com/"),
            "{stored}"
        );
        let back = ServerUrl::parse(&stored).unwrap();
        assert_eq!(back.credentials(), Some(("jo@corp", pass)));
        assert_eq!(back, u);
        // The auth-prime URL decodes to the same credentials.
        let prime = u.auth_prime_url().unwrap();
        let dec = |s: &str| {
            percent_encoding::percent_decode_str(s)
                .decode_utf8_lossy()
                .into_owned()
        };
        assert_eq!(dec(prime.username()), "jo@corp");
        assert_eq!(dec(prime.password().unwrap()), pass);
    }

    #[test]
    fn legacy_stored_strings_still_parse() {
        let u = ServerUrl::parse("https://jo:p%40ss@ghm.example.com/").unwrap();
        assert_eq!(u.credentials(), Some(("jo", "p@ss")));
        assert_eq!(u.to_stored_string(), "https://jo:p%40ss@ghm.example.com/");
    }

    #[test]
    fn from_form_without_username_has_no_credentials() {
        let u = ServerUrl::from_form(" https://h.example.com ", "  ", None, None).unwrap();
        assert_eq!(u.credentials(), None);
        assert_eq!(u.base().as_str(), "https://h.example.com/");
        let err = ServerUrl::from_form("https://h.example.com", "", Some("pw"), None).unwrap_err();
        assert!(err.contains("username") && !err.contains("pw"), "{err}");
    }

    #[test]
    fn from_form_accepts_legacy_credentials_in_the_url_only_without_fields() {
        let u = ServerUrl::from_form("https://jo:pw@h.example.com", "", None, None).unwrap();
        assert_eq!(u.credentials(), Some(("jo", "pw")));
        let err =
            ServerUrl::from_form("https://jo:pw@h.example.com", "jo", Some("x"), None).unwrap_err();
        assert!(err.contains("own fields") && !err.contains("pw"), "{err}");
    }

    #[test]
    fn from_form_keeps_the_stored_password_for_the_same_origin() {
        let stored = ServerUrl::parse("https://old:secret@h.example.com").unwrap();
        for pw in [None, Some("")] {
            let u =
                ServerUrl::from_form("https://h.example.com/", "new", pw, Some(&stored)).unwrap();
            assert_eq!(u.credentials(), Some(("new", "secret")));
        }
        let u = ServerUrl::from_form("https://h.example.com", "new", Some("fresh"), Some(&stored))
            .unwrap();
        assert_eq!(u.credentials(), Some(("new", "fresh")));
    }

    #[test]
    fn from_form_never_sends_the_stored_password_to_another_origin() {
        let stored = ServerUrl::parse("https://jo:secret@h.example.com").unwrap();
        for other in [
            "https://evil.example.com",
            "http://h.example.com",
            "https://h.example.com:8443",
        ] {
            let err = ServerUrl::from_form(other, "jo", None, Some(&stored)).unwrap_err();
            assert!(
                err.contains("password again") && !err.contains("secret"),
                "{err}"
            );
        }
        // A user without password moves freely.
        let stored = ServerUrl::parse("https://jo@h.example.com").unwrap();
        let u =
            ServerUrl::from_form("https://evil.example.com", "jo", None, Some(&stored)).unwrap();
        assert_eq!(u.credentials(), Some(("jo", "")));
    }

    #[test]
    fn from_form_rejects_bad_addresses() {
        assert!(ServerUrl::from_form("", "jo", Some("pw"), None).is_err());
        assert!(ServerUrl::from_form("https://h.example.com/sub", "jo", Some("pw"), None).is_err());
        let long = "x".repeat(2000);
        let err =
            ServerUrl::from_form("https://h.example.com", "jo", Some(&long), None).unwrap_err();
        assert_eq!(err, "input too long");
    }

    #[test]
    fn display_base_and_info_url() {
        let u = ServerUrl::parse("https://jo:pw@h.example.com:8443").unwrap();
        assert_eq!(u.display_base(), "https://h.example.com:8443");
        assert_eq!(u.info_url().as_str(), "https://h.example.com:8443/info");
    }

    #[test]
    fn error_message_does_not_echo_credentials() {
        let err = ServerUrl::parse("ftp://jo:secret@h.example.com").unwrap_err();
        assert!(!err.contains("secret"), "{err}");
    }
}
