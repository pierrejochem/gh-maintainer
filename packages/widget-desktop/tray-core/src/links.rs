use url::Url;

/// What to do with a navigation or new-window request from the main webview.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LinkAction {
    /// Same origin as the status server: stay in the webview.
    AllowInWebview,
    /// Another http(s) URL: open in the system browser, not in the webview.
    OpenExternal,
    /// Anything else (javascript:, file:, data:, custom schemes...): drop it.
    Deny,
}

/// Same scheme, host and (default-resolved) port. Userinfo, path and query
/// are ignored. Works for non-special schemes such as `tauri://localhost` too.
pub fn same_origin(a: &Url, b: &Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str().is_some()
        && a.host_str() == b.host_str()
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Decides how a link from the main webview is handled. The main window
/// never leaves the server origin; other http(s) links go to the browser.
/// With no server configured, every http(s) URL opens externally.
pub fn external_link_action(server_origin: Option<&Url>, url: &Url) -> LinkAction {
    if !matches!(url.scheme(), "http" | "https") {
        return LinkAction::Deny;
    }
    match server_origin {
        Some(server) if same_origin(server, url) => LinkAction::AllowInWebview,
        _ => LinkAction::OpenExternal,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    #[test]
    fn same_origin_stays_in_the_webview() {
        let server = u("https://ghm.example.com/");
        for url in [
            "https://ghm.example.com/",
            "https://ghm.example.com/state?x=1#y",
            "https://ghm.example.com:443/approve/a",
            "https://jo:pw@ghm.example.com/state",
        ] {
            assert_eq!(
                external_link_action(Some(&server), &u(url)),
                LinkAction::AllowInWebview,
                "{url}"
            );
        }
    }

    #[test]
    fn other_http_origins_open_externally() {
        let server = u("https://ghm.example.com/");
        for url in [
            "https://github.com/o/a/pull/1",
            "http://ghm.example.com/",       // different scheme
            "https://ghm.example.com:8443/", // different port
            "https://evil.ghm.example.com/",
        ] {
            assert_eq!(
                external_link_action(Some(&server), &u(url)),
                LinkAction::OpenExternal,
                "{url}"
            );
        }
        assert_eq!(
            external_link_action(None, &u("https://github.com/")),
            LinkAction::OpenExternal
        );
    }

    #[test]
    fn other_schemes_are_denied() {
        let server = u("https://ghm.example.com/");
        for url in [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html,<script>alert(1)</script>",
            "mailto:a@b.c",
            "tauri://localhost/index.html",
            "about:blank",
        ] {
            assert_eq!(
                external_link_action(Some(&server), &u(url)),
                LinkAction::Deny,
                "{url}"
            );
            assert_eq!(
                external_link_action(None, &u(url)),
                LinkAction::Deny,
                "{url}"
            );
        }
    }

    #[test]
    fn same_origin_compares_scheme_host_port() {
        assert!(same_origin(
            &u("tauri://localhost/index.html"),
            &u("tauri://localhost/")
        ));
        assert!(!same_origin(&u("tauri://localhost/"), &u("tauri://other/")));
        assert!(same_origin(
            &u("http://tauri.localhost/a"),
            &u("http://tauri.localhost:80/b")
        ));
        assert!(!same_origin(&u("http://h/"), &u("https://h/")));
    }
}
