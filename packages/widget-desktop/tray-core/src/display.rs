use crate::color::TrayColor;
use crate::state::TrayState;

/// What the tray shows: a state colour, or grey while not connected.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayDisplay {
    Color(TrayColor),
    Disconnected,
}

/// `connected` is true from a successful `/state` until the cycle fails.
pub fn tray_display(connected: bool, state: &TrayState) -> TrayDisplay {
    if connected {
        TrayDisplay::Color(state.color())
    } else {
        TrayDisplay::Disconnected
    }
}

/// Tooltip text for the tray icon.
pub fn tray_tooltip(connected: bool, state: &TrayState) -> String {
    if !connected {
        return "gh-maintainer: disconnected".into();
    }
    let critical = state
        .findings
        .values()
        .filter(|s| *s == "critical" || *s == "high")
        .count();
    let run = if state.run_status.is_empty() {
        "none"
    } else {
        &state.run_status
    };
    format!(
        "gh-maintainer: {} approval(s), {critical} critical/high finding(s), run {run}",
        state.open_approvals()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(approvals: &[&str], findings: &[(&str, &str)], run: &str) -> TrayState {
        TrayState {
            last_event_id: 1,
            approvals: approvals.iter().map(|s| s.to_string()).collect(),
            findings: findings
                .iter()
                .map(|(i, s)| (i.to_string(), s.to_string()))
                .collect(),
            run_status: run.into(),
        }
    }

    #[test]
    fn disconnected_wins_over_any_state() {
        let s = state(&["o/a#1"], &[("f", "critical")], "error");
        assert_eq!(tray_display(false, &s), TrayDisplay::Disconnected);
        assert_eq!(
            tray_display(false, &TrayState::default()),
            TrayDisplay::Disconnected
        );
    }

    #[test]
    fn connected_shows_the_state_colour() {
        assert_eq!(
            tray_display(true, &TrayState::default()),
            TrayDisplay::Color(TrayColor::Green)
        );
        assert_eq!(
            tray_display(true, &state(&[], &[], "running")),
            TrayDisplay::Color(TrayColor::Blue)
        );
        assert_eq!(
            tray_display(true, &state(&["o/a#1"], &[], "running")),
            TrayDisplay::Color(TrayColor::Amber)
        );
        assert_eq!(
            tray_display(true, &state(&["o/a#1"], &[("f", "high")], "")),
            TrayDisplay::Color(TrayColor::Red)
        );
    }

    #[test]
    fn tooltips() {
        assert_eq!(
            tray_tooltip(false, &state(&["o/a#1"], &[], "running")),
            "gh-maintainer: disconnected"
        );
        assert_eq!(
            tray_tooltip(
                true,
                &state(
                    &["o/a#1", "o/b#2"],
                    &[("f", "high"), ("g", "low")],
                    "running"
                )
            ),
            "gh-maintainer: 2 approval(s), 1 critical/high finding(s), run running"
        );
        assert_eq!(
            tray_tooltip(true, &TrayState::default()),
            "gh-maintainer: 0 approval(s), 0 critical/high finding(s), run none"
        );
    }
}
