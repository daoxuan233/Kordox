use std::path::Path;

use anyhow::{bail, Result};
use arr_kernel::companion::admin;
use companion_test_gateway::Gateway;
use rusqlite::{params, Connection, OpenFlags};
use serde_json::{json, Value};

use crate::fixtures::TABLES;

pub fn audit(path: &Path, query: &str) -> Result<Value> {
    let (mut request, mut action) = (None, None);
    for (k, v) in url::form_urlencoded::parse(query.as_bytes()) {
        match k.as_ref() {
            "requestId" if request.is_none() => request = Some(v.into_owned()),
            "action" if action.is_none() => action = Some(v.into_owned()),
            _ => bail!("invalid filter"),
        }
    }

    let mut db = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let tx = db.transaction()?;
    let mut counts = json!({});
    for name in TABLES
        .into_iter()
        .chain(["approval_audit", "companion_outbox", "span_usage"])
    {
        counts[name] = json!(tx
            .query_row(&format!("SELECT count(*) FROM {name}"), [], |r| r
                .get::<_, i64>(0))?);
    }
    let mut writes = json!({});
    let mut stmt = tx.prepare("SELECT name,n FROM fixture_writes")?;
    for row in stmt.query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?)))? {
        let (name, n) = row?;
        writes[name] = json!(n);
    }
    // Never return full audit details, signatures, nonce material or pairing IDs.
    let mut stmt = tx.prepare(
        "SELECT seq,action,target_id,tier,actor_device_id,channel,webauthn_used,request_id,outcome,occurred_at,
                json_extract(detail_json,'$.code'),
                coalesce(json_extract(detail_json,'$.reason'),json_extract(detail_json,'$.detail.reason'))
         FROM approval_audit
         WHERE (?1 IS NULL OR request_id=?1) AND (?2 IS NULL OR action=?2) ORDER BY seq"
    )?;
    let mut records = Vec::new();
    let mut branches = json!({});
    let mut rows = stmt.query(params![request, action])?;
    while let Some(row) = rows.next()? {
        let field = |index: usize| row.get::<_, Option<String>>(index);
        let code = field(10)?;
        let reason = field(11)?;
        let outcome = field(8)?;
        if outcome.as_deref() != Some("succeeded") {
            if let Some(branch) = reason.as_ref().or(code.as_ref()).or(outcome.as_ref()) {
                branches[branch] = json!(branches[branch].as_u64().unwrap_or(0) + 1);
            }
        }
        records.push(json!({"seq":row.get::<_,i64>(0)?,"action":field(1)?,"targetId":field(2)?,
            "tier":field(3)?,"actorDeviceId":field(4)?,"channel":field(5)?,"webauthnUsed":row.get::<_,bool>(6)?,
            "requestId":field(7)?,"outcome":outcome,"occurredAt":row.get::<_,i64>(9)?,"code":code,"reason":reason}));
    }

    // One business receipt can involve several SQL writes. Attribute a receipt
    // only when both the success audit and the corresponding change exist.
    let receipts: i64 = tx.query_row(
        "WITH succeeded AS (
            SELECT action,target_id,request_id,json_extract(detail_json,'$.mergeId') AS merge_id
            FROM approval_audit WHERE outcome='succeeded'
            AND (?1 IS NULL OR request_id=?1) AND (?2 IS NULL OR action=?2)
        )
        SELECT
          (SELECT count(*) FROM decisions d WHERE state='resolved' AND EXISTS (
            SELECT 1 FROM succeeded WHERE action='decision.resolve' AND target_id=d.id AND request_id=d.request_id)) +
          (SELECT count(*) FROM sandbox_merges m WHERE state='applied' AND EXISTS (
            SELECT 1 FROM succeeded WHERE action='merge.apply' AND merge_id=m.id)) +
          (SELECT count(*) FROM sandbox_merges m WHERE rolled_back_at IS NOT NULL AND EXISTS (
            SELECT 1 FROM succeeded WHERE action='merge.rollback' AND target_id=m.id)) +
          (SELECT count(*) FROM orchestration_runs r WHERE EXISTS (
            SELECT 1 FROM succeeded WHERE request_id=json_extract(r.origin_json,'$.requestId'))) +
          (SELECT count(*) FROM project_worktrees w WHERE discarded_at>=0 AND EXISTS (
            SELECT 1 FROM succeeded WHERE action='worktree.discard' AND target_id=w.run_id))",
        params![request, action], |row|row.get(0)
    )?;
    let mut result = json!({
        "counts":counts,"committedWrites":writes,"businessWrites":receipts,
        "records":records,"branches":branches
    });
    for (table, columns, related) in [
        (
            "decisions",
            "'runId',run_id,'kind',kind,'state',state,'rev',rev,'choice',choice,
             'requestId',request_id,'actorChannel',actor_channel",
            "a.target_id=t.id OR a.request_id=t.request_id",
        ),
        (
            "sandbox_merges",
            "'runId',run_id,'state',state,'taskCardId',task_card_id,'rolledBackAt',rolled_back_at,
             'rollbackRequestId',rollback_request_id,'postMergeState',post_merge_state",
            "a.target_id IN (t.id,t.task_card_id) OR a.request_id=t.rollback_request_id",
        ),
        (
            "orchestration_runs",
            "'projectId',project_id,'state',state,'rev',rev",
            "a.target_id=t.id OR a.target_id IN (SELECT id FROM decisions WHERE run_id=t.id)
             OR a.request_id=json_extract(t.origin_json,'$.requestId')",
        ),
        (
            "companion_devices",
            "'revokedAt',revoked_at,'revokeReason',revoke_reason,'requireWebauthnT2',require_webauthn_t2,
             'allowTaskDispatch',allow_task_dispatch,'webauthnRegisteredAt',webauthn_registered_at",
            "a.target_id=t.id OR a.actor_device_id=t.id",
        ),
    ] {
        let mut stmt = tx.prepare(&format!(
            "SELECT json_object('id',id,{columns}) FROM {table} t
             WHERE (?1 IS NULL AND ?2 IS NULL) OR EXISTS (SELECT 1 FROM approval_audit a
             WHERE (?1 IS NULL OR a.request_id=?1) AND (?2 IS NULL OR a.action=?2) AND ({related})) ORDER BY id"
        ))?;
        let mut items = Vec::new();
        for row in stmt.query_map(params![request, action], |r|r.get::<_,String>(0))? {
            items.push(serde_json::from_str::<Value>(&row?)?);
        }
        result[table] = Value::Array(items);
    }
    Ok(result)
}

pub async fn status(g: &Gateway) -> Result<Value> {
    let s = admin::status_snapshot(&g.db).await?;
    let sessions:Vec<_>=admin::sessions_list(&g.db).await?.into_iter().map(|row|json!({
        "id":row.id,"deviceId":row.device_id,"path":row.path,"createdAt":row.created_at,"lastRequestAt":row.last_request_at
    })).collect();
    let t = g.transport.status().await;
    Ok(json!({
        "nowMs":(g.clock)(),
        "status":{
            "gatewayEnabled":s.gateway_enabled,"tailnetWssEnabled":s.tailnet_wss_enabled,
            "keepAwakePinned":s.keep_awake_pinned,"listenPort":s.listen_port,"relayEnabled":s.relay_enabled,
            "relayKind":s.relay_kind,"relayUrl":s.relay_url,"relayConsentedAt":s.relay_consented_at,
            "vapidPublicKey":s.vapid_public_key,"updatedAt":s.updated_at,"sessionCount":s.session_count,
            "pendingCount":s.pending_count
        },
        "sessions":sessions,
        "transport":{"udpPort":t.udp_port,"dtlsFp":t.dtls_fp,"relayConnected":t.relay_connected}
    }))
}
