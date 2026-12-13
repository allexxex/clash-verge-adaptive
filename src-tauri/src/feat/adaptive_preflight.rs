use clash_verge_task::retry::{RetryError, RetryPolicy, retry};
use std::{future::Future, num::NonZeroUsize, time::Duration};
use tauri_plugin_mihomo::{Error, Result};

// Only the two metadata reads before applying an adaptive configuration belong here.
pub(super) async fn read<T: Send, F: Future<Output = Result<T>> + Send>(
    mut operation: impl FnMut() -> F + Send,
) -> Result<T> {
    let policy = RetryPolicy::fixed(NonZeroUsize::MIN.saturating_add(20), Duration::from_millis(50));
    retry(policy, |_| {
        let future = operation();
        async move {
            future.await.map_err(|error| {
                if pipe_is_busy(&error) {
                    RetryError::Retry(error)
                } else {
                    RetryError::Stop(error)
                }
            })
        }
    })
    .await
}

fn pipe_is_busy(error: &Error) -> bool {
    #[cfg(windows)]
    {
        use std::error::Error as _;
        let Error::Reqwest(request) = error else {
            return false;
        };
        if !request.is_connect() {
            return false;
        }
        let mut source = request.source();
        while let Some(error) = source {
            if error
                .downcast_ref::<std::io::Error>()
                .is_some_and(|io| io.raw_os_error() == Some(231))
            {
                return true;
            }
            source = error.source();
        }
    }
    #[cfg(not(windows))]
    let _ = error;
    false
}

#[cfg(all(test, windows))]
mod tests {
    use super::read;
    use std::{
        sync::atomic::{AtomicUsize, Ordering},
        time::Duration,
    };
    use tauri_plugin_mihomo::{Error, Result};
    use tokio::{
        io::{AsyncReadExt as _, AsyncWriteExt as _},
        net::windows::named_pipe::{ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions},
    };

    static NEXT_PIPE: AtomicUsize = AtomicUsize::new(0);

    fn occupied_pipe() -> Result<(String, NamedPipeServer, NamedPipeClient, reqwest::Client)> {
        let path = format!(
            r"\\.\pipe\verge-adaptive-preflight-{}-{}",
            std::process::id(),
            NEXT_PIPE.fetch_add(1, Ordering::Relaxed)
        );
        let server = ServerOptions::new().first_pipe_instance(true).create(&path)?;
        let occupant = ClientOptions::new().open(&path)?;
        let client = reqwest::Client::builder()
            .no_proxy()
            .windows_named_pipe(path.clone())
            .timeout(Duration::from_secs(5))
            .build()?;
        Ok((path, server, occupant, client))
    }

    #[tokio::test]
    async fn busy_pipe_read_recovers_without_duplicate_delivery() -> Result<()> {
        let (path, _server, _occupant, client) = occupied_pipe()?;
        let server = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(120)).await;
            let mut available = ServerOptions::new().create(&path)?;
            available.connect().await?;
            let mut request = Vec::new();
            while !request.ends_with(b"\r\n\r\n") {
                request.push(available.read_u8().await?);
            }
            assert!(request.starts_with(b"GET /version HTTP/1.1\r\n"));
            available
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok")
                .await?;
            Ok::<_, std::io::Error>(1)
        });
        let attempts = AtomicUsize::new(0);
        let response = read(|| {
            attempts.fetch_add(1, Ordering::Relaxed);
            async { client.get("http://localhost/version").send().await.map_err(Error::from) }
        })
        .await?;
        assert_eq!(response.text().await?, "ok");
        assert!(attempts.load(Ordering::Relaxed) > 1);
        assert_eq!(server.await.expect("pipe server task")?, 1);
        Ok(())
    }

    #[tokio::test]
    async fn permanently_busy_pipe_stops_after_twenty_one_attempts() -> Result<()> {
        let (_path, _server, _occupant, client) = occupied_pipe()?;
        let attempts = AtomicUsize::new(0);
        let result = read(|| {
            attempts.fetch_add(1, Ordering::Relaxed);
            async { client.get("http://localhost/version").send().await.map_err(Error::from) }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(attempts.load(Ordering::Relaxed), 21);
        Ok(())
    }

    #[tokio::test]
    async fn absent_pipe_and_non_transport_errors_are_not_retried() -> Result<()> {
        let (_path, server, occupant, client) = occupied_pipe()?;
        drop(occupant);
        drop(server);
        let attempts = AtomicUsize::new(0);
        let result = read(|| {
            attempts.fetch_add(1, Ordering::Relaxed);
            async { client.get("http://localhost/version").send().await.map_err(Error::from) }
        })
        .await;
        assert!(result.is_err());
        assert_eq!(attempts.load(Ordering::Relaxed), 1);

        let result = read(|| {
            attempts.fetch_add(1, Ordering::Relaxed);
            std::future::ready(Err::<(), _>(Error::FailedResponse("invalid metadata".into())))
        })
        .await;
        assert!(result.is_err());
        assert_eq!(attempts.load(Ordering::Relaxed), 2);
        Ok(())
    }
}
