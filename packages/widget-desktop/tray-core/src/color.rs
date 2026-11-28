/// Tray icon colour. Precedence: Red > Amber > Blue > Green.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TrayColor {
    Green,
    Blue,
    Amber,
    Red,
}

/// Red if a critical/high finding is open or the last run ended `error`/`aborted`;
/// then Amber if approvals wait; then Blue while a run is `running`; else Green.
pub fn tray_color(open_approvals: usize, has_critical: bool, run_status: &str) -> TrayColor {
    if has_critical || matches!(run_status, "error" | "aborted") {
        TrayColor::Red
    } else if open_approvals > 0 {
        TrayColor::Amber
    } else if run_status == "running" {
        TrayColor::Blue
    } else {
        TrayColor::Green
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use TrayColor::*;

    #[test]
    fn idle_is_green() {
        assert_eq!(tray_color(0, false, "finished"), Green);
        assert_eq!(tray_color(0, false, ""), Green);
    }

    #[test]
    fn running_is_blue() {
        assert_eq!(tray_color(0, false, "running"), Blue);
    }

    #[test]
    fn approvals_beat_running() {
        assert_eq!(tray_color(1, false, "running"), Amber);
        assert_eq!(tray_color(3, false, "finished"), Amber);
    }

    #[test]
    fn critical_beats_approvals_and_running() {
        assert_eq!(tray_color(2, true, "running"), Red);
        assert_eq!(tray_color(0, true, "finished"), Red);
    }

    #[test]
    fn run_error_or_aborted_is_red_even_with_approvals() {
        assert_eq!(tray_color(0, false, "error"), Red);
        assert_eq!(tray_color(5, false, "aborted"), Red);
    }

    #[test]
    fn zero_approvals_boundary() {
        assert_eq!(tray_color(0, false, "finished"), Green);
        assert_eq!(tray_color(1, false, "finished"), Amber);
    }

    #[test]
    fn unknown_status_is_green() {
        assert_eq!(tray_color(0, false, "weird"), Green);
    }
}
