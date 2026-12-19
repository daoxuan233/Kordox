use kordox_ctx_mcp::{protocol::Server, scope::Scope};
use serde_json::{json, Value};
use std::{fs, path::PathBuf};

pub struct Fixture {
    pub tmp: tempfile::TempDir,
    pub work: PathBuf,
    pub bundle: PathBuf,
    pub audit: PathBuf,
}

impl Fixture {
    pub fn new() -> Self {
        let tmp = tempfile::tempdir_in(env!("CARGO_TARGET_TMPDIR")).unwrap();
        let work = tmp.path().canonicalize().unwrap().join("card");
        let bundle = work.join(".kordox/ctx/assigned");
        fs::create_dir_all(&bundle).unwrap();
        let audit = tmp.path().join("audit.jsonl");
        Self {
            tmp,
            work,
            bundle,
            audit,
        }
    }

    pub fn server(&self) -> Server {
        assert!(self.tmp.path().is_dir());
        Server::new(
            Scope::new(&self.work, Some(&self.bundle)).unwrap(),
            &self.audit,
            None,
        )
        .unwrap()
    }
}

pub fn call(s: &mut Server, name: &str, args: Value) -> Value {
    s.dispatch(json!({"jsonrpc":"2.0","id":7,"method":"tools/call","params":{"name":name,"arguments":args}})).unwrap()
}
