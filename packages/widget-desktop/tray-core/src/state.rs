use std::collections::{BTreeMap, BTreeSet};

use serde::Deserialize;
use serde_json::Value;

use crate::color::{tray_color, TrayColor};
use crate::notify::notification_for;

/// A stored event as served by `/state` (`recentEvents`) and `/stream`.
#[derive(Debug, Clone, Deserialize, PartialEq)]
pub struct StoredEvent {
    pub id: u64,
    #[serde(rename = "runId", default)]
    pub run_id: String,
    #[serde(default)]
    pub ts: String,
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default)]
    pub repo: Option<String>,
    #[serde(default)]
    pub data: Value,
}

/// Result of [`TrayState::apply`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ApplyOutcome {
    /// `id <= last_event_id`: ignored.
    Duplicate,
    Applied {
        /// An `approval.requested` opened an approval that was not open before.
        newly_opened_approval: bool,
    },
}

impl ApplyOutcome {
    pub fn is_applied(self) -> bool {
        matches!(self, ApplyOutcome::Applied { .. })
    }
}

/// The slice of the widget state the tray needs: open approvals, open
/// findings (id -> severity) and the status of the latest run.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct TrayState {
    pub last_event_id: u64,
    /// Open approval ids (`repo#pr`).
    pub approvals: BTreeSet<String>,
    /// Open finding id -> severity.
    pub findings: BTreeMap<String, String>,
    /// Status of the latest run ("" when no run was seen).
    pub run_status: String,
}

impl TrayState {
    /// Builds the state from a `/state` snapshot JSON body.
    pub fn from_snapshot_json(json: &str) -> Result<Self, serde_json::Error> {
        let v: Value = serde_json::from_str(json)?;
        Ok(Self::from_snapshot(&v))
    }

    /// Builds the state from a parsed `/state` snapshot.
    pub fn from_snapshot(snapshot: &Value) -> Self {
        let approvals = arr(snapshot, "approvals")
            .filter(|a| a.get("status").and_then(Value::as_str) == Some("open"))
            .filter_map(|a| a.get("id").and_then(Value::as_str).map(str::to_string))
            .collect();
        let findings = arr(snapshot, "findings")
            .filter_map(|f| Some((s(f, "id")?.to_string(), s(f, "severity")?.to_string())))
            .collect();
        TrayState {
            last_event_id: snapshot
                .get("lastEventId")
                .and_then(Value::as_u64)
                .unwrap_or(0),
            approvals,
            findings,
            run_status: snapshot
                .get("run")
                .and_then(|r| s(r, "status"))
                .unwrap_or("")
                .to_string(),
        }
    }

    /// Applies one stream event. Returns `Duplicate` when `id <= last_event_id`
    /// (ignored). Mirrors the widget-web reducer for approvals, findings and
    /// run status; unknown types and malformed data only advance `last_event_id`.
    pub fn apply(&mut self, e: &StoredEvent) -> ApplyOutcome {
        if e.id <= self.last_event_id {
            return ApplyOutcome::Duplicate;
        }
        let mut newly_opened_approval = false;
        self.last_event_id = e.id;
        let d = &e.data;
        match e.kind.as_str() {
            "run.started" => self.run_status = "running".into(),
            "run.finished" => self.run_status = "finished".into(),
            "approval.requested" => {
                let valid = d.get("ignored").and_then(Value::as_bool) != Some(true)
                    && s(d, "title").is_some()
                    && s(d, "url").is_some()
                    && matches!(s(d, "reason"), Some("major" | "manual-fix" | "conflict-fix"));
                if let (true, Some(id)) = (valid, approval_id(e)) {
                    newly_opened_approval = self.approvals.insert(id);
                }
            }
            "pr.merged" | "approval.rejected" | "approval.closed" => {
                if let Some(id) = approval_id(e) {
                    self.approvals.remove(&id);
                }
            }
            "finding.new" => {
                let valid = ["id", "source", "rule", "title"]
                    .iter()
                    .all(|k| s(d, k).is_some());
                if let (true, Some(sev @ ("critical" | "high" | "medium" | "low"))) =
                    (valid, s(d, "severity"))
                {
                    self.findings
                        .insert(s(d, "id").unwrap_or_default().to_string(), sev.to_string());
                }
            }
            "finding.resolved" => {
                if let Some(id) = s(d, "id") {
                    self.findings.remove(id);
                }
            }
            _ => {}
        }
        ApplyOutcome::Applied {
            newly_opened_approval,
        }
    }

