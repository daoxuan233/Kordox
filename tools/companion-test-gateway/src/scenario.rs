use std::sync::Arc;

use anyhow::{anyhow, bail, ensure, Result};
use arr_kernel::paths::AppPaths;
use companion_test_gateway::{fixture_relay, tls, Gateway, TailnetMode};
use rustls::RootCertStore;
use serde_json::{json, Value};
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::http::Uri;
use url::Url;

use crate::{
    fixtures::{self, Project},
    observe,
};
use companion_test_gateway::proxy::{Counters, Proxy, Stats};

pub struct Scenario {
    pub gateway: Gateway,
    pub project: Project,
    pub paths: AppPaths,
    pub pairing: Option<(String, i64)>,
    pub tailnet_spki: Option<String>,
    pub rp_id: String,
    pub origins: Vec<String>,
    relay: Option<Proxy>,
    upstream: Option<Url>,
    tls: tls::Identity,
    roots: Option<RootCertStore>,
    stats: Stats,
}

fn keys(body: &Value, allowed: &[&str]) -> Result<()> {
    ensure!(
        body.as_object()
            .is_some_and(|m| m.keys().all(|k| allowed.contains(&k.as_str()))),
        "unknown field"
    );
    Ok(())
}

fn number(body: &Value, key: &str) -> Result<u64> {
    body.get(key).map_or(Ok(0), |n| {
        n.as_u64().ok_or_else(|| anyhow!("expected integer"))
    })
}

impl Scenario {
    pub async fn new(
        gateway: Gateway,
        paths: AppPaths,
        tailnet_spki: Option<String>,
        roots: Option<RootCertStore>,
        rp_id: String,
        origins: Vec<String>,
    ) -> Result<Self> {
        let tls = tls::load(&paths.data_dir, "relay", true)?
            .ok_or_else(|| anyhow!("missing relay identity"))?;
        fixtures::install_counters(&paths.db_path)?;
        let project = Project::create(&gateway.db).await?;
        Ok(Self {
            gateway,
            project,
            paths,
            pairing: None,
            tailnet_spki,
            rp_id,
            origins,
            relay: None,
            upstream: None,
            tls,
            roots,
            stats: Arc::new(Mutex::new(Counters::new(1)?)),
        })
    }

    pub fn relay_url(&self) -> Option<&str> {
        self.relay.as_ref().map(|p| p.browser.as_str())
    }

    pub fn certs(&self) -> Value {
        json!({"tailnetSpki":self.tailnet_spki,"relaySpki":self.relay.as_ref().map(|_|&self.tls.spki)})
    }

    pub async fn refresh(&mut self) -> Result<()> {
        let mapping = self
            .relay
            .as_ref()
            .map(|p| (p.browser.clone(), p.gateway.clone()));
        self.gateway
            .apply_relay(move |url| {
                let (browser, internal) =
                    mapping.as_ref().ok_or_else(|| anyhow!("relay disabled"))?;
                ensure!(url == browser, "unexpected relay");
                Ok(internal.clone())
            })
            .await
    }

    pub async fn relay(&mut self, enabled: bool, url: Option<Url>) -> Result<()> {
        let next = url.or_else(|| self.upstream.clone());
        // Never match messages across two different upstream processes.
        let stats = if self.upstream.is_some() && self.upstream != next {
            Arc::new(Mutex::new(self.stats.lock().await.next_round()?))
        } else {
            self.stats.clone()
        };
        let proxy = if enabled {
            let url = next.as_ref().ok_or_else(|| anyhow!("relay URL required"))?;
            ensure!(url.path() == "/", "expected relay origin");
            if self.relay.is_some() && self.upstream == next {
                return self.refresh().await;
            }
            Some(
                Proxy::start(
                    url,
                    self.tls.server.clone(),
                    self.roots.clone(),
                    stats.clone(),
                )
                .await?,
            )
        } else {
            None
        };
        self.gateway
            .set_relay(proxy.as_ref().map(|p| p.browser.clone()))
            .await?;
        let previous = std::mem::replace(&mut self.relay, proxy);
        if let Err(err) = self.refresh().await {
            self.relay = previous;
            self.gateway
                .set_relay(self.relay.as_ref().map(|p| p.browser.clone()))
                .await?;
            self.refresh().await?;
            return Err(err);
        }
        self.upstream = next;
        self.stats = stats;
        Ok(())
    }

    pub async fn expire(&mut self) -> Result<()> {
        if let Some((id, expires)) = &self.pairing {
            if (self.gateway.clock)() >= *expires {
                self.gateway.sink.cancel_pairing_by_id(id).await?;
                self.pairing = None;
            }
        }
        Ok(())
    }

