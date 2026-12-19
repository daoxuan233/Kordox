mod db;
pub mod lane;
mod recovery;
pub(crate) mod replay;
pub mod repo;
pub use db::Storage;

pub(crate) fn seat_grant_seq(
    conn: &rusqlite::Connection,
    key: &str,
    scope: &str,
    action: &str,
) -> Result<Option<i64>, crate::error::AppError> {
    use rusqlite::OptionalExtension;
    conn.query_row(
        "SELECT a.seq FROM app_settings s JOIN approval_audit a
        ON a.seq=json_extract(s.value_json,'$.auditSeq')
        WHERE s.key=?1 AND a.target_id=?2 AND a.action=?3 AND a.outcome='succeeded'",
        rusqlite::params![key, scope, action],
        |row| row.get(0),
    )
    .optional()
    .map_err(db::db_error)
}

impl Storage {
    pub(crate) async fn read_seat_grant(
        &self,
        key: String,
        scope: String,
        action: &'static str,
    ) -> Result<Option<i64>, crate::error::AppError> {
        self.read(move |conn| seat_grant_seq(conn, &key, &scope, action))
            .await
    }
}
