use super::ScoredRace;
use crate::{error::AppError, ids::new_id, storage::repo::approval_audit::db_error};
use arr_types::ModelFamilyKey;
use rusqlite::{params, Connection, Transaction};
use std::cmp::Ordering;

pub(in crate::orchestrator) fn prefix(paths: &[String]) -> String {
    let mut common = String::new();
    for (i, path) in paths.iter().enumerate() {
        let path = path.replace('\\', "/");
        if i == 0 {
            let Some((parent, _)) = path.rsplit_once('/') else {
                break;
            };
            for dir in parent.split('/').take(2) {
                if dir.is_empty()
                    || dir == "."
                    || dir.contains("..")
                    || dir.contains(':')
                    || common.len() + dir.len() + 1 > 256
                {
                    break;
                }
                common.push_str(dir);
                common.push('/');
            }
        } else {
            while !path.starts_with(&common) {
                common.truncate(parent_prefix(&common).len());
            }
        }
        if common.is_empty() {
            break;
        }
    }
    common
}

fn parent_prefix(prefix: &str) -> &str {
    prefix
        .trim_end_matches('/')
        .rsplit_once('/')
        .map_or("", |(dir, _)| &prefix[..=dir.len()])
}

pub(super) fn record(tx: &Transaction<'_>, race: &ScoredRace) -> Result<(), AppError> {
    if race.outcome == "stopped" {
        return Ok(());
    }
    let winner = race
        .entries
        .iter()
        .find(|e| Some(&e.id) == race.winner_entry_id.as_ref());
    let mut insert = tx
        .prepare(
            "INSERT INTO model_race_stats(id,project_id,path_prefix,provider,model_family,effort,
            outcome,score_permille,valid_tests,cost_tokens,race_run_id,race_entry_id,recorded_at)
         VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)
         ON CONFLICT(race_entry_id) DO NOTHING",
        )
        .map_err(db_error)?;
    for e in &race.entries {
        let outcome = if e.gate_state != "passed" {
            "gate_fail"
        } else if winner.is_some_and(|w| w.id == e.id) {
            "win"
        } else if race.outcome == "inconclusive"
            || winner.is_some_and(|w| w.score_permille == e.score_permille)
        {
            "tie"
        } else {
            "loss"
        };
        insert
            .execute(params![
                new_id(),
                race.project_id,
                prefix(&e.paths),
                e.provider,
                e.model_family,
                e.effort,
                outcome,
                e.score_permille,
                e.valid_opponent_tests,
                e.cost_tokens,
                race.run_id,
                e.id,
                race.scored_at
            ])
            .map_err(db_error)?;
    }
    Ok(())
}

pub(in crate::orchestrator) struct FamilyEstimate {
    pub prefix: String,
    pub n: f64,
    pub mean: f64,
    pub lower: f64,
    cost_per_win: f64,
}

impl FamilyEstimate {
    // Equal estimates preserve the resolver's static order.
    pub fn compare(&self, other: &Self) -> Ordering {
        other
            .lower
            .total_cmp(&self.lower)
            .then_with(|| other.mean.total_cmp(&self.mean))
            .then_with(|| self.cost_per_win.total_cmp(&other.cost_per_win))
    }
}

impl crate::storage::Storage {
    #[doc(hidden)]
    pub async fn race_estimate_for_test(
        &self,
        _: arr_kernel_api::TestOnly,
        project: String,
        paths: &[String],
        family: ModelFamilyKey,
        now: i64,
    ) -> Result<(String, u32, u16, u16), AppError> {
        let path = prefix(paths);
        self.read(move |conn| {
            let e = estimate(conn, &project, &path, &family, now)?;
            Ok((
                e.prefix,
                e.n.floor() as u32,
                (e.mean * 1000.).floor() as u16,
                (e.lower * 1000.).floor() as u16,
            ))
        })
        .await
    }
}

pub(in crate::orchestrator) fn estimate(
    conn: &Connection,
    project_id: &str,
    mut prefix: &str,
    key: &ModelFamilyKey,
    now: i64,
) -> Result<FamilyEstimate, AppError> {
    const HALF_LIFE_MS: f64 = 30. * 86_400_000.;
    const Z: f64 = 1.96;
    // Prefixes include descendants. Literal comparison keeps '_' and '%' in paths literal.
    let mut stmt = conn
        .prepare_cached(
            "SELECT recorded_at,outcome,cost_tokens FROM model_race_stats
         WHERE project_id=?1 AND provider=?2 AND model_family=?3
           AND substr(path_prefix,1,length(?4))=?4",
        )
        .map_err(db_error)?;
    loop {
        let mut rows = stmt
            .query(params![project_id, key.provider, key.model_family, prefix])
            .map_err(db_error)?;
        let (mut s, mut n, mut cost, mut wins) = (0., 0., 0., 0.);
        while let Some(row) = rows.next().map_err(db_error)? {
            let at: i64 = row.get(0).map_err(db_error)?;
            let outcome: String = row.get(1).map_err(db_error)?;
            let tokens: Option<i64> = row.get(2).map_err(db_error)?;
            let weight = ((at as f64 - now as f64) / HALF_LIFE_MS).exp2();
            n += weight;
            match outcome.as_str() {
                "win" => {
                    s += weight;
                    wins += weight;
                }
                "tie" => s += weight * 0.5,
                _ => (),
            }
            cost += tokens.map_or(f64::INFINITY, |t| weight * t as f64);
        }
        if n < 3. && !prefix.is_empty() {
            prefix = parent_prefix(prefix);
            continue;
        }
        // Wilson with p = s/n, multiplied through by n for small effective samples.
        let lower = if n == 0. {
            0.
        } else {
            ((s + Z * Z / 2. - Z * (s * (1. - s / n) + Z * Z / 4.).sqrt()) / (n + Z * Z)).max(0.)
        };
        return Ok(FamilyEstimate {
            prefix: prefix.to_owned(),
            n,
            mean: (1. + s) / (2. + n),
            lower,
            cost_per_win: if wins > 0. {
                cost / wins
            } else {
                f64::INFINITY
            },
        });
    }
}
