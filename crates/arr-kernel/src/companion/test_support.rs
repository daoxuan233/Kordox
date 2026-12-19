#![cfg(test)]
// Shared by the standalone companion integration targets.

use std::{
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicI64, Ordering},
        Arc,
    },
};

use arr_ccp::noise::{PathTag, SessionResponder, SessionResult, StaticPrivate};
use arr_kernel::{
    companion::{router::CcpRouter, session::SessionId, Clock},
    ids::new_id,
    ipc::dto::ReviewConfig,
    paths::{within, AppPaths},
    storage::Storage,
};
use rusqlite::{params, Connection};
use serde_json::{json, Value};

pub type Result<T = ()> = std::result::Result<T, Box<dyn std::error::Error>>;
pub const PHONE: &str = "demo-phone-1";
pub const PEER: &str = "demo-phone-2";

pub fn bytes<const N: usize>(field: &Value) -> Result<[u8; N]> {
    let mut out = [0; N];
    hex::decode_to_slice(field.as_str().ok_or("hex string")?, &mut out)?;
    Ok(out)
}

// Replay message 1; the gateway generates a fresh responder ephemeral on every call.
pub fn ik() -> Result<SessionResult> {
    let vector: Value =
        serde_json::from_str(include_str!("../../../arr-ccp/vectors/noise-ik.json"))?;
    let key = StaticPrivate::new(bytes::<32>(&vector["resp_static"])?.into());
    let p = &vector["prologue"];
    let responder = SessionResponder::new(
        &key,
        PHONE,
        PathTag::Lan,
        &bytes(&p["dtls_fp_initiator_hex"])?,
        &bytes(&p["dtls_fp_responder_hex"])?,
    )
    .map_err(|_| "IK responder")?;
    let first = hex::decode(
        vector["messages"][0]["ciphertext"]
            .as_str()
            .ok_or("ciphertext")?,
    )?;
    responder.respond(&first).map_err(|_| "IK handshake".into())
}

pub struct Lab {
    pub db: Storage,
    pub sql: Connection,
    pub paths: AppPaths,
    pub router: CcpRouter,
    pub time: Arc<AtomicI64>,
    pub clock: Clock,
    pub root: PathBuf,
    pub runs: [String; 2],
    pub cards: [String; 2],
    pub steps: [String; 2],
    temp: tempfile::TempDir,
}

