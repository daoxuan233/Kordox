use std::{
    fs, io,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    thread::{self, JoinHandle},
    time::Duration,
};

use rusqlite::{Connection, OpenFlags};
use rusqlite_migration::{Migrations, M};
use tokio::sync::{mpsc, oneshot, Semaphore};

use crate::{
    clock::now_utc_ms,
    error::{AppError, ErrorCode},
    paths::AppPaths,
};

use super::recovery;

const READER_COUNT: usize = 4;
const WRITE_QUEUE_CAPACITY: usize = 64;
const MIGRATIONS: &[M<'static>] = &[
    M::up(include_str!("../../migrations/0001_init.sql")),
    M::up(include_str!("../../migrations/0002_m2_orchestration.sql")),
    M::up(include_str!("../../migrations/0003_m4_worktrees.sql")),
    M::up(include_str!(
        "../../migrations/0004_v11_policy_cli_workflow.sql"
    )),
    M::up(include_str!("../../migrations/0005_open_transport_ids.sql")).foreign_key_check(),
    M::up(include_str!("../../migrations/0006_v12_cnp_devices.sql")).foreign_key_check(),
    M::up(include_str!(
        "../../migrations/0007_v12_companion_harness.sql"
    ))
    .foreign_key_check(),
    M::up(include_str!("../../migrations/0008_v12_m1_harness.sql")).foreign_key_check(),
    M::up(include_str!(
        "../../migrations/0009_v12_m1_remote_rename.sql"
    ))
    .foreign_key_check(),
    M::up(include_str!(
        "../../migrations/0010_v12_m1_verify_result_metadata.sql"
    )),
    M::up(include_str!(
        "../../migrations/0011_v12_m1_verify_workflow.sql"
    ))
    .foreign_key_check(),
    M::up(include_str!("../../migrations/0012_v12_m2_companion.sql")).foreign_key_check(),
    M::up(include_str!("../../migrations/0013_v12_m3_unified_dag.sql")).foreign_key_check(),
    M::up(include_str!(
        "../../migrations/0014_v12_m4_k1_k2_memory.sql"
    ))
    .foreign_key_check(),
];

type Job = Box<dyn FnOnce(&mut Connection) + Send>;

#[derive(Clone)]
pub struct Storage {
    inner: Arc<Inner>,
}

struct Inner {
    lock_dir: PathBuf,
    writer: Writer,
    readers: Arc<ReadPool>,
}

struct Writer {
    sender: Option<mpsc::Sender<Job>>,
    thread: Option<JoinHandle<()>>,
}

struct ReadPool {
    permits: Arc<Semaphore>,
    connections: Mutex<Vec<Connection>>,
}

struct ReadLease<'a> {
    pool: &'a ReadPool,
    connection: Option<Connection>,
}

impl Drop for ReadLease<'_> {
    fn drop(&mut self) {
        if let Some(connection) = self.connection.take() {
            self.pool
                .connections
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .push(connection);
        }
    }
}

impl Drop for Writer {
    fn drop(&mut self) {
        // Close the queue before joining so accepted writes can drain and SQLite can close.
        self.sender.take();
        if let Some(thread) = self.thread.take() {
            if thread.join().is_err() {
                tracing::error!("SQLite writer thread panicked");
            }
        }
    }
}

impl Storage {
    pub fn init(paths: &AppPaths) -> Result<Self, AppError> {
        Self::open(&paths.db_path, true)
    }

    /// Open an initialized database without recovering the host's active spans.
    pub fn attach(path: &Path) -> Result<Self, AppError> {
        Self::open(path, false)
    }

    fn open(path: &Path, initialize: bool) -> Result<Self, AppError> {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            fs::create_dir_all(parent)
                .map_err(|_| db_unavailable("Could not create the database directory"))?;
        }

