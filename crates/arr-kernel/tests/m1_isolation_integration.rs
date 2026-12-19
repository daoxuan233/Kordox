use std::{fs, path::Path};

use arr_kernel::{
    paths::AppPaths,
    sandbox::{FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore},
};

#[test]
fn legacy_preview_limit_does_not_clip_archived_output() -> Result<(), Box<dyn std::error::Error>> {
    let target = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../target");
    fs::create_dir_all(&target)?;
    let scratch = tempfile::tempdir_in(target)?;
    let root = dunce::canonicalize(scratch.path())?;
    let project = root.join("project");
    let data = root.join("data");
    let work_base = data.join("work");
    let work = work_base.join(arr_kernel::ids::new_id()).join("work");
    fs::create_dir_all(&work)?;
    fs::create_dir(&project)?;
    fs::write(project.join("source.txt"), b"before\n")?;
    let store = FilesystemSandboxStore::new(&AppPaths {
        data_dir: data.clone(),
        db_path: data.join("test.db"),
        log_dir: data.join("logs"),
        config_dir: data.join("config"),
        aliases_path: data.join("aliases.json"),
        temp_dir: data.join("tmp"),
        sandbox_work_dir: work_base,
    });
    let run = arr_kernel::ids::new_id();
    let seed = store.seed(
        &SandboxSeed {
            base_head: None,
            project_root: project,
            run_id: run.clone(),
            card_key: "TC-01".into(),
            attempt: 1,
            write_scope: vec!["source.txt".into()],
        },
        &work,
    )?;
    let full = "fixture line\n".repeat(8_000);
    fs::write(work.join("source.txt"), &full)?;
    let report = store.harvest(
        &HarvestCtx {
            task_card_id: arr_kernel::ids::new_id(),
            step_id: arr_kernel::ids::new_id(),
            seed,
        },
        &work,
    )?;
    assert!(report.diff.len() <= 64 * 1024);
    assert!(report
        .diff
        .ends_with("[Sandbox diff truncated at 64 KiB]\n"));
    assert_eq!(report.outputs[0].view.bytes, Some(full.len() as u64));
    assert_eq!(
        fs::read_to_string(
            data.join("sandboxes")
                .join(run)
                .join("TC-01/a1/files/source.txt")
        )?,
        full
    );
    Ok(())
}