impl Lab {
    pub fn new() -> Result<Self> {
        let mut parent = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        if let Some(dir) = option_env!("CARGO_TARGET_TMPDIR") {
            fs::create_dir_all(dir)?;
            let dir = dunce::canonicalize(dir)?;
            let os_temp = dunce::canonicalize(std::env::temp_dir())?;
            if !within(&dir, &os_temp) {
                parent = dir;
            }
        }
        let temp = tempfile::tempdir_in(parent)?;
        let base = dunce::canonicalize(temp.path())?;
        let data = base.join("data");
        let paths = AppPaths {
            data_dir: data.clone(),
            db_path: data.join("db"),
            log_dir: data.join("log"),
            config_dir: data.join("config"),
            aliases_path: data.join("aliases"),
            temp_dir: base.join("tmp"),
            sandbox_work_dir: data.join("sandbox-work"),
        };
        let db = Storage::init(&paths)?;
        let sql = Connection::open(&paths.db_path)?;
        sql.pragma_update(None, "foreign_keys", true)?;
        let time = Arc::new(AtomicI64::new(60_000));
        let t = time.clone();
        let clock: Clock = Arc::new(move || t.load(Ordering::SeqCst));
        let router = CcpRouter::new(db.clone(), &paths, clock.clone());
        let runs = [new_id(), new_id()];
        let cards = [new_id(), new_id()];
        let steps = [new_id(), new_id()];
        for (i, project) in ["p1", "p2"].into_iter().enumerate() {
            let root = base.join(project);
            fs::create_dir(&root)?;
            sql.execute(
                "INSERT INTO projects(id,name,root_path,created_at) VALUES(?1,?1,?2,0)",
                params![project, root.to_str().ok_or("path")?],
            )?;
            sql.execute(
                "INSERT INTO sessions(id,project_id,title,status,created_at,updated_at)
                 VALUES(?1,?1,'Demo','idle',0,0)",
                [project],
            )?;
            sql.execute(
                "INSERT INTO turns(id,session_id,seq,user_prompt,created_at) VALUES(?1,?1,1,'Demo',0)",
                [project],
            )?;
            sql.execute(
                "INSERT INTO orchestration_runs(id,project_id,session_id,turn_id,state,route_mode,
                 execution_mode,review_json,aliases_revision,created_at,updated_at,ended_at)
                 VALUES(?1,?2,?2,?2,'completed','auto','sandbox',?3,'test',0,0,1)",
                params![
                    runs[i],
                    project,
                    serde_json::to_string(&ReviewConfig::default())?
                ],
            )?;
            sql.execute(
                "INSERT INTO task_cards(id,run_id,card_key,seq,title,goal,write_scope_json,
                 acceptance_json,stage,r3_limit,created_at,updated_at)
                 VALUES(?1,?2,'TC-01',1,'Demo','Demo','[\"edit.txt\"]','[]','dispatched',2,0,0)",
                params![cards[i], runs[i]],
            )?;
            sql.execute(
                "INSERT INTO orchestration_steps(id,run_id,task_card_id,seq,phase,kind,role,attempt,state,created_at)
                 VALUES(?1,?2,?3,1,'execution','execution','codex',1,'done',0)",
                params![steps[i],runs[i],cards[i]],
            )?;
        }
        Ok(Self {
            db,
            sql,
            paths,
            router,
            time,
            clock,
            root: base.join("p1"),
            runs,
            cards,
            steps,
            temp,
        })
    }

    pub fn outside(&self) -> PathBuf {
        self.temp.path().join("p2")
    }

    pub fn seed(&self) -> Result {
        let key = hex::encode(ik()?.verified.device_static());
        for (name, public) in [(PHONE, key), (PEER, hex::encode([5; 32]))] {
            self.sql.execute(
                "INSERT INTO companion_devices(id,display_name,pubkey,fingerprint,created_at,
                 sign_pub_spki,scopes_json,tier_max,grants_json,webauthn_cred)
                 VALUES(?1,?1,?2,'demo',1,?3,'[\"p1\"]','t3_guarded',
                 '[\"force_out_of_scope_merge\",\"command_approval\"]',?1)",
                params![name, public, name.repeat(8)],
            )?;
        }
        Ok(())
    }

    pub async fn open(&mut self) -> Result<SessionId> {
        let (id, _) = self.router.sessions().open(ik()?).await?;
        Ok(id)
    }

    pub async fn rpc(&mut self, id: SessionId, method: &str, params: Value) -> Vec<u8> {
        let req = json!({"jsonrpc":"2.0","id":"1","method":method,"params":params});
        self.router.handle(id, req.to_string().as_bytes()).await
    }

    pub async fn call(&mut self, id: SessionId, method: &str, params: Value) -> Result<Value> {
        Ok(serde_json::from_slice(&self.rpc(id, method, params).await)?)
    }

    pub async fn harvest(&self) -> Result {
        use arr_kernel::sandbox::{FilesystemSandboxStore, HarvestCtx, SandboxSeed, SandboxStore};
        let store = FilesystemSandboxStore::new(&self.paths);
        fs::write(self.root.join("edit.txt"), b"before")?;
        let work = self.paths.span_sandbox_dir(&new_id())?.join("work");
        fs::create_dir_all(&work)?;
        let seed = store.seed(
            &SandboxSeed {
                base_head: None,
                project_root: self.root.clone(),
                run_id: self.runs[0].clone(),
                card_key: "TC-01".into(),
                attempt: 1,
                write_scope: vec!["edit.txt".into()],
            },
            &work,
        )?;
        fs::write(work.join("edit.txt"), b"after")?;
        fs::write(work.join("outside.txt"), b"outside")?;
        self.db
            .record_outputs(&store.harvest(
                &HarvestCtx {
                    seed,
                    task_card_id: self.cards[0].clone(),
                    step_id: self.steps[0].clone(),
                },
                &work,
            )?)
            .await?;
        Ok(())
    }

    pub fn advance(&self, ms: i64) {
        self.time.fetch_add(ms, Ordering::SeqCst);
    }

    pub fn key(&self, device: &str) -> PathBuf {
        self.paths
            .data_dir
            .join("companion")
            .join(format!("{device}.mailbox"))
    }
}
