#[cfg(feature = "local-share")]
use arr_cnp::crypto::pair_code;
use arr_cnp::error::AppError;
#[cfg(feature = "local-share")]
use asnode::{Listener, Node, NodeOptions};
use serde::{Deserialize, Serialize};
use std::path::PathBuf;
#[cfg(feature = "local-share")]
use std::{net::SocketAddr, sync::Arc};
#[cfg(feature = "local-share")]
use tokio::sync::Mutex;
use ts_rs::TS;

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LocalShareStatus {
    pub enabled: bool,
    pub address: Option<String>,
    pub fingerprint: Option<String>,
    pub pair_code: Option<String>,
    pub paired_controllers: u32,
}

#[derive(Clone, Debug, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct LocalShareToggleReq {
    pub enabled: bool,
    #[ts(optional)]
    pub address: Option<String>,
}

#[cfg(feature = "local-share")]
struct Share {
    node: Arc<Node>,
    listener: Listener,
}

pub struct LocalNodeShareService {
    #[cfg(feature = "local-share")]
    root: PathBuf,
    #[cfg(feature = "local-share")]
    active: Mutex<Option<Share>>,
}

#[cfg(feature = "local-share")]
impl LocalNodeShareService {
    pub fn new(root: PathBuf) -> Self {
        Self {
            root,
            active: Mutex::default(),
        }
    }

    pub async fn stop(&self) -> Result<(), AppError> {
        let mut active = self.active.lock().await;
        if let Some(share) = active.take() {
            share.listener.stop().await?;
        }
        Ok(())
    }

    pub async fn status(&self) -> Result<LocalShareStatus, AppError> {
        let active = self.active.lock().await;
        self.view(active.as_ref()).await
    }

    async fn view(&self, active: Option<&Share>) -> Result<LocalShareStatus, AppError> {
        let active = active.filter(|share| share.listener.is_running());
        let paired_controllers = if let Some(share) = active {
            share.node.paired_count().await?
        } else if self.root.join("node.pkcs8").is_file() {
            Node::new(self.options(None))?.paired_count().await?
        } else {
            0
        };
        Ok(LocalShareStatus {
            enabled: active.is_some(),
            address: active.map(|share| share.listener.address.to_string()),
            fingerprint: active.map(|share| share.node.info().device_id.clone()),
            pair_code: match active {
                Some(share) => share.node.pairing_code().await,
                None => None,
            },
            paired_controllers,
        })
    }

    fn options(&self, code: Option<String>) -> NodeOptions {
        NodeOptions {
            work_root: self.root.clone(),
            display_name: "Kordox".into(),
            pair_code: code,
        }
    }

    pub async fn toggle(&self, req: LocalShareToggleReq) -> Result<LocalShareStatus, AppError> {
        let mut active = self.active.lock().await;
        if req.enabled {
            if active
                .as_ref()
                .is_none_or(|share| !share.listener.is_running())
            {
                let address: SocketAddr = req
                    .address
                    .as_deref()
                    .unwrap_or("127.0.0.1:0")
                    .parse()
                    .map_err(|_| asnode::wire::protocol_error())?;
                let node = Node::new(self.options(Some(pair_code()?)))?;
                let listener = node.listen(address).await?;
                *active = Some(Share { node, listener });
            }
        } else if let Some(share) = active.take() {
            share.listener.stop().await?;
        }
        self.view(active.as_ref()).await
    }
}

#[cfg(not(feature = "local-share"))]
impl LocalNodeShareService {
    pub fn new(_: PathBuf) -> Self {
        Self {}
    }

    pub async fn stop(&self) -> Result<(), AppError> {
        Ok(())
    }

    pub async fn status(&self) -> Result<LocalShareStatus, AppError> {
        Err(AppError::new(
            arr_cnp::error::ErrorCode::RemoteUnavailable,
            "Local node sharing is not installed",
        ))
    }

    pub async fn toggle(&self, _: LocalShareToggleReq) -> Result<LocalShareStatus, AppError> {
        Err(AppError::not_implemented("local_share_toggle"))
    }
}
