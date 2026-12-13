pub(super) const MAX_RESPONSE_BYTES: usize = 16 * 1024;
pub(super) const MAX_LAUNCH_BYTES: u64 = 256;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Action {
    Status,
    Start,
    Stop,
    Open,
}

impl Action {
    pub(super) fn parse(value: &str) -> Result<Self, ()> {
        match value {
            "status" => Ok(Self::Status),
            "start" => Ok(Self::Start),
            "stop" => Ok(Self::Stop),
            "open" => Ok(Self::Open),
            _ => Err(()),
        }
    }

    pub(super) fn request(self) -> String {
        let action = match self {
            Self::Status => "status",
            Self::Start => "start",
            Self::Stop => "stop",
            Self::Open => "open",
        };
        let body = format!(r#"{{"action":"{action}"}}"#);
        format!(
            "POST /adaptive/publisher HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nX-CVA-Desktop: 1\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }
}

pub(super) fn response(bytes: &[u8]) -> Result<&'static str, ()> {
    if bytes.len() > MAX_RESPONSE_BYTES {
        return Err(());
    }
    let split = bytes.windows(4).position(|value| value == b"\r\n\r\n").ok_or(())?;
    let header = std::str::from_utf8(&bytes[..split]).map_err(|_| ())?;
    let body = &bytes[split + 4..];
    let mut lines = header.split("\r\n");
    let status = lines.next().ok_or(())?;
    if !(status.starts_with("HTTP/1.1 200 ") || status.starts_with("HTTP/1.0 200 "))
        || !status.bytes().all(|value| (32..=126).contains(&value))
    {
        return Err(());
    }
    let mut length = None;
    for line in lines {
        let (name, value) = line.split_once(':').ok_or(())?;
        if name.is_empty()
            || !name.bytes().all(|value| value.is_ascii_alphanumeric() || value == b'-')
            || !value.bytes().all(|value| value == b'\t' || (32..=126).contains(&value))
            || name.eq_ignore_ascii_case("transfer-encoding")
        {
            return Err(());
        }
        if name.eq_ignore_ascii_case("content-length") {
            let value = value.trim();
            if length.is_some() || value.is_empty() || !value.bytes().all(|value| value.is_ascii_digit()) {
                return Err(());
            }
            length = Some(value.parse::<usize>().map_err(|_| ())?);
        }
    }
    if length != Some(body.len()) {
        return Err(());
    }
    match body {
        b"disabled" => Ok("disabled"),
        b"ready" => Ok("ready"),
        b"scheduled" => Ok("scheduled"),
        b"failed" => Ok("failed"),
        b"unavailable" => Ok("unavailable"),
        _ => Err(()),
    }
}

pub(super) fn launch_url(bytes: &[u8]) -> Result<&str, ()> {
    if bytes.len() as u64 > MAX_LAUNCH_BYTES {
        return Err(());
    }
    let url = bytes
        .strip_prefix(b"[InternetShortcut]\r\nURL=")
        .and_then(|value| value.strip_suffix(b"\r\n"))
        .ok_or(())?;
    let target = url.strip_prefix(b"http://127.0.0.1:").ok_or(())?;
    let delimiter = target.windows(6).position(|value| value == b"/open/").ok_or(())?;
    let (port, suffix) = target.split_at(delimiter);
    if port.is_empty()
        || port.len() > 5
        || port[0] == b'0'
        || !port.iter().all(u8::is_ascii_digit)
        || suffix.len() != 6 + 64
        || !suffix[6..]
            .iter()
            .all(|value| value.is_ascii_digit() || (b'a'..=b'f').contains(value))
    {
        return Err(());
    }
    let port = std::str::from_utf8(port)
        .map_err(|_| ())?
        .parse::<u16>()
        .map_err(|_| ())?;
    if port == 0 {
        return Err(());
    }
    std::str::from_utf8(url).map_err(|_| ())
}

#[cfg(test)]
mod tests {
    use super::{Action, MAX_LAUNCH_BYTES, MAX_RESPONSE_BYTES, launch_url, response};

    #[test]
    fn request_is_fixed_and_rejects_unrecognized_actions() {
        for action in ["status", "start", "stop", "open"] {
            let request = Action::parse(action).unwrap().request();
            let (headers, body) = request.split_once("\r\n\r\n").unwrap();
            assert_eq!(body, format!(r#"{{"action":"{action}"}}"#));
            assert!(headers.starts_with("POST /adaptive/publisher HTTP/1.1\r\nHost: localhost\r\n"));
            assert!(headers.contains("\r\nX-CVA-Desktop: 1\r\nConnection: close\r\n"));
            assert!(headers.ends_with(&format!("Content-Length: {}", body.len())));
        }
        for action in ["", "OPEN", "open\n", " open", "open\"}", "http://127.0.0.1/"] {
            assert!(Action::parse(action).is_err());
        }
    }

    #[test]
    fn response_allows_only_bounded_success_states() {
        for state in ["disabled", "ready", "scheduled", "failed", "unavailable"] {
            let message = format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\n\r\n{state}", state.len());
            assert_eq!(response(message.as_bytes()), Ok(state));
        }
        for message in [
            "HTTP/1.1 403 Forbidden\r\nContent-Length: 5\r\n\r\nready",
            "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nready\n",
            "HTTP/1.1 200 OK\r\nContent-Length: 4\r\n\r\nready",
            "HTTP/1.1 200 OK\r\n\r\nready",
            "HTTP/1.1 200 OK\r\nContent-Length: 5\r\nContent-Length: 5\r\n\r\nready",
            "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Length: 5\r\n\r\nready",
            "HTTP/1.1 200 OK\r\nContent-Length: 6\r\n\r\nsecret",
        ] {
            assert!(response(message.as_bytes()).is_err());
        }
        assert!(response(&vec![b' '; MAX_RESPONSE_BYTES + 1]).is_err());
    }

    #[test]
    fn launch_file_requires_exact_loopback_capability_grammar() {
        let token = "a1".repeat(32);
        for port in ["1", "18769", "65535"] {
            let file = format!("[InternetShortcut]\r\nURL=http://127.0.0.1:{port}/open/{token}\r\n");
            assert!(launch_url(file.as_bytes()).is_ok());
        }
        let valid = format!("[InternetShortcut]\r\nURL=http://127.0.0.1:18769/open/{token}\r\n");
        for invalid in [
            valid.replace("http:", "https:"),
            valid.replace("127.0.0.1", "localhost"),
            valid.replace("127.0.0.1", "127.0.0.1@evil.invalid"),
            valid.replace(":18769/", ":0/"),
            valid.replace(":18769/", ":65536/"),
            valid.replace(":18769/", ":018769/"),
            valid.replace("/open/", "/%6fpen/"),
            valid.replace("/open/", "/open/?"),
            valid.replace("/open/", "/open/#"),
            valid.replace(&token, &token.to_uppercase()),
            valid.replace("\r\n", "\n"),
            format!("\u{feff}{valid}"),
            format!("{valid}IconFile=other\r\n"),
        ] {
            assert!(launch_url(invalid.as_bytes()).is_err());
        }
        assert!(launch_url(&vec![b'a'; MAX_LAUNCH_BYTES as usize + 1]).is_err());
    }
}
