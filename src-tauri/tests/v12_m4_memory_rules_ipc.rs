#![cfg(feature = "mod-memory")]

#[allow(dead_code)]
#[path = "../../crates/arr-kernel/tests/fixtures/v12_m4/memory_rules/fixture.rs"]
mod fixture;

use arr_kernel::ipc::dto::*;
use arr_kernel_api::memory::{MemoryRules, SoftRule};
use arr_mod_memory::MemoryModule;
use fixture::{database::TestResult, Rig, FILES};
use serde_json::{from_value, json};
use std::{fs, sync::Arc};

#[test]
fn desktop_requests_use_only_item_or_project_scope() -> TestResult {
    let list: MemoryItemsListReq = from_value(json!({"projectId":"p"}))?;
    assert!(list.cursor.is_none() && list.state.is_none());
    for state in ["active", "retired"] {
        let _: MemoryItemsListReq =
            from_value(json!({"projectId":"p","state":state,"cursor":"i"}))?;
    }
    for bad in [
        json!({}),
        json!({"projectId":"p","state":"pending_sync"}),
        json!({"projectId":"p","force":true}),
    ] {
        assert!(from_value::<MemoryItemsListReq>(bad).is_err());
    }
    let _: MemoryRetireSuggestionsReq = from_value(json!({"projectId":"p"}))?;
    assert!(from_value::<MemoryRetireSuggestionsReq>(json!({"projectId":"p","days":1})).is_err());
    let _: MemoryItemReq = from_value(json!({"itemId":"i"}))?;
    for key in ["channel", "filePath", "projectId", "scope", "auth"] {
        assert!(from_value::<MemoryItemReq>(json!({"itemId":"i",(key):"override"})).is_err());
    }
    Ok(())
}

#[tokio::test]
async fn production_compile_sync_retire_and_history() -> TestResult {
    let r = Rig::new(Some(Arc::new(MemoryModule)))?;
    let id = r.soft("Check retries").await?;
    let t = r.regression("tests/retry.rs").await?;
    r.tick(1).await?;
    let item = r.sync(&id).await?;
    let compiled = MemoryModule.compile(&[SoftRule {
        rule_id: item.rule_id.clone(),
        scope: "src/".into(),
        markdown: "Check retries".into(),
        hit_count: 0,
        last_hit_at: None,
    }]);
    for name in FILES {
        assert_eq!(fs::read_to_string(r.root.join(name))?, compiled.text);
    }
    assert_eq!(json!(item)["syncState"], "synced");
    assert_eq!(json!(item)["itemId"], id);
    assert_eq!(json!(item)["state"], "active");
    assert!(!r.root.join("tests/retry.rs").exists());
    assert_eq!(json!(r.sync(&t).await?)["syncState"], "synced");
    let receipt = r.retire(&id).await?;
    assert_eq!(json!(receipt), json!({"itemId":id,"fileKept":false}));
    for name in FILES {
        assert_eq!(
            fs::read_to_string(r.root.join(name))?,
            MemoryModule.compile(&[]).text
        );
    }
    let history = r
        .engine
        .memory_items_list(from_value(json!({"projectId":"p","state":"retired"}))?)
        .await?;
    assert_eq!(history.items.len(), 1);
    assert_eq!(history.items[0].item_id, id);
    assert!(history.items[0].retired_at.is_some());
    Ok(())
}

#[tokio::test]
async fn eviction_is_not_limited_to_the_current_page() -> TestResult {
    let r = Rig::new(Some(Arc::new(MemoryModule)))?;
    for _ in 0..41 {
        r.soft("Review").await?;
    }
    r.tick(1).await?;
    let first = r.list().await?;
    assert_eq!(first.items.len(), 20);
    let second = r
        .engine
        .memory_items_list(MemoryItemsListReq {
            project_id: "p".into(),
            state: Some(MemoryItemState::Active),
            cursor: first.next_cursor,
        })
        .await?;
    let last = r
        .engine
        .memory_items_list(MemoryItemsListReq {
            project_id: "p".into(),
            state: None,
            cursor: second.next_cursor,
        })
        .await?;
    assert_eq!(second.items.len(), 20);
    assert_eq!(last.items.len(), 1);
    assert!(last.next_cursor.is_none());
    let rules: Vec<_> = first
        .items
        .into_iter()
        .chain(second.items)
        .chain(last.items)
        .map(|item| SoftRule {
            rule_id: item.rule_id,
            scope: item.scope_prefix,
            markdown: "Review".into(),
            hit_count: 0,
            last_hit_at: None,
        })
        .collect();
    let expected = MemoryModule.compile(&rules);
    assert_eq!(expected.omitted_rule_ids.len(), 1);
    for block in first.blocks.iter().chain(&last.blocks) {
        assert_eq!(block.evicted, expected.omitted_rule_ids);
        assert_eq!(fs::read_to_string(r.root.join(&block.file))?, expected.text);
    }
    Ok(())
}
