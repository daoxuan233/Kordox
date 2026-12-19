use std::{collections::BTreeMap, fs, path::Path};

use arr_ccp::{error::CcpErrorCode, wire::*};
use ts_rs::{Config, ExportError, TS};

type ExportPair = fn(&Config) -> Result<(), ExportError>;

fn pair<P: MethodParams>(cfg: &Config) -> Result<(), ExportError> {
    P::export_all(cfg)?;
    P::Result::export_all(cfg)
}

fn check_directory(dir: &Path) {
    for entry in fs::read_dir(dir).unwrap() {
        let path = entry.unwrap().path();
        if path.is_dir() {
            check_directory(&path);
        } else {
            assert_eq!(path.extension().unwrap(), "ts", "{}", path.display());
            let ts = fs::read_to_string(&path).unwrap();
            assert!(!ts.contains("bigint"), "{}", path.display());
            assert!(!ts.contains('\r'), "expected LF in {}", path.display());
        }
    }
}

#[test]
fn export_bindings() -> Result<(), ts_rs::ExportError> {
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../companion/src/ccp/bindings");
    let cfg = Config::new().with_out_dir(&dir);
    macro_rules! pairs {
        ($($p:ty),+ $(,)?) => {
            BTreeMap::from([$( (<$p>::NAME, pair::<$p> as ExportPair) ),+])
        }
    }
    let mut exports = pairs![
        CompanionHelloParams,
        CompanionPathsParams,
        InboxListParams,
        InboxSubscribeParams,
        EvidenceGetParams,
        MergePreviewParams,
        ProjectListParams,
        ProjectFilesSearchParams,
        SessionListParams,
        RunStartParams,
        OrchStartParams,
        RunStopParams,
        DecisionResolveParams,
        MergeApplyParams,
        MergeRollbackParams,
        WorktreeDiscardParams,
        PushRegisterParams,
        DeviceSelfRevokeParams,
        CompanionPingParams,
        DeviceWebauthnRegisterParams,
        MergeQueueGetParams,
        MergeQueueApplyParams,
        RaceReportGetParams,
        MemoryCandidatesListParams,
        MemoryCandidateResolveParams,
    ];
    assert_eq!(METHODS.len(), 25);
    for method in METHODS {
        exports
            .remove(method.name)
            .expect("missing or duplicate method")(&cfg)?;
    }
    assert!(exports.is_empty());
    JsonRpcRequest::export_all(&cfg)?;
    JsonRpcResponse::export_all(&cfg)?;
    ServerNotification::export_all(&cfg)?;
    CcpErrorCode::export_all(&cfg)?;

    check_directory(&dir);
    // Match the full declaration through its delimiter, not just a "number" prefix.
    for (ty, field, shape) in [
        ("AuthEnvelope", "ts", ": number"),
        ("PathsChanged", "epoch", ": number"),
        ("InboxEvent", "seq", ": number"),
        ("CompanionDevice", "maxTaskBudgetTokens", ": number"),
        ("CompanionHelloParams", "afterSeq", "?: number"),
        ("CompanionHelloResult", "serverTime", ": number"),
        ("CompanionHelloResult", "maxSeq", ": number"),
        ("InboxListParams", "afterSeq", "?: number"),
        ("InboxSubscribeParams", "afterSeq", ": number"),
        ("OrchStartTask", "maxBudgetTokens", ": number"),
        ("OrchStartRace", "maxBudgetTokens", ": number"),
        ("DecisionResolveParams", "expectedRev", ": number"),
        ("DecisionResolveParams", "newMaxTokens", "?: number"),
        ("DecisionStaleDetail", "currentRev", ": number"),
        ("DecisionStaleDetail", "resolvedAt", ": number | null"),
        ("DeviceRevokedDetail", "revokedAt", ": number"),
        ("RunStateStaleDetail", "updatedAt", ": number"),
        ("WebAuthnChallenge", "expiresAt", ": number"),
        ("RateLimitedDetail", "retryAfterMs", ": number"),
        ("MergeQueueEntryView", "seq", ": number"),
        ("RaceReportWindow", "windowEndMs", ": number"),
        ("RaceReportSeat", "costTokens", ": number | null"),
        ("RaceReportSeat", "durationMs", ": number | null"),
    ] {
        let ts = fs::read_to_string(dir.join(format!("{ty}.ts"))).unwrap();
        assert!(
            ts.contains(&format!(" {field}{shape},")),
            "{ty}.{field}: {ts}"
        );
    }
    Ok(())
}
