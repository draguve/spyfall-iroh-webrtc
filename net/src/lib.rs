use iroh::{EndpointId, SecretKey, Signature};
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
    secret_key: SecretKey,
}

#[wasm_bindgen]
pub async fn start_node(seed: Vec<u8>) -> Result<BrowserNode, JsValue> {
    let seed: [u8; 32] = seed
        .try_into()
        .map_err(|_| JsValue::from_str("Invalid endpoint key"))?;
    let secret_key = SecretKey::from_bytes(&seed);
    let node = BrowserWebRtcNode::builder(BrowserWebRtcNodeConfig::default(), secret_key.clone())
        .accept_facade(ALPN)
        .spawn()
        .await?;
    let acceptor = node.accept(ALPN).await?;
    Ok(BrowserNode {
        node,
        acceptor,
        secret_key,
    })
}

#[wasm_bindgen]
impl BrowserNode {
    pub fn id(&self) -> String {
        self.node.endpoint_id().into()
    }

    pub fn sign(&self, message: &[u8]) -> Vec<u8> {
        self.secret_key.sign(message).to_bytes().to_vec()
    }

    pub async fn close(&self) -> Result<(), JsValue> {
        self.node.close("spyfall room closed").await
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
pub fn verify_signature(peer: &str, message: &[u8], signature: &[u8]) -> bool {
    let (Ok(peer), Ok(signature)) = (
        peer.parse::<EndpointId>(),
        <&[u8; Signature::LENGTH]>::try_from(signature),
    ) else {
        return false;
    };
    peer.verify(message, &Signature::from_bytes(signature))
        .is_ok()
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
