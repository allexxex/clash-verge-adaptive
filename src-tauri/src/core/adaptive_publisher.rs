mod launch;
mod protocol;

use crate::{
    core::{CoreManager, manager::RunningMode},
    utils::dirs,
};
use protocol::{Action, MAX_RESPONSE_BYTES};
use std::{path::Path, time::Duration};
use tokio::io::{AsyncRead, AsyncReadExt as _, AsyncWrite, AsyncWriteExt as _};

static COMMAND: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
const REQUEST_TIMEOUT: Duration = Duration::from_secs(20);

pub(crate) async fn run(action: &str) -> Result<String, ()> {
    let action = Action::parse(action)?;
    let _guard = tokio::time::timeout(REQUEST_TIMEOUT, COMMAND.lock())
        .await
        .map_err(|_| ())?;
    if !matches!(*CoreManager::global().get_running_mode(), RunningMode::Sidecar) {
        return Ok("unavailable".to_owned());
    }
    let endpoint = dirs::sidecar_ipc_path().map_err(|_| ())?;
    let status = tokio::time::timeout(REQUEST_TIMEOUT, request(&endpoint, action))
        .await
        .map_err(|_| ())??;
    if action == Action::Open && matches!(status, "ready" | "scheduled") {
        if !matches!(*CoreManager::global().get_running_mode(), RunningMode::Sidecar) {
            return Ok("unavailable".to_owned());
        }
        let path = dirs::app_home_dir()
            .map_err(|_| ())?
            .join(".adaptive-publisher-launch.url");
        tokio::task::spawn_blocking(move || {
            let url = launch::consume(&path)?;
            open::that(url).map_err(|_| ())
        })
        .await
        .map_err(|_| ())??;
    }
    Ok(status.to_owned())
}

#[cfg(windows)]
async fn request(path: &Path, action: Action) -> Result<&'static str, ()> {
    let stream = loop {
        match tokio::net::windows::named_pipe::ClientOptions::new().open(path) {
            Ok(stream) => break stream,
            Err(error) if error.raw_os_error() == Some(231) => {
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(_) => return Err(()),
        }
    };
    exchange(stream, action).await
}

#[cfg(unix)]
async fn request(path: &Path, action: Action) -> Result<&'static str, ()> {
    let stream = tokio::net::UnixStream::connect(path).await.map_err(|_| ())?;
    exchange(stream, action).await
}

#[cfg(not(any(unix, windows)))]
async fn request(_: &Path, _: Action) -> Result<&'static str, ()> {
    Err(())
}

async fn exchange<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S, action: Action) -> Result<&'static str, ()> {
    stream.write_all(action.request().as_bytes()).await.map_err(|_| ())?;
    let mut bytes = Vec::new();
    stream
        .take(MAX_RESPONSE_BYTES as u64 + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| ())?;
    protocol::response(&bytes)
}

#[cfg(test)]
mod tests {
    use super::{Action, exchange};
    use std::time::Duration;
    use tokio::io::{AsyncReadExt as _, AsyncWriteExt as _};

    #[tokio::test]
    async fn bounded_local_exchange_uses_the_required_request() {
        let (client, mut server) = tokio::io::duplex(2048);
        let worker = tokio::spawn(async move {
            let expected = Action::Stop.request();
            let mut received = vec![0; expected.len()];
            server.read_exact(&mut received).await.unwrap();
            assert_eq!(received, expected.as_bytes());
            server
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 8\r\n\r\ndisabled")
                .await
                .unwrap();
        });
        assert_eq!(exchange(client, Action::Stop).await, Ok("disabled"));
        worker.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn unresponsive_local_endpoint_is_cancelled() {
        let (client, _server) = tokio::io::duplex(2048);
        let result = tokio::time::timeout(Duration::from_secs(20), exchange(client, Action::Status)).await;
        assert!(result.is_err());
    }
}
