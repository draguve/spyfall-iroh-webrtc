use iroh::SecretKey;
use iroh_webrtc_transport::browser::{
    BrowserDialOptions, BrowserWebRtcAcceptor, BrowserWebRtcConnection, BrowserWebRtcNode,
    BrowserWebRtcNodeConfig, BrowserWebRtcStream,
};
use wasm_bindgen::prelude::*;

const ALPN: &[u8] = b"spyfall/1";

#[wasm_bindgen]
pub struct BrowserNode {
    node: BrowserWebRtcNode,
    acceptor: BrowserWebRtcAcceptor,
}

#[wasm_bindgen]
pub async fn start_node(seed: Vec<u8>) -> Result<BrowserNode, JsValue> {
    let seed: [u8; 32] = seed
        .try_into()
        .map_err(|_| JsValue::from_str("Invalid endpoint key"))?;
    let node = BrowserWebRtcNode::builder(
        BrowserWebRtcNodeConfig::default(),
        SecretKey::from_bytes(&seed),
    )
    .accept_facade(ALPN)
    .spawn()
    .await?;
    let acceptor = node.accept(ALPN).await?;
    Ok(BrowserNode { node, acceptor })
}

#[wasm_bindgen]
impl BrowserNode {
    pub fn id(&self) -> String {
        self.node.endpoint_id().into()
    }

    pub async fn connect(&self, peer: String, relay: bool) -> Result<Connection, JsValue> {
        let options = if relay {
            BrowserDialOptions::iroh_relay()
        } else {
            BrowserDialOptions::webrtc_only()
        };
        Ok(Connection(self.node.dial(&peer, ALPN, options).await?))
    }

    pub async fn accept(&self) -> Result<Connection, JsValue> {
        let connection = self
            .acceptor
            .accept()
            .await?
            .ok_or_else(|| JsValue::from_str("Endpoint closed"))?;
        Ok(Connection(connection))
    }
}

#[wasm_bindgen]
pub struct Connection(BrowserWebRtcConnection);

#[wasm_bindgen]
impl Connection {
    pub fn peer(&self) -> String {
        self.0.remote_endpoint_id().into()
    }

    pub async fn open(&self) -> Result<Stream, JsValue> {
        Ok(Stream(self.0.open_bi().await?))
    }

    pub async fn accept(&self) -> Result<Stream, JsValue> {
        Ok(Stream(self.0.accept_bi().await?))
    }

    pub async fn close(&self) -> Result<(), JsValue> {
        self.0.close("spyfall session closed").await
    }
}

#[wasm_bindgen]
pub struct Stream(BrowserWebRtcStream);

#[wasm_bindgen]
impl Stream {
    pub async fn send(&self, bytes: Vec<u8>) -> Result<(), JsValue> {
        self.0.send_all(&bytes).await
    }

    pub async fn read(&self) -> Result<Option<Vec<u8>>, JsValue> {
        self.0.read_chunk().await
    }
}
