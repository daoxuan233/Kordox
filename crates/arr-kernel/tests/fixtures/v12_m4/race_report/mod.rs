use std::collections::BTreeMap;

use crate::support::{Lab, Result};
use rusqlite::params;
use serde_json::{json, Value};

pub fn seed_score(lab: &Lab, seats: u32, matrix: Option<Value>) -> Result {
    let run = &lab.runs[0];
    lab.sql.execute(
        "UPDATE orchestration_runs SET event_authority='primary', events_schema=1 WHERE id=?1",
        [run],
    )?;
    for i in 0..seats {
        let family = match i {
            0 => "gpt-6.2-sol",
            1 => "Kordox ![untrusted](url)",
            _ => "claude-opus",
        };
        lab.sql.execute(
            "INSERT INTO race_entries(id,run_id,seat_id,node_id,provider,model_family,gate_state,
                valid_opponent_tests,score_permille,rank,created_at,updated_at)
             VALUES (?1,?2,?1,'node','test',?3,'passed',0,NULL,?4,1000,1000)",
            params![format!("s{i}"), run, family, i + 1],
        )?;
    }
    let payload = json!({"outcome":"inconclusive","winnerEntryId":null,"seats":[],
        "validTests":u32::from(matrix.is_some()),"flakyTests":0,"invalidTests":0,
        "adversarialInsufficient":false,"matrix":matrix});
    lab.sql.execute(
        "INSERT INTO run_events(run_id,seq,kind,schema_version,payload_json,idempotency_key,created_at)
         VALUES(?1,1,'race.scored',1,?2,?3,1000)",
        params![run,payload.to_string(),format!("race.scored:{run}")],
    )?;
    Ok(())
}

pub fn counts(lab: &Lab) -> Result<BTreeMap<String, i64>> {
    let mut tables = lab
        .sql
        .prepare("SELECT name FROM sqlite_schema WHERE type='table'")?;
    let mut counts = BTreeMap::new();
    for table in tables.query_map([], |r| r.get::<_, String>(0))? {
        let table = table?;
        let query = format!("SELECT count(*) FROM \"{}\"", table.replace('"', "\"\""));
        counts.insert(table, lab.sql.query_row(&query, [], |r| r.get(0))?);
    }
    Ok(counts)
}
