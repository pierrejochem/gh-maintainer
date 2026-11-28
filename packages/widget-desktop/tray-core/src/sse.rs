/// Incremental Server-Sent Events parser.
///
/// Feed it chunks as they arrive; it returns each complete `message` frame
/// as `(id, data)`. Comments (`: ping`) are skipped, CRLF line endings are
/// accepted (also when `\r` and `\n` arrive in different chunks), and frames
/// split across chunks are reassembled. Frames with an `event:` other than
/// `message` are dropped.
#[derive(Debug, Default)]
pub struct SseParser {
    line: String,
    pending_bytes: Vec<u8>,
    data: Option<String>,
    id: Option<u64>,
    event: Option<String>,
}

impl SseParser {
    pub fn new() -> Self {
        Self::default()
    }

    /// Feeds a text chunk; returns completed frames.
    pub fn feed(&mut self, chunk: &str) -> Vec<(Option<u64>, String)> {
        let mut out = Vec::new();
        for piece in chunk.split_inclusive('\n') {
            self.line.push_str(piece);
            if self.line.ends_with('\n') {
                let mut line = std::mem::take(&mut self.line);
                line.pop();
                if line.ends_with('\r') {
                    line.pop();
                }
                if let Some(frame) = self.process_line(&line) {
                    out.push(frame);
                }
            }
        }
        out
    }

    fn process_line(&mut self, line: &str) -> Option<(Option<u64>, String)> {
        if line.is_empty() {
            let data = self.data.take();
            let id = self.id.take();
            let event = self.event.take();
            let is_message = event
                .as_deref()
                .is_none_or(|e| e.is_empty() || e == "message");
            return match data {
                Some(d) if is_message => Some((id, d)),
                _ => None,
            };
        }
        if line.starts_with(':') {
            return None;
        }
        let (field, value) = match line.split_once(':') {
            Some((f, v)) => (f, v.strip_prefix(' ').unwrap_or(v)),
            None => (line, ""),
        };
        match field {
            "data" => match self.data.as_mut() {
                Some(d) => {
                    d.push('\n');
                    d.push_str(value);
                }
                None => self.data = Some(value.to_string()),
            },
            "id" => self.id = value.trim().parse().ok(),
            "event" => self.event = Some(value.to_string()),
            _ => {}
        }
        None
    }

    /// Feeds raw bytes (e.g. from an HTTP byte stream). A UTF-8 sequence split
    /// across two chunks is held back until it is complete.
    pub fn feed_bytes(&mut self, chunk: &[u8]) -> Vec<(Option<u64>, String)> {
        self.pending_bytes.extend_from_slice(chunk);
        let bytes = std::mem::take(&mut self.pending_bytes);
        let (text, rest) = match std::str::from_utf8(&bytes) {
            Ok(s) => (s.to_string(), &[][..]),
            Err(e) if e.error_len().is_none() => {
                // Incomplete sequence at the end: keep it for the next chunk.
                let valid = e.valid_up_to();
                (
                    String::from_utf8_lossy(&bytes[..valid]).into_owned(),
                    &bytes[valid..],
                )
            }
            Err(_) => (String::from_utf8_lossy(&bytes).into_owned(), &[][..]),
        };
        self.pending_bytes = rest.to_vec();
        self.feed(&text)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_a_single_frame() {
        let mut p = SseParser::new();
        let out = p.feed("id: 7\nevent: message\ndata: {\"a\":1}\n\n");
        assert_eq!(out, vec![(Some(7), "{\"a\":1}".to_string())]);
    }

    #[test]
    fn frame_split_across_chunks() {
        let mut p = SseParser::new();
        assert!(p.feed("id: 1").is_empty());
        assert!(p.feed("2\nevent: mess").is_empty());
        assert!(p.feed("age\ndata: {\"x\"").is_empty());
        assert!(p.feed(":true}\n").is_empty());
        assert_eq!(p.feed("\n"), vec![(Some(12), "{\"x\":true}".to_string())]);
    }

    #[test]
    fn several_frames_in_one_chunk() {
        let mut p = SseParser::new();
        let out = p.feed("id: 1\ndata: a\n\nid: 2\ndata: b\n\n");
        assert_eq!(out, vec![(Some(1), "a".into()), (Some(2), "b".into())]);
    }

    #[test]
    fn ping_comments_are_ignored() {
        let mut p = SseParser::new();
        assert!(p.feed(": ping\n\n").is_empty());
        let out = p.feed(": ping\n\nid: 3\nevent: message\ndata: x\n\n: ping\n\n");
        assert_eq!(out, vec![(Some(3), "x".into())]);
    }

    #[test]
    fn crlf_line_endings_including_split_cr_lf() {
        let mut p = SseParser::new();
        let out = p.feed("id: 4\r\nevent: message\r\ndata: y\r\n\r\n");
        assert_eq!(out, vec![(Some(4), "y".into())]);
        assert!(p.feed("id: 5\r").is_empty());
        assert!(p.feed("\ndata: z\r").is_empty());
        assert_eq!(p.feed("\n\r\n"), vec![(Some(5), "z".into())]);
    }

    #[test]
    fn multi_line_data_is_joined_with_newline() {
        let mut p = SseParser::new();
        assert_eq!(p.feed("data: a\ndata: b\n\n"), vec![(None, "a\nb".into())]);
    }

    #[test]
    fn data_without_space_and_missing_id() {
        let mut p = SseParser::new();
        assert_eq!(p.feed("data:raw\n\n"), vec![(None, "raw".into())]);
    }

    #[test]
    fn non_numeric_id_is_none_and_other_events_are_dropped() {
        let mut p = SseParser::new();
        assert_eq!(p.feed("id: abc\ndata: q\n\n"), vec![(None, "q".into())]);
        assert!(p.feed("id: 9\nevent: other\ndata: q\n\n").is_empty());
        // state resets between frames
        assert_eq!(p.feed("data: r\n\n"), vec![(None, "r".into())]);
    }

    #[test]
    fn empty_frames_are_not_dispatched() {
        let mut p = SseParser::new();
        assert!(p.feed("\n\nid: 1\n\n").is_empty());
    }

    #[test]
    fn utf8_split_across_byte_chunks() {
        let mut p = SseParser::new();
        let bytes = "data: héllo\n\n".as_bytes();
        // split inside the two-byte 'é'
        let cut = "data: h".len() + 1;
        assert!(p.feed_bytes(&bytes[..cut]).is_empty());
        assert_eq!(p.feed_bytes(&bytes[cut..]), vec![(None, "héllo".into())]);
    }
}
