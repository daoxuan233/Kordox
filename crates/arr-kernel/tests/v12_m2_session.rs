#[path = "../src/companion/test_support.rs"]
pub mod support;

use arr_ccp::wire::{MethodTier, METHODS};
use arr_kernel::{error::ErrorCode, ids::new_id};
use rusqlite::params;
use serde_json::{json, Value};
use support::{ik, Lab, Result};

#[tokio::test]
async fn ik_hello_paths_and_frozen_dispatch() -> Result {
    let mut lab = Lab::new()?;
    assert!(matches!(lab.router.sessions().open(ik()?).await,
        Err(e) if e.code == ErrorCode::DeviceNotProvisioned));
    lab.seed()?;
    let id = lab.open().await?;
    let hello = json!({"clientVersion":"1","features":[],"afterSeq":0});
    let response = lab.call(id, "companion.hello", hello.clone()).await?;
    let result = &response["result"];
    assert_eq!(result["sessionId"], id.hex());
    assert_eq!(result["device"]["requireWebauthnT2"], true);
    assert_eq!(result["device"]["webauthnRegistered"], false);
    assert_eq!(result["device"]["scopes"], json!(["p1"]));
    let mut extra = hello;
    extra["clientPubkey"] = json!("forged");
    assert_eq!(
        lab.call(id, "companion.hello", extra).await?["error"]["code"],
        -32602
    );
    lab.router.routes.tailnet_wss = Some("wss://pwa-preview.example.com".into());
    lab.router.routes.direct_host = Some("pwa-preview.example.com".into());
    for (port, fp, count) in [
        (None, None, 1),
        (Some(1234), None, 1),
        (None, Some([2; 32]), 1),
        (Some(1234), Some([2; 32]), 2),
    ] {
        lab.router.routes.status.udp_port = port;
        lab.router.routes.status.dtls_fp = fp;
        let paths = lab.call(id, "companion.paths", json!({})).await?;
        let paths = paths["result"]["candidates"].as_array().ok_or("paths")?;
        assert_eq!(paths.len(), count);
        assert_eq!(paths[count - 1]["proto"], "wss");
    }
    for method in METHODS.iter().filter(|m| !matches!(m.tier, MethodTier::T0)) {
        let response = lab.call(id, method.name, json!({})).await?;
        assert_eq!(response["error"]["code"], -32602, "{}", method.name);
    }
    let response = lab.call(id, "companion.unimplemented", json!({})).await?;
    assert_eq!(response["error"]["code"], -32601);
    for bytes in [
        b"  [ ]".to_vec(),
        json!({"jsonrpc":"2.0","id":"x".repeat(65),
        "method":"companion.ping"})
        .to_string()
        .into_bytes(),
    ] {
        let response: Value = serde_json::from_slice(&lab.router.handle(id, &bytes).await)?;
        assert_eq!(response["error"]["code"], -32600);
    }
    assert!(
        matches!(lab.router.decode_frame(&[2, 16]), Err(e) if e.code == ErrorCode::ProtocolVersion)
    );
    Ok(())
}

#[tokio::test]
async fn injected_clock_ping_idle_and_absolute_expiry() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let id = lab.open().await?;
    lab.advance(899_999);
    assert_eq!(
        lab.call(id, "companion.ping", json!({})).await?["result"],
        json!({})
    );
    lab.advance(1);
    let idle = lab.call(id, "run.start", json!({})).await?;
    assert_eq!(
        idle["error"]["data"],
        json!({"code":"SESSION_EXPIRED","detail":{"reason":"idle"}})
    );
    let id = lab.open().await?;
    for _ in 0..71 {
        lab.advance(600_000);
        assert!(lab.call(id, "project.list", json!({})).await?["result"].is_object());
    }
    lab.advance(600_000);
    let max = lab.call(id, "run.start", json!({})).await?;
    assert_eq!(max["error"]["data"]["detail"]["reason"], "max_age");
    assert_eq!(lab.router.sessions().drain_closures().len(), 2);
    Ok(())
}

#[tokio::test]
async fn project_membership_precedes_all_read_services() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    lab.harvest().await?;
    let id = lab.open().await?;
    let projects = lab.call(id, "project.list", json!({})).await?;
    assert_eq!(projects["result"]["projects"], json!([{"projectId":"p1"}]));
    let mut reference = None;
    for method in [
        "project.files.search",
        "session.list",
        "merge.preview",
        "evidence.get",
    ] {
        let choices = match method {
            "session.list" => ["p1", "p2", "missing"]
                .map(|p| json!({"projectId":p}))
                .to_vec(),
            "project.files.search" => ["p1", "p2", "missing"]
                .map(|p| json!({"projectId":p,"query":"edit","limit":10}))
                .to_vec(),
            _ => vec![
                json!({"runId":lab.runs[0],"taskCardId":lab.cards[0]}),
                json!({"runId":lab.runs[1],"taskCardId":lab.cards[1]}),
                json!({"runId":new_id(),"taskCardId":new_id()}),
                json!({"runId":lab.runs[0],"taskCardId":lab.cards[1]}),
                json!({"runId":lab.runs[0],"taskCardId":new_id()}),
            ],
        };
        let success = lab.call(id, method, choices[0].clone()).await?;
        let result = &success["result"];
        assert!(result.is_object(), "{method}: {success}");
        match method {
            "session.list" => assert_eq!(result["sessions"], json!([{"sessionId":"p1"}])),
            "project.files.search" => assert_eq!(result["paths"], json!(["edit.txt"])),
            "merge.preview" => {
                assert!(result["files"]
                    .as_array()
                    .ok_or("files")?
                    .iter()
                    .any(|f| f["path"] == "outside.txt" && f["inScope"] == false));
            }
            _ => assert_eq!(result, &json!({"evidenceReport":null})),
        }
        for choice in choices.into_iter().skip(1) {
            let calls = lab.router.preview_calls();
            let bytes = lab.rpc(id, method, choice).await;
            let response: Value = serde_json::from_slice(&bytes)?;
            assert_eq!(
                response["error"]["data"],
                json!({
                    "code":"GUARD_FORBIDDEN","detail":{"reason":"OutsideProjectScope"}
                })
            );
            assert_eq!(reference.get_or_insert_with(|| bytes.clone()), &bytes);
            assert_eq!(lab.router.preview_calls(), calls);
        }
    }
    Ok(())
}

