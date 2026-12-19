//! Per-capture Git argv recorder; compiled only for unit tests and test dependants.
use crate::git::GitRunner;
use arr_cnp::{error::AppError, execution::EnvPlan};
use std::{ffi::OsString, path::Path, sync::Mutex};

#[derive(Default)]
pub struct Trace {
    calls: Mutex<Vec<Vec<OsString>>>,
}

pub struct Observed<'a, R>(pub &'a Trace, pub R);

impl<R: GitRunner> GitRunner for Observed<'_, R> {
    async fn run(
        &self,
        root: &Path,
        args: Vec<OsString>,
        env: EnvPlan,
        allow_difference: bool,
    ) -> Result<Vec<u8>, AppError> {
        self.0
            .calls
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .push(args.clone());
        self.1.run(root, args, env, allow_difference).await
    }
}

impl Trace {
    /// Check a single capture, excluding fixture setup and post-condition queries.
    pub fn check(&self, label: &str, expected: (usize, usize, usize)) {
        let calls = std::mem::take(&mut *self.calls.lock().unwrap_or_else(|e| e.into_inner()));
        let mut counts = (0, 0, 0);
        for argv in &calls {
            let mut args = argv.as_slice();
            while let [flag, _, rest @ ..] = args {
                if flag != "-c" {
                    break;
                }
                args = rest;
            }
            match args.split_first() {
                Some((cmd, options)) if cmd == "add" => {
                    counts.0 += usize::from(options.iter().any(|arg| arg == "-A"));
                    counts.1 += 1;
                }
                Some((cmd, _)) if cmd == "commit" => counts.2 += 1,
                _ => (),
            }
        }
        assert_eq!(counts, expected, "{label}: {calls:?}");
        if expected == (0, 0, 0) {
            assert!(
                calls.is_empty(),
                "{label}: Git ran before release: {calls:?}"
            );
        }
        eprintln!("{label}: git add -A / add / commit = {counts:?}");
    }
}
