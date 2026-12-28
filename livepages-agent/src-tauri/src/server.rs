// server.rs — local agent HTTP server (axum), 127.0.0.1:8090.
//
// The LivePages WebView accesses the local agent directly: fetch('http://127.0.0.1:8090/ping'), etc.
//
// CORS: only https://lp2.workassistent.com and http://127.0.0.1 are allowed.
// Chrome Private Network Access requires the Access-Control-Allow-Private-Network header.
//
// See ARCHITECTURE.md §4.2 and §9 (level 1).

use std::net::SocketAddr;

use anyhow::Result;
use axum::extract::Request;
use axum::http::{HeaderValue, Method};
use axum::middleware::{self, Next};
use axum::response::Response;
use tower_http::cors::{AllowOrigin, Any, CorsLayer};
use tracing::info;

use crate::AppState;

/// Starts the HTTP server. Blocks the calling task until shutdown.
pub async fn run(state: AppState, port: u16) -> Result<()> {
    let cors = CorsLayer::new()
        .allow_origin(AllowOrigin::list([
            HeaderValue::from_static("https://lp2.workassistent.com"),
            HeaderValue::from_static("http://127.0.0.1"),
        ]))
        .allow_methods([Method::GET, Method::POST, Method::OPTIONS])
        .allow_headers(Any)
        .expose_headers(Any);

    let app = crate::routes::build_router(state)
        // Layer order: the last added is the outermost.
        // add_private_network_header must run last in order to
        // add the header to the CorsLayer preflight responses as well.
        .layer(cors)
        .layer(middleware::from_fn(add_private_network_header));

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr).await?;
    info!("HTTP server listening on http://{addr}");
    axum::serve(listener, app).await?;
    Ok(())
}

/// Adds the Private Network Access header to all responses (including preflight).
async fn add_private_network_header(req: Request, next: Next) -> Response {
    let mut res = next.run(req).await;
    res.headers_mut().insert(
        "Access-Control-Allow-Private-Network",
        HeaderValue::from_static("true"),
    );
    res
}