        let flags = OpenFlags::SQLITE_OPEN_READ_WRITE
            | if initialize {
                OpenFlags::SQLITE_OPEN_CREATE
            } else {
                OpenFlags::empty()
            };
        let mut writer = Connection::open_with_flags(path, flags).map_err(db_error)?;
        writer
            .busy_timeout(Duration::from_millis(5000))
            .map_err(db_error)?;
        let mode: String = writer
            .query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))
            .map_err(db_error)?;
        if mode != "wal" {
            return Err(db_unavailable("SQLite did not enter WAL mode"));
        }
        configure(&writer).map_err(db_error)?;
        let version: u32 = writer
            .pragma_query_value(None, "user_version", |row| row.get(0))
            .map_err(db_error)?;
        if initialize {
            if (1..9).contains(&version) {
                let backup_target = match version {
                    1 => 2,
                    8 => 9,
                    _ => 8,
                };
                backup_before_migration(&writer, path, backup_target)?;
            }
            // SQLite requires foreign keys disabled outside the transaction for table rebuilds.
            // Rebuild migrations validate them before committing. Runtime connections use enforcement.
            writer
                .pragma_update(None, "foreign_keys", false)
                .map_err(db_error)?;
            Migrations::from_slice(MIGRATIONS)
                .to_latest(&mut writer)
                .map_err(|error| match error {
                    rusqlite_migration::Error::RusqliteError { err, .. } => {
                        let mut app_error = db_error(err);
                        app_error.message =
                            format!("SQLite migration failed: {}", app_error.message);
                        app_error
                    }
                    _ => db_unavailable("Could not migrate the SQLite database"),
                })?;
            writer
                .pragma_update(None, "foreign_keys", true)
                .map_err(db_error)?;
            super::repo::approval_audit::ensure_genesis(&mut writer)?;
            recovery::recover(&mut writer, now_utc_ms()).map_err(db_error)?;
        } else if usize::try_from(version).ok() != Some(MIGRATIONS.len()) {
            return Err(db_unavailable(
                "Host database schema version is incompatible",
            ));
        }

        let connections = (0..READER_COUNT)
            .map(|_| open_reader(path))
            .collect::<rusqlite::Result<_>>()
            .map_err(db_error)?;
        let (sender, mut receiver) = mpsc::channel::<Job>(WRITE_QUEUE_CAPACITY);
        let thread = thread::Builder::new()
            .name("arrangement-sqlite-writer".into())
            .spawn(move || {
                while let Some(job) = receiver.blocking_recv() {
                    job(&mut writer);
                }
            })
            .map_err(|_| db_unavailable("Could not start the SQLite writer"))?;

        Ok(Self {
            inner: Arc::new(Inner {
                lock_dir: path.with_extension("project-locks"),
                writer: Writer {
                    sender: Some(sender),
                    thread: Some(thread),
                },
                readers: Arc::new(ReadPool {
                    permits: Arc::new(Semaphore::new(READER_COUNT)),
                    connections: Mutex::new(connections),
                }),
            }),
        })
    }

    /// Coordinate project registration and Git operations with attached sidecars.
    pub async fn lock_project(&self, project_id: &str) -> Result<fs::File, AppError> {
        use sha2::{Digest, Sha256};

        let dir = self.inner.lock_dir.clone();
        let name = hex::encode(Sha256::digest(project_id.as_bytes()));
        let error = || db_unavailable("Could not lock the project");
        tokio::task::spawn_blocking(move || {
            fs::create_dir_all(&dir).map_err(|_| error())?;
            let file = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create(true)
                .truncate(false)
                .open(dir.join(name))
                .map_err(|_| error())?;
            file.lock().map_err(|_| error())?;
            Ok(file)
        })
        .await
        .map_err(|_| error())?
    }

    pub(crate) async fn write<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&mut Connection) -> Result<T, AppError> + Send + 'static,
    ) -> Result<T, AppError> {
        let closed = || db_unavailable("SQLite writer is not available");
        let (reply, result) = oneshot::channel();
        self.inner
            .writer
            .sender
            .as_ref()
            .ok_or_else(closed)?
            .send(Box::new(move |connection| {
                // The write still completes if its caller stops waiting for the result.
                let _ = reply.send(operation(connection));
            }))
            .await
            .map_err(|_| closed())?;
        result.await.map_err(|_| closed())?
    }

    pub(crate) async fn read<T: Send + 'static>(
        &self,
        operation: impl FnOnce(&Connection) -> Result<T, AppError> + Send + 'static,
    ) -> Result<T, AppError> {
        let pool = Arc::clone(&self.inner.readers);
        // Keep the permit in the blocking task even if the awaiting caller is cancelled.
        let permit = Arc::clone(&pool.permits)
            .acquire_owned()
            .await
            .map_err(|_| db_unavailable("SQLite reader pool is closed"))?;
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            let connection = pool
                .connections
                .lock()
                .map_err(|_| db_unavailable("SQLite reader pool lock failed"))?
                .pop()
                .ok_or_else(|| db_unavailable("SQLite reader is not available"))?;
            let lease = ReadLease {
                pool: &pool,
                connection: Some(connection),
            };
            operation(
                lease
                    .connection
                    .as_ref()
                    .ok_or_else(|| db_unavailable("SQLite reader is not available"))?,
            )
        })
        .await
        .map_err(|_| db_unavailable("SQLite read task failed"))?
    }
}

