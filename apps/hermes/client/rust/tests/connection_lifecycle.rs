//! Integration tests for the lifecycle of the background tasks spawned by
//! [`HermesClient`]. The client spawns one reconnection task per connection
//! plus a deduplication task; those tasks must stop once the client and its
//! message receiver are gone instead of reconnecting forever.

use std::{
    io,
    net::SocketAddr,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc,
    },
    time::Duration,
};

use tokio::io::AsyncReadExt;

use futures_util::SinkExt;
use pyth_hermes_client_rust::{
    backoff::HermesExponentialBackoffBuilder, client::HermesClientBuilder,
    ws_connection::HermesServerMessage,
};
use tokio::net::TcpListener;
use url::Url;

/// Spawn a local WebSocket server that counts accepted connections. When
/// `push_on_connect` is set, the server sends that text message right after
/// completing the handshake and then closes the connection.
async fn spawn_ws_server(
    push_on_connect: Option<String>,
) -> (Url, Arc<AtomicUsize>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let connections = Arc::new(AtomicUsize::new(0));
    let counter = connections.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                break;
            };
            counter.fetch_add(1, Ordering::SeqCst);
            let Ok(mut ws) = tokio_tungstenite::accept_async(stream).await else {
                continue;
            };
            if let Some(text) = &push_on_connect {
                use tokio_tungstenite::tungstenite::Message;
                let _ = ws.send(Message::text(text.clone())).await;
            }
            // Drop the socket: the client observes the closed stream and
            // (while it is still running) reconnects.
        }
    });
    (
        Url::parse(&format!("ws://{addr}/ws")).unwrap(),
        connections,
        handle,
    )
}

/// Poll `condition` until it holds or `timeout` elapses.
async fn wait_until(condition: impl Fn() -> bool, timeout: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if condition() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    condition()
}

fn test_backoff() -> pyth_hermes_client_rust::backoff::HermesExponentialBackoff {
    HermesExponentialBackoffBuilder::default()
        .with_initial_interval(Duration::from_millis(10))
        .with_multiplier(1.0)
        .with_max_interval(Duration::from_millis(10))
        .build()
}

fn test_client(endpoint: Url) -> pyth_hermes_client_rust::client::HermesClient {
    HermesClientBuilder::default()
        .with_endpoints(vec![endpoint])
        .with_num_connections(1)
        .with_timeout(Duration::from_millis(100))
        .with_backoff(test_backoff())
        .build()
        .unwrap()
}

#[tokio::test]
async fn delivers_messages_while_the_receiver_is_alive() {
    let price_update = r#"{"type":"price_update","price_feed":{"id":"0f","price":{"price":"1","conf":"1","expo":-1,"publish_time":1},"ema_price":{"price":"1","conf":"1","expo":-1,"publish_time":1}}}"#.to_string();
    let (endpoint, _connections, _server) = spawn_ws_server(Some(price_update)).await;

    let mut client = test_client(endpoint);
    let mut receiver = client.start().await.unwrap();

    let message = tokio::time::timeout(Duration::from_secs(5), receiver.recv())
        .await
        .expect("timed out waiting for a message");
    assert!(matches!(
        message,
        Some(HermesServerMessage::PriceUpdate { .. })
    ));
}

/// Accept TCP connections but never complete the WebSocket upgrade, so the
/// client blocks inside the handshake until it is cancelled.
async fn spawn_stalled_handshake_server() -> (Url, Arc<AtomicBool>, tokio::task::JoinHandle<()>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr: SocketAddr = listener.local_addr().unwrap();
    let peer_closed = Arc::new(AtomicBool::new(false));
    let flag = peer_closed.clone();
    let handle = tokio::spawn(async move {
        loop {
            let Ok((mut stream, _)) = listener.accept().await else {
                break;
            };
            let flag = flag.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 64];
                loop {
                    match stream.read(&mut buf).await {
                        Ok(0) => {
                            flag.store(true, Ordering::SeqCst);
                            break;
                        }
                        Ok(_) => {}
                        Err(e) if e.kind() == io::ErrorKind::WouldBlock => {
                            tokio::time::sleep(Duration::from_millis(20)).await;
                        }
                        Err(_) => {
                            flag.store(true, Ordering::SeqCst);
                            break;
                        }
                    }
                }
            });
        }
    });
    (
        Url::parse(&format!("ws://{addr}/ws")).unwrap(),
        peer_closed,
        handle,
    )
}

#[tokio::test]
async fn closes_stalled_handshake_when_the_client_is_dropped() {
    let (endpoint, peer_closed, _server) = spawn_stalled_handshake_server().await;

    let mut client = test_client(endpoint);
    let receiver = client.start().await.unwrap();

    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(client);
    drop(receiver);

    assert!(
        wait_until(
            || peer_closed.load(Ordering::SeqCst),
            Duration::from_secs(5)
        )
        .await,
        "peer socket stayed open after the client was dropped"
    );
}

#[tokio::test]
async fn stops_reconnecting_after_the_client_is_dropped() {
    let (endpoint, connections, _server) = spawn_ws_server(None).await;

    let mut client = test_client(endpoint);
    let receiver = client.start().await.unwrap();

    // Wait for the first connection to be established.
    assert!(
        wait_until(
            || connections.load(Ordering::SeqCst) >= 1,
            Duration::from_secs(5)
        )
        .await,
        "client never connected"
    );

    drop(client);
    drop(receiver);

    // Give any in-flight connection attempt time to settle.
    tokio::time::sleep(Duration::from_millis(500)).await;
    let connections_at_drop = connections.load(Ordering::SeqCst);

    // The background tasks must not open any further connections.
    let leaked = wait_until(
        || connections.load(Ordering::SeqCst) > connections_at_drop,
        Duration::from_secs(3),
    )
    .await;

    assert!(
        !leaked,
        "client kept reconnecting after being dropped: {} -> {}",
        connections_at_drop,
        connections.load(Ordering::SeqCst)
    );
}