    pub async fn control(&mut self, path: &str, body: &Value) -> Result<Value> {
        let g = &self.gateway;
        match path {
            "/control/device" => {
                keys(body, &["deviceId", "allowTaskDispatch"])?;
                let allowed = body["allowTaskDispatch"]
                    .as_bool()
                    .ok_or_else(|| anyhow!("expected boolean"))?;
                let device = body
                    .get("deviceId")
                    .map(|v| v.as_str().ok_or_else(|| anyhow!("invalid device")))
                    .transpose()?;
                let id = self
                    .project
                    .dispatch(g, &self.paths, device, allowed)
                    .await?;
                return Ok(json!({"ok":true,"deviceId":id,"allowTaskDispatch":allowed}));
            }
            "/control/revoke" => {
                keys(body, &["all", "deviceId"])?;
                ensure!(
                    body.as_object().is_some_and(|m| m.len() == 1),
                    "expected exactly one target"
                );
                let id = if body["all"] == true {
                    None
                } else {
                    Some(
                        body["deviceId"]
                            .as_str()
                            .filter(|s| !s.is_empty())
                            .ok_or_else(|| anyhow!("missing device"))?,
                    )
                };
                g.revoke(id).await?;
            }
            "/control/decision" => {
                if let Some(id) = body.get("decisionId") {
                    keys(body, &["decisionId", "rev", "choice"])?;
                    ensure!(
                        body.get("choice").is_none_or(|v| v == "stop"),
                        "invalid choice"
                    );
                    return self
                        .project
                        .resolve(
                            &g.into(),
                            &self.paths,
                            id.as_str().ok_or_else(|| anyhow!("invalid id"))?,
                            number(body, "rev")?,
                        )
                        .await;
                }
                keys(body, &["kind", "outOfScopeCount"])?;
                let kind = body
                    .get("kind")
                    .map_or(Some("decision"), Value::as_str)
                    .ok_or_else(|| anyhow!("invalid kind"))?;
                return self
                    .project
                    .create_item(
                        &g.into(),
                        &self.paths,
                        kind,
                        number(body, "outOfScopeCount")?,
                    )
                    .await;
            }
            "/control/tailnet" => {
                keys(body, &["mode"])?;
                let mode = match body["mode"].as_str() {
                    Some("normal") => TailnetMode::Normal,
                    Some("blackhole") => TailnetMode::Blackhole,
                    Some("close") => TailnetMode::Close,
                    _ => bail!("invalid mode"),
                };
                g.tailnet_mode(mode).await;
                return Ok(json!({"ok":true,"mode":body["mode"]}));
            }
            "/control/relay" => {
                keys(body, &["enabled", "relayUrl"])?;
                let enabled = body["enabled"]
                    .as_bool()
                    .ok_or_else(|| anyhow!("expected enabled"))?;
                let url = body
                    .get("relayUrl")
                    .map(|url| fixture_relay(url.as_str().ok_or_else(|| anyhow!("invalid URL"))?))
                    .transpose()?;
                self.relay(enabled, url).await?;
                return Ok(
                    json!({"ok":true,"enabled":enabled,"relayWssUrl":self.relay_url(),"certs":self.certs()}),
                );
            }
            "/control/relay/reset-counters" => {
                keys(body, &[])?;
                let round = self.stats.lock().await.reset()?;
                return Ok(json!({"ok":true,"round":round}));
            }
            "/control/clock/advance" => {
                keys(body, &["deltaMs"])?;
                let now = g.advance(
                    body["deltaMs"]
                        .as_i64()
                        .ok_or_else(|| anyhow!("integer required"))?,
                )?;
                self.expire().await?;
                return Ok(json!({"ok":true,"nowMs":now}));
            }
            _ => bail!("unknown control"),
        }
        Ok(json!({"ok":true}))
    }

    pub async fn observe(&self, uri: &Uri) -> Result<Option<Value>> {
        let body = match uri.path() {
            "/observe/certs" => self.certs(),
            "/observe/confirm-code" => self.gateway.confirm_code(),
            "/observe/relay" => self.stats.lock().await.snapshot(),
            "/observe/audit" => {
                return observe::audit(&self.paths.db_path, uri.query().unwrap_or_default())
                    .map(Some);
            }
            "/observe/status" => {
                let mut status = observe::status(&self.gateway).await?;
                status["rpId"] = json!(self.rp_id);
                status["allowedOrigins"] = json!(self.origins);
                status["pairingPending"] = json!(self.pairing.is_some());
                status["projectId"] = json!(self.project.id);
                status
            }
            _ => return Ok(None),
        };
        ensure!(uri.query().is_none(), "unexpected query");
        Ok(Some(body))
    }
}
