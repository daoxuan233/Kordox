use std::{path::Path, time::Duration};

use arr_kernel_api::{
    sandbox::satisfies,
    verify::{VerifyCheckOutcome, VerifyCheckStatus, VerifyError, VerifyProfileSpec},
};
use tokio::sync::watch;

use crate::{
    ipc::dto::SpanView,
    runs::RunService,
    storage::{repo::spans::RemoteSandboxTicket, Storage},
    transport::LanNodeTransport,
};

use super::{verifier_policy, VerifierNeeds};

pub(super) async fn route(
    db: &Storage,
    runs: &RunService,
    needs: &VerifierNeeds,
    span: Option<&SpanView>,
) -> Result<Option<RemoteSandboxTicket>, VerifyError> {
    // Only the portable part of this policy is used for placement.
    let policy = verifier_policy(
        Path::new(""),
        Path::new(""),
        needs.package_sources.clone(),
        needs.local_sockets,
    );
    if runs.verifier_process().is_ok()
        && runs
            .sandbox_caps("local")
            .is_some_and(|caps| satisfies(&caps, &policy))
        && span.is_none_or(|span| span.runner.as_str() != "lan")
    {
        return Ok(None);
    }
    let selected = span
        .filter(|span| span.runner.as_str() == "lan")
        .map(|span| span.exec_node.as_str());
    let mut devices = db.list_devices().await?;
    devices.sort_by_key(|device| (Some(device.id.as_str()) != selected, device.id.clone()));
    for device in devices {
        if !device.enabled || device.endpoint.kind() != "lan" || device.pubkey.is_none() {
            continue;
        }
        if let Some(caps) = runs.sandbox_caps(&device.id).filter(|caps| {
            RemoteSandboxTicket::supports(
                *caps,
                policy.min_fs,
                policy.net.required(),
                policy.local_sockets,
            )
        }) {
            return Ok(Some(RemoteSandboxTicket::verifier(
                &device.id,
                &crate::ids::new_id(),
                caps,
                policy.min_fs,
                policy.net,
                policy.local_sockets,
            )?));
        }
    }
    Ok(None)
}

pub(super) struct VerifyRemote<'a> {
    pub ticket: RemoteSandboxTicket,
    pub profile: &'a VerifyProfileSpec,
    pub check: &'a str,
    pub timeout: Duration,
    pub harvest: &'a str,
    pub checkout: &'a Path,
}

impl VerifyRemote<'_> {
    pub(super) async fn execute(
        self,
        db: &Storage,
        runs: &RunService,
        cancel: &mut watch::Receiver<bool>,
    ) -> Result<VerifyCheckOutcome, VerifyError> {
        let lan =
            LanNodeTransport::new(db.clone(), &runs.data_dir).with_exec(runs.sandbox.exec.clone());
        let mut profile = self.profile.clone();
        let invalid = crate::runner::denied;
        let check = profile
            .checks
            .iter_mut()
            .find(|c| c.id == self.check)
            .ok_or_else(invalid)?;
        // Preserve the frozen command and only lower its runtime budget.
        check.timeout_secs = Some(
            u32::try_from(self.timeout.as_secs())
                .unwrap_or(u32::MAX)
                .max(1),
        );
        let profile = serde_json::to_value(profile).map_err(|_| invalid())?;
        let result = tokio::select! {
            biased;
            _ = cancel.wait_for(|stopped| *stopped) => return Err(VerifyError::Cancelled),
            result = lan.dispatch_verifier(&self.ticket, self.harvest, profile, self.check.into(), self.checkout) => result?,
        };
        let [checked] = result.as_slice() else {
            return Err(invalid().into());
        };
        if checked.check_id != self.check {
            return Err(invalid().into());
        }
        let status = match (checked.status.as_str(), checked.exit_code) {
            ("passed", Some(0)) => VerifyCheckStatus::Passed,
            ("failed", code) if code != Some(0) => VerifyCheckStatus::Failed,
            ("timed_out", None) => VerifyCheckStatus::TimedOut,
            _ => return Err(invalid().into()),
        };
        Ok(VerifyCheckOutcome {
            status,
            exit_code: checked.exit_code,
        })
    }
}