    /// Applies the event and returns the notification it deserves, if any.
    /// An `approval.requested` for an approval that is already open (the agent
    /// re-requests pending PRs every run) does not notify again.
    pub fn process(&mut self, e: &StoredEvent) -> Option<(String, String)> {
        match self.apply(e) {
            ApplyOutcome::Duplicate => None,
            ApplyOutcome::Applied {
                newly_opened_approval,
            } => {
                if e.kind == "approval.requested" && !newly_opened_approval {
                    return None;
                }
                notification_for(e)
            }
        }
    }

    pub fn open_approvals(&self) -> usize {
        self.approvals.len()
    }

    /// Any open finding with severity critical or high.
    pub fn has_critical(&self) -> bool {
        self.findings
            .values()
            .any(|sev| sev == "critical" || sev == "high")
    }

    pub fn color(&self) -> TrayColor {
        tray_color(self.open_approvals(), self.has_critical(), &self.run_status)
    }
}

fn s<'a>(v: &'a Value, key: &str) -> Option<&'a str> {
    v.get(key).and_then(Value::as_str)
}

fn arr<'a>(v: &'a Value, key: &str) -> impl Iterator<Item = &'a Value> {
    v.get(key).and_then(Value::as_array).into_iter().flatten()
}

/// `repo#pr` when the event has a repo and a positive integer `data.pr`.
fn approval_id(e: &StoredEvent) -> Option<String> {
    let repo = e.repo.as_deref().filter(|r| !r.is_empty())?;
    let pr = e
        .data
        .get("pr")
        .and_then(Value::as_u64)
        .filter(|&p| p > 0)?;
    Some(format!("{repo}#{pr}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn ev(id: u64, kind: &str, repo: Option<&str>, data: Value) -> StoredEvent {
        StoredEvent {
            id,
            run_id: "r1".into(),
            ts: "2026-11-28T00:00:00Z".into(),
            kind: kind.into(),
            repo: repo.map(Into::into),
            data,
        }
    }

    fn approval_data(pr: u64) -> Value {
        json!({ "pr": pr, "title": "Bump x", "url": "https://github.com/o/a/pull/1", "reason": "major" })
    }

    fn finding_data(id: &str, severity: &str) -> Value {
        json!({ "id": id, "source": "trivy", "rule": "CVE-1", "severity": severity, "title": "bad thing" })
    }

    const SNAPSHOT: &str = r#"{
        "run": { "id": "r1", "status": "running", "startedAt": "2026-11-28T00:00:00Z" },
        "repos": [],
        "approvals": [
            { "id": "o/a#1", "repo": "o/a", "pr": 1, "title": "t", "url": "u", "reason": "major", "status": "open" },
            { "id": "o/a#2", "repo": "o/a", "pr": 2, "title": "t", "url": "u", "reason": "major", "status": "merged" }
        ],
        "findings": [
            { "id": "f1", "repo": "o/a", "source": "trivy", "rule": "x", "severity": "high", "title": "t" },
            { "id": "f2", "repo": "o/a", "source": "trivy", "rule": "y", "severity": "low", "title": "t" }
        ],
        "lastEventId": 42,
        "dryRun": false,
        "recentEvents": []
    }"#;

    #[test]
    fn builds_from_snapshot() {
        let s = TrayState::from_snapshot_json(SNAPSHOT).unwrap();
        assert_eq!(s.last_event_id, 42);
        assert_eq!(s.run_status, "running");
        assert_eq!(s.open_approvals(), 1);
        assert!(s.approvals.contains("o/a#1"));
        assert_eq!(s.findings.len(), 2);
        assert!(s.has_critical());
        assert_eq!(s.color(), TrayColor::Red);
    }

    #[test]
    fn snapshot_with_null_run_is_green() {
        let s = TrayState::from_snapshot_json(
            r#"{"run":null,"repos":[],"approvals":[],"findings":[],"lastEventId":0,"dryRun":false,"recentEvents":[]}"#,
        )
        .unwrap();
        assert_eq!(s.run_status, "");
        assert_eq!(s.color(), TrayColor::Green);
    }

    #[test]
    fn invalid_snapshot_json_is_an_error() {
        assert!(TrayState::from_snapshot_json("not json").is_err());
    }

    #[test]
    fn ignores_duplicate_ids() {
        let mut s = TrayState {
            last_event_id: 10,
            ..Default::default()
        };
        assert!(!s
            .apply(&ev(10, "approval.requested", Some("o/a"), approval_data(1)))
            .is_applied());
        assert!(!s
            .apply(&ev(3, "approval.requested", Some("o/a"), approval_data(1)))
            .is_applied());
        assert_eq!(s.open_approvals(), 0);
        assert!(s
            .apply(&ev(11, "approval.requested", Some("o/a"), approval_data(1)))
            .is_applied());
        assert_eq!(s.open_approvals(), 1);
        assert_eq!(s.last_event_id, 11);
    }

    #[test]
    fn unknown_events_only_advance_the_id() {
        let mut s = TrayState::default();
        assert!(s
            .apply(&ev(1, "something.new", Some("o/a"), json!({})))
            .is_applied());
        assert!(s
            .apply(&ev(
                2,
                "action.would_merge",
                Some("o/a"),
                json!({ "pr": 1 })
            ))
            .is_applied());
        assert_eq!(s.last_event_id, 2);
        assert_eq!(
            s,
            TrayState {
                last_event_id: 2,
                ..Default::default()
            }
        );
    }

    #[test]
    fn run_status_follows_run_events() {
        let mut s = TrayState::default();
        s.apply(&ev(1, "run.started", None, json!({ "dryRun": true })));
        assert_eq!(s.run_status, "running");
        assert_eq!(s.color(), TrayColor::Blue);
        s.apply(&ev(2, "run.finished", None, json!({ "merged": 1 })));
        assert_eq!(s.run_status, "finished");
        assert_eq!(s.color(), TrayColor::Green);
    }

    #[test]
    fn approval_requested_adds_and_dedupes() {
        let mut s = TrayState::default();
        s.apply(&ev(1, "approval.requested", Some("o/a"), approval_data(1)));
        s.apply(&ev(2, "approval.requested", Some("o/a"), approval_data(1)));
        s.apply(&ev(3, "approval.requested", Some("o/b"), approval_data(1)));
        assert_eq!(s.open_approvals(), 2);
        assert_eq!(s.color(), TrayColor::Amber);
    }

    #[test]
    fn ignored_or_malformed_approval_requested_is_skipped() {
        let mut s = TrayState::default();
        let mut d = approval_data(1);
        d["ignored"] = json!(true);
        s.apply(&ev(1, "approval.requested", Some("o/a"), d));
        s.apply(&ev(2, "approval.requested", None, approval_data(1)));
        s.apply(&ev(
            3,
            "approval.requested",
            Some("o/a"),
            json!({ "pr": 0, "title": "t", "url": "u", "reason": "major" }),
        ));
        s.apply(&ev(
            4,
            "approval.requested",
            Some("o/a"),
            json!({ "pr": 1, "title": "t", "url": "u", "reason": "nope" }),
        ));
        assert_eq!(s.open_approvals(), 0);
        assert_eq!(s.last_event_id, 4);
    }

    #[test]
    fn approval_removed_on_merge_reject_close() {
        let mut s = TrayState::default();
        for pr in 1..=4 {
            s.apply(&ev(
                pr,
                "approval.requested",
                Some("o/a"),
                approval_data(pr),
            ));
        }
        s.apply(&ev(10, "pr.merged", Some("o/a"), json!({ "pr": 1 })));
        s.apply(&ev(
            11,
            "approval.rejected",
            Some("o/a"),
            json!({ "pr": 2, "reason": "no" }),
        ));
        s.apply(&ev(
            12,
            "approval.closed",
            Some("o/a"),
            json!({ "pr": 3, "reason": "gone" }),
        ));
        // other repo, same pr: untouched
        s.apply(&ev(13, "pr.merged", Some("o/b"), json!({ "pr": 4 })));
        assert_eq!(
            s.approvals.iter().cloned().collect::<Vec<_>>(),
            vec!["o/a#4".to_string()]
        );
    }

    #[test]
    fn findings_added_and_resolved() {
        let mut s = TrayState::default();
        s.apply(&ev(
            1,
            "finding.new",
            Some("o/a"),
            finding_data("f1", "critical"),
        ));
        s.apply(&ev(
            2,
            "finding.new",
            Some("o/a"),
            finding_data("f2", "medium"),
        ));
        s.apply(&ev(
            3,
            "finding.new",
            Some("o/a"),
            finding_data("f3", "bogus"),
        ));
        assert_eq!(s.findings.len(), 2);
        assert!(s.has_critical());
        assert_eq!(s.color(), TrayColor::Red);
        s.apply(&ev(
            4,
            "finding.resolved",
            Some("o/a"),
            json!({ "id": "f1" }),
        ));
        assert!(!s.has_critical());
        assert_eq!(s.findings.len(), 1);
        s.apply(&ev(
            5,
            "finding.resolved",
            Some("o/a"),
            json!({ "id": "unknown" }),
        ));
        assert_eq!(s.findings.len(), 1);
    }

    #[test]
    fn low_and_medium_findings_are_not_critical() {
        let mut s = TrayState::default();
        s.apply(&ev(
            1,
            "finding.new",
            Some("o/a"),
            finding_data("f1", "low"),
        ));
        s.apply(&ev(
            2,
            "finding.new",
            Some("o/a"),
            finding_data("f2", "medium"),
        ));
        assert!(!s.has_critical());
        s.apply(&ev(
            3,
            "finding.new",
            Some("o/a"),
            finding_data("f3", "high"),
        ));
        assert!(s.has_critical());
    }

    #[test]
    fn event_deserializes_from_stream_json() {
        let e: StoredEvent = serde_json::from_str(
            r#"{"id":5,"runId":"r1","ts":"t","type":"pr.merged","repo":"o/a","data":{"pr":3}}"#,
        )
        .unwrap();
        assert_eq!(e.id, 5);
        assert_eq!(e.kind, "pr.merged");
        assert_eq!(e.repo.as_deref(), Some("o/a"));
        assert_eq!(e.data["pr"], 3);
    }

    fn titles(s: &mut TrayState, events: &[StoredEvent]) -> Vec<String> {
        events
            .iter()
            .filter_map(|e| s.process(e))
            .map(|(t, _)| t)
            .collect()
    }

    #[test]
    fn apply_reports_newly_opened_approvals() {
        let mut s = TrayState::default();
        let e1 = ev(1, "approval.requested", Some("o/a"), approval_data(1));
        let e2 = ev(2, "approval.requested", Some("o/a"), approval_data(1));
        assert_eq!(
            s.apply(&e1),
            ApplyOutcome::Applied {
                newly_opened_approval: true
            }
        );
        assert_eq!(
            s.apply(&e2),
            ApplyOutcome::Applied {
                newly_opened_approval: false
            }
        );
        assert_eq!(s.apply(&e2), ApplyOutcome::Duplicate);
    }

    #[test]
    fn re_requested_open_approval_notifies_once() {
        let mut s = TrayState::default();
        let out = titles(
            &mut s,
            &[
                ev(1, "approval.requested", Some("o/a"), approval_data(1)),
                ev(2, "approval.requested", Some("o/a"), approval_data(1)),
                ev(3, "approval.requested", Some("o/a"), approval_data(1)),
            ],
        );
        assert_eq!(out.len(), 1);
    }

    #[test]
    fn approval_from_snapshot_does_not_notify_when_re_requested() {
        let mut s = TrayState::from_snapshot_json(SNAPSHOT).unwrap();
        let e = ev(43, "approval.requested", Some("o/a"), approval_data(1));
        assert_eq!(s.process(&e), None);
    }

    #[test]
    fn rejected_or_closed_then_re_requested_notifies_again() {
        let mut s = TrayState::default();
        let mut newer = approval_data(1);
        newer["title"] = json!("Bump x to 3");
        newer["reason"] = json!("manual-fix");
        let out = titles(
            &mut s,
            &[
                ev(1, "approval.requested", Some("o/a"), approval_data(1)),
                ev(
                    2,
                    "approval.rejected",
                    Some("o/a"),
                    json!({ "pr": 1, "reason": "no" }),
                ),
                ev(3, "approval.requested", Some("o/a"), newer.clone()),
                ev(
                    4,
                    "approval.closed",
                    Some("o/a"),
                    json!({ "pr": 1, "reason": "gone" }),
                ),
                ev(5, "approval.requested", Some("o/a"), newer),
            ],
        );
        assert_eq!(
            out,
            vec![
                "Approval needed (major)",
                "Approval needed (manual-fix)",
                "Approval needed (manual-fix)"
            ]
        );
    }

    #[test]
    fn conflict_fix_approval_notifies() {
        let mut s = TrayState::default();
        let mut data = approval_data(1);
        data["reason"] = json!("conflict-fix");
        let out = titles(&mut s, &[ev(1, "approval.requested", Some("o/a"), data)]);
        assert_eq!(out, vec!["Approval needed (conflict-fix)"]);
    }

    #[test]
    fn process_skips_duplicates_and_ignored_and_passes_findings() {
        let mut s = TrayState {
            last_event_id: 5,
            ..Default::default()
        };
        assert_eq!(
            s.process(&ev(
                5,
                "finding.new",
                Some("o/a"),
                finding_data("f", "critical")
            )),
            None
        );
        let mut d = approval_data(1);
        d["ignored"] = json!(true);
        assert_eq!(
            s.process(&ev(6, "approval.requested", Some("o/a"), d)),
            None
        );
        assert_eq!(
            s.process(&ev(
                7,
                "finding.new",
                Some("o/a"),
                finding_data("f", "critical")
            )),
            Some(("Critical finding".into(), "o/a: bad thing".into()))
        );
        assert_eq!(
            s.process(&ev(8, "pr.merged", Some("o/a"), json!({ "pr": 1 }))),
            None
        );
    }
}