fn backup_before_migration(conn: &Connection, path: &Path, migration: u32) -> Result<(), AppError> {
    let backup = path.with_file_name(format!("arrangement.db.pre-{migration:04}.bak"));
    let unavailable = || db_unavailable("Could not back up the SQLite database before migration");
    if backup.try_exists().map_err(|_| unavailable())? {
        return Ok(());
    }

    // Copy a standalone main file, including any committed M1 frames still in the WAL.
    let busy: i64 = conn
        .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0))
        .map_err(db_error)?;
    if busy != 0 {
        return Err(unavailable());
    }
    let mut source = fs::File::open(path).map_err(|_| unavailable())?;
    let mut target = match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&backup)
    {
        Ok(target) => target,
        Err(err) if err.kind() == io::ErrorKind::AlreadyExists => return Ok(()),
        Err(_) => return Err(unavailable()),
    };
    let result = io::copy(&mut source, &mut target).and_then(|_| target.sync_all());
    if result.is_err() {
        drop(target);
        if fs::remove_file(&backup).is_err() {
            tracing::error!(migration, "Could not remove incomplete migration backup");
        }
        return Err(unavailable());
    }
    Ok(())
}

fn open_reader(path: &Path) -> rusqlite::Result<Connection> {
    let connection = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    connection.busy_timeout(Duration::from_millis(5000))?;
    configure(&connection)?;
    Ok(connection)
}

fn configure(connection: &Connection) -> rusqlite::Result<()> {
    connection.pragma_update(None, "synchronous", "NORMAL")?;
    connection.pragma_update(None, "foreign_keys", true)
}

pub(super) fn db_unavailable(message: &'static str) -> AppError {
    AppError::new(ErrorCode::DbError, message)
}

pub(super) fn db_error(error: rusqlite::Error) -> AppError {
    // SQL and bound values may carry user content. Surface only safe error metadata.
    if let rusqlite::Error::SqliteFailure(code, _) = error {
        let mut err = AppError::new(
            ErrorCode::DbError,
            format!(
                "SQLite operation failed ({:?}, {})",
                code.code, code.extended_code
            ),
        );
        err.retryable = code.code == rusqlite::ErrorCode::DatabaseBusy
            || code.code == rusqlite::ErrorCode::DatabaseLocked;
        err
    } else {
        db_unavailable("Could not execute or decode the SQLite operation")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn storage_connections_use_required_pragmas_and_only_one_is_writable(
    ) -> Result<(), Box<dyn std::error::Error>> {
        let dir = tempfile::tempdir()?;
        let paths = AppPaths {
            data_dir: dir.path().to_path_buf(),
            db_path: dir.path().join("db"),
            log_dir: dir.path().join("log"),
            config_dir: dir.path().join("config"),
            aliases_path: dir.path().join("aliases.json"),
            temp_dir: dir.path().join("temp"),
            sandbox_work_dir: dir.path().join("sandbox-work"),
        };
        let storage = Storage::init(&paths)?;
        storage
            .write(|connection| assert_connection(connection, false).map_err(db_error))
            .await?;
        {
            let readers = storage
                .inner
                .readers
                .connections
                .lock()
                .map_err(|_| db_unavailable("Could not inspect reader connections"))?;
            assert_eq!(readers.len(), 4);
            for reader in readers.iter() {
                assert_connection(reader, true)?;
            }
        }
        Ok(())
    }

    fn assert_connection(conn: &Connection, read_only: bool) -> rusqlite::Result<()> {
        let journal_mode: String =
            conn.pragma_query_value(None, "journal_mode", |row| row.get(0))?;
        assert_eq!(journal_mode, "wal");
        for (pragma, expected) in [
            ("synchronous", 1),
            ("foreign_keys", 1),
            ("busy_timeout", 5000),
        ] {
            let actual: i64 = conn.pragma_query_value(None, pragma, |row| row.get(0))?;
            assert_eq!(actual, expected, "{pragma}");
        }
        assert_eq!(conn.is_readonly("main")?, read_only);
        Ok(())
    }
}