fn applying(lab: &Lab, index: usize, by_id: bool, path: &str) -> Result {
    lab.sql.execute(
        "INSERT INTO sandbox_merges(id,run_id,task_card_id,attempt,target_worktree_id,
         target_path,merged_files_json,created_at,state) VALUES(?1,?2,?3,1,?4,?5,'[]',?6,'applying')",
        params![format!("m{index}"),lab.runs[index],lab.cards[index],
            by_id.then_some(&lab.runs[0]),path,index as i64 + 1],
    )?;
    Ok(())
}

#[tokio::test]
async fn every_applying_owner_checked_before_preview_including_later_rows() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    lab.harvest().await?;
    let id = lab.open().await?;
    for run in &lab.runs {
        lab.sql.execute(
            "INSERT INTO project_worktrees(run_id,branch,base_sha,created_at) VALUES(?1,?1,?2,0)",
            params![run, "a".repeat(40)],
        )?;
    }
    let method = "merge.preview";
    let denied = lab
        .rpc(
            id,
            method,
            json!({"runId":lab.runs[1],"taskCardId":lab.cards[1]}),
        )
        .await;
    assert_eq!(
        serde_json::from_slice::<Value>(&denied)?["error"]["data"]["detail"]["reason"],
        "OutsideProjectScope"
    );
    let root = json!({"runId":lab.runs[0],"taskCardId":lab.cards[0]});
    for target in [lab.runs[1].clone(), new_id()] {
        let mut req = root.clone();
        req["targetWorktreeId"] = json!(target);
        assert_eq!(lab.rpc(id, method, req).await, denied);
    }
    applying(&lab, 1, false, lab.root.to_str().ok_or("root")?)?;
    assert_eq!(lab.rpc(id, method, root.clone()).await, denied);
    assert_eq!(lab.router.preview_calls(), 0);
    let mut worktree = root;
    worktree["targetWorktreeId"] = json!(lab.runs[0]);
    let target = lab.paths.data_dir.join("worktrees").join(&lab.runs[0]);
    let path = target.to_str().ok_or("target")?;
    let variant = if cfg!(windows) {
        path.replace('\\', "/").to_ascii_uppercase()
    } else {
        path.to_owned()
    };
    for by_id in [true, false] {
        let stored = if by_id { "different" } else { &variant };
        for both in [false, true] {
            lab.sql.execute("DELETE FROM sandbox_merges", [])?;
            if both {
                applying(&lab, 0, by_id, stored)?;
            }
            applying(&lab, 1, by_id, stored)?;
            assert_eq!(lab.rpc(id, method, worktree.clone()).await, denied);
            assert_eq!(lab.router.preview_calls(), 0);
        }
    }
    lab.sql
        .execute("DELETE FROM sandbox_merges WHERE id='m1'", [])?;
    let ok = lab.call(id, method, worktree).await?;
    assert_eq!(lab.router.preview_calls(), 1);
    assert_eq!(ok["result"]["targetHead"], "TARGET_MISSING");
    Ok(())
}

#[tokio::test]
async fn inbox_groups_pending_and_forces_external_approval_to_desktop() -> Result {
    let mut lab = Lab::new()?;
    lab.seed()?;
    let id = lab.open().await?;
    for i in 0..2 {
        lab.sql.execute(
            "INSERT INTO decisions(id,run_id,kind,state,title,context_json,options_json,created_at,queued)
             VALUES(?1,?2,'step_failure',CASE WHEN ?3=0 THEN 'pending' ELSE 'superseded' END,
             'Demo','{}','[]',?3,?3)",
            params![new_id(),lab.runs[0],i],
        )?;
    }
    let list = lab
        .call(id, "inbox.list", json!({"segment":"decide"}))
        .await?;
    assert_eq!(list["result"]["cards"][0]["queuedBehind"], 1);
    lab.sql
        .execute("UPDATE orchestration_runs SET external_approval_only=1", [])?;
    let list = lab.call(id, "inbox.list", json!({"segment":"all"})).await?;
    assert_eq!(
        list["result"]["cards"],
        json!([{
            "runId":lab.runs[0],"segment":"pc_only","queuedBehind":1,"externalApprovalOnly":true
        }])
    );
    Ok(())
}
