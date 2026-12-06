use crate::state::StoredEvent;

/// Maximum notification body length, in characters.
pub const BODY_MAX: usize = 200;

/// Returns `(title, body)` for events that deserve a native notification:
/// `approval.requested` (unless `data.ignored`) and `finding.new` with
/// severity critical or high. The body is `repo: title`, trimmed to 200 chars.
pub fn notification_for(e: &StoredEvent) -> Option<(String, String)> {
    let d = &e.data;
    let title_of = |v: &serde_json::Value| {
        v.get("title")
            .and_then(|t| t.as_str())
            .unwrap_or("")
            .to_string()
    };
    match e.kind.as_str() {
        "approval.requested" => {
            if d.get("ignored").and_then(|v| v.as_bool()) == Some(true) {
                return None;
            }
            let repo = e.repo.as_deref().unwrap_or("");
            let title = match d.get("reason").and_then(|r| r.as_str()) {
                Some(reason) => format!("Approval needed ({reason})"),
                None => "Approval needed".to_string(),
            };
            Some((title, body(repo, &title_of(d))))
        }
        "finding.new" => {
            let label = match d.get("severity").and_then(|s| s.as_str()) {
                Some("critical") => "Critical",
                Some("high") => "High",
                _ => return None,
            };
            let repo = e
                .repo
                .as_deref()
                .or_else(|| d.get("repo").and_then(|r| r.as_str()))
                .unwrap_or("");
            Some((format!("{label} finding"), body(repo, &title_of(d))))
        }
        _ => None,
    }
}

fn body(repo: &str, title: &str) -> String {
    let full = if repo.is_empty() {
        title.to_string()
    } else {
        format!("{repo}: {title}")
    };
    if full.chars().count() <= BODY_MAX {
        return full;
    }
    let mut s: String = full.chars().take(BODY_MAX - 1).collect();
    s.push('…');
    s
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{json, Value};

    fn ev(kind: &str, repo: Option<&str>, data: Value) -> StoredEvent {
        StoredEvent {
            id: 1,
            run_id: "r".into(),
            ts: "t".into(),
            kind: kind.into(),
            repo: repo.map(Into::into),
            data,
        }
    }

    #[test]
    fn approval_requested_notifies() {
        let e = ev(
            "approval.requested",
            Some("o/a"),
            json!({ "pr": 3, "title": "Bump react to 20", "url": "u", "reason": "major" }),
        );
        let (title, body) = notification_for(&e).unwrap();
        assert_eq!(title, "Approval needed (major)");
        assert_eq!(body, "o/a: Bump react to 20");
    }

    #[test]
    fn ignored_approval_does_not_notify() {
        let e = ev(
            "approval.requested",
            Some("o/a"),
            json!({ "pr": 3, "title": "t", "url": "u", "reason": "major", "ignored": true }),
        );
        assert_eq!(notification_for(&e), None);
    }

    #[test]
    fn critical_and_high_findings_notify() {
        let e = ev(
            "finding.new",
            Some("o/a"),
            json!({ "id": "f", "source": "trivy", "rule": "r", "severity": "critical", "title": "RCE" }),
        );
        assert_eq!(
            notification_for(&e),
            Some(("Critical finding".into(), "o/a: RCE".into()))
        );
        let e = ev(
            "finding.new",
            Some("o/b"),
            json!({ "id": "f", "source": "trivy", "rule": "r", "severity": "high", "title": "XSS" }),
        );
        assert_eq!(
            notification_for(&e),
            Some(("High finding".into(), "o/b: XSS".into()))
        );
    }

    #[test]
    fn finding_repo_falls_back_to_data_repo() {
        let e = ev(
            "finding.new",
            None,
            json!({ "id": "f", "repo": "o/c", "severity": "high", "title": "XSS" }),
        );
        assert_eq!(notification_for(&e).unwrap().1, "o/c: XSS");
    }

    #[test]
    fn medium_low_findings_and_other_events_do_not_notify() {
        for sev in ["medium", "low"] {
            let e = ev(
                "finding.new",
                Some("o/a"),
                json!({ "id": "f", "severity": sev, "title": "x" }),
            );
            assert_eq!(notification_for(&e), None);
        }
        assert_eq!(
            notification_for(&ev("pr.merged", Some("o/a"), json!({ "pr": 1 }))),
            None
        );
        assert_eq!(notification_for(&ev("run.started", None, json!({}))), None);
    }

    #[test]
    fn body_is_trimmed_to_200_chars() {
        let long = "é".repeat(500);
        let e = ev(
            "approval.requested",
            Some("o/a"),
            json!({ "pr": 1, "title": long, "url": "u", "reason": "manual-fix" }),
        );
        let (_, body) = notification_for(&e).unwrap();
        assert_eq!(body.chars().count(), BODY_MAX);
        assert!(body.starts_with("o/a: éé"));
        assert!(body.ends_with('…'));
    }
}
