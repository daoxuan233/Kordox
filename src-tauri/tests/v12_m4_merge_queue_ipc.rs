use arr_kernel::ipc::dto::{MergeQueueApplyReq, MergeQueueGetReq};
use serde_json::{from_value, json, to_value};

#[test]
fn queue_requests_use_the_standard_req_envelope() -> Result<(), serde_json::Error> {
    let view = json!({"projectId":"project","targetWorktreeId":"target","cursor":"batch:100"});
    let apply = json!({"queueId":"queue","batchId":"batch","expectedBatchDigest":"a".repeat(64),
        "expectedTargetHead":"b".repeat(40),"expectedTargetState":"c".repeat(64),
        "idempotencyKey":"batch-request-01"});
    assert_eq!(
        to_value(from_value::<MergeQueueGetReq>(view.clone())?)?,
        view
    );
    assert_eq!(
        to_value(from_value::<MergeQueueApplyReq>(apply.clone())?)?,
        apply
    );
    let mut full = apply;
    full["confirm"] = json!({"reason":"out_of_scope_merge","digest":"a".repeat(64)});
    full["approvedOutOfScopePaths"] = json!(["src/file"]);
    assert_eq!(
        to_value(from_value::<MergeQueueApplyReq>(full.clone())?)?,
        full
    );
    full["targetPath"] = json!("/untrusted");
    assert!(from_value::<MergeQueueApplyReq>(full).is_err());
    assert!(from_value::<MergeQueueGetReq>(json!({"projectId":"project","root":"other"})).is_err());
    let commands = include_str!("../src/ipc/commands/merge_queue.rs");
    for (name, ty) in [
        ("merge_queue_get", "MergeQueueGetReq"),
        ("merge_queue_apply", "MergeQueueApplyReq"),
    ] {
        let args = commands
            .split_once(&format!("pub async fn {name}("))
            .expect("registered handler")
            .1;
        assert!(args.trim_start().starts_with(&format!("req: {ty},")));
    }
    Ok(())
}

#[test]
fn registration_and_mirrors_are_in_sync() {
    let rust = include_str!("../src/lib.rs")
        .split_once("generate_handler![")
        .expect("command table")
        .1
        .split_once(']')
        .expect("end of table")
        .0;
    assert_eq!(rust.matches("commands::").count(), 123);
    let types = include_str!("../../src/ipc/types.ts");
    let mock = include_str!("../../src/ipc/mock/index.ts");
    let client = include_str!("../../src/ipc/client.ts");
    for command in ["merge_queue_get", "merge_queue_apply"] {
        assert_eq!(
            rust.matches(&format!("commands::merge_queue::{command},"))
                .count(),
            1
        );
        assert!(types.contains(&format!("'{command}',")));
        assert!(types.contains(&format!("{command}: {{ req:")));
        assert!(client.contains(&format!("bind('{command}')")));
        assert!(mock.contains(&format!("{command}:")));
    }
}
