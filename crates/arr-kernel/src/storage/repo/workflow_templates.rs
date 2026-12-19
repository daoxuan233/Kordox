use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::json;

use crate::{
    clock::now_utc_ms,
    error::AppError,
    ids::new_id,
    ipc::dto::{WorkflowSaveTemplate, WorkflowTemplateDocument},
    orchestrator::workflow::{
        builtin_layout_design_template, invalid, validate_workflow_template_for_save,
        WorkflowTemplateSpec, BUILTIN_LAYOUT_DESIGN,
    },
    storage::{db::db_error, Storage},
};

use super::{audit_logs, encode_json, not_found, read_json};

const SELECT: &str = "SELECT id, name, builtin, schema_json, updated_at FROM workflow_templates";

impl Storage {
    pub async fn list_workflow_templates(&self) -> Result<Vec<WorkflowTemplateSpec>, AppError> {
        Ok(self
            .list_workflow_documents()
            .await?
            .into_iter()
            .map(|doc| doc.graph)
            .collect())
    }

    pub async fn list_workflow_documents(&self) -> Result<Vec<WorkflowTemplateDocument>, AppError> {
        self.seed_workflow_templates().await?;
        self.read(|conn| {
            let mut stmt = conn
                .prepare(&format!("{SELECT} ORDER BY builtin DESC, name, id"))
                .map_err(db_error)?;
            let rows = stmt.query_map([], decode).map_err(db_error)?;
            rows.collect::<rusqlite::Result<_>>().map_err(db_error)
        })
        .await
    }

    pub async fn get_workflow_template(
        &self,
        id: &str,
    ) -> Result<Option<WorkflowTemplateSpec>, AppError> {
        Ok(self.get_workflow_document(id).await?.map(|doc| doc.graph))
    }

    pub async fn get_workflow_document(
        &self,
        id: &str,
    ) -> Result<Option<WorkflowTemplateDocument>, AppError> {
        if id == BUILTIN_LAYOUT_DESIGN {
            self.seed_workflow_templates().await?;
        }
        let id = id.to_owned();
        self.read(move |conn| get(conn, &id)).await
    }

    pub async fn save_workflow_template(
        &self,
        template: WorkflowTemplateSpec,
    ) -> Result<WorkflowTemplateSpec, AppError> {
        Ok(self.save_document(template, None).await?.graph)
    }

    pub async fn save_workflow_document(
        &self,
        doc: impl Into<WorkflowSaveTemplate>,
    ) -> Result<WorkflowTemplateDocument, AppError> {
        let doc = doc.into();
        self.save_document(doc.graph, doc.smdp).await
    }

    async fn save_document(
        &self,
        mut template: WorkflowTemplateSpec,
        smdp: Option<arr_types::template::SmdpConfig>,
    ) -> Result<WorkflowTemplateDocument, AppError> {
        if template.builtin || template.id == BUILTIN_LAYOUT_DESIGN {
            return Err(builtin());
        }
        validate_workflow_template_for_save(&template)?;
        self.write(move |conn| {
            let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate).map_err(db_error)?;
            let previous = get(&tx, &template.id)?.map(|doc| doc.smdp).unwrap_or_default();
            let smdp_changed = smdp.as_ref().is_some_and(|next| *next != previous);
            let smdp = smdp.unwrap_or_else(|| previous.clone());
            template.updated_at = now_utc_ms();
            let doc = WorkflowTemplateDocument {graph:template,smdp};
            let template = &doc.graph;
            let changed = tx.execute(
                "INSERT INTO workflow_templates (id, name, builtin, schema_json, updated_at)
                 VALUES (?1, ?2, 0, ?3, ?4)
                 ON CONFLICT(id) DO UPDATE SET name = excluded.name, schema_json = excluded.schema_json,
                     updated_at = excluded.updated_at WHERE workflow_templates.builtin = 0",
                params![template.id, template.name, encode_json(&doc)?, template.updated_at],
            ).map_err(db_error)?;
            if changed == 0 {
                return Err(builtin());
            }
            audit(&tx, "workflow_saved", &template.id, None)?;
            if smdp_changed {
                super::approval_audit::append(&tx, &super::approval_audit::AuditEntry {
                    action:"smdp.config_changed".into(),target_id:template.id.clone(),tier:"t1".into(),
                    actor_kind:"user".into(),channel:"desktop".into(),actor_device_id:None,
                    webauthn_used:false,request_id:None,outcome:"succeeded".into(),occurred_at:template.updated_at,
                    detail:json!({"previous_value":previous,"smdp":doc.smdp}),
                })?;
            }
            tx.commit().map_err(db_error)?;
            Ok(doc)
        }).await
    }

    pub async fn clone_workflow_template(
        &self,
        source_id: &str,
        name: String,
    ) -> Result<WorkflowTemplateSpec, AppError> {
        Ok(self.clone_workflow_document(source_id, name).await?.graph)
    }

    pub async fn clone_workflow_document(
        &self,
        source_id: &str,
        name: String,
    ) -> Result<WorkflowTemplateDocument, AppError> {
        if source_id == BUILTIN_LAYOUT_DESIGN {
            self.seed_workflow_templates().await?;
        }
        let source = source_id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            let mut doc = get(&tx, &source)?.ok_or_else(|| not_found("Workflow template"))?;
            let template = &mut doc.graph;
            template.id = new_id();
            template.name = name.trim().into();
            template.builtin = false;
            template.updated_at = now_utc_ms();
            validate_workflow_template_for_save(template)?;
            let template = &doc.graph;
            tx.execute(
                "INSERT INTO workflow_templates (id, name, builtin, schema_json, updated_at)
                 VALUES (?1, ?2, 0, ?3, ?4)",
                params![
                    template.id,
                    template.name,
                    encode_json(&doc)?,
                    template.updated_at
                ],
            )
            .map_err(db_error)?;
            audit(
                &tx,
                "workflow_cloned",
                &template.id,
                Some(json!({"sourceId": source})),
            )?;
            tx.commit().map_err(db_error)?;
            Ok(doc)
        })
        .await
    }

    pub async fn delete_workflow_template(&self, id: &str) -> Result<(), AppError> {
        if id == BUILTIN_LAYOUT_DESIGN {
            return Err(builtin());
        }
        let id = id.to_owned();
        self.write(move |conn| {
            let tx = conn.transaction().map_err(db_error)?;
            if tx
                .execute(
                    "DELETE FROM workflow_templates WHERE id = ?1 AND builtin = 0",
                    [&id],
                )
                .map_err(db_error)?
                == 0
            {
                let exists = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM workflow_templates WHERE id = ?1 AND builtin = 1)",
                    [&id], |row| row.get::<_, bool>(0),
                ).map_err(db_error)?;
                return Err(if exists {
                    builtin()
                } else {
                    not_found("Workflow template")
                });
            }
            audit(&tx, "workflow_deleted", &id, None)?;
            tx.commit().map_err(db_error)
        })
        .await
    }

    async fn seed_workflow_templates(&self) -> Result<(), AppError> {
        self.write(|conn| {
            let template = builtin_layout_design_template();
            conn.execute(
                "INSERT INTO workflow_templates (id, name, builtin, schema_json, updated_at)
                 VALUES (?1, ?2, 1, ?3, ?4)
                 ON CONFLICT(id) DO UPDATE SET name = excluded.name, builtin = 1,
                   schema_json = excluded.schema_json, updated_at = excluded.updated_at
                 WHERE workflow_templates.builtin = 0",
                params![
                    template.id,
                    template.name,
                    encode_json(&template)?,
                    template.updated_at
                ],
            )
            .map_err(db_error)?;
            Ok(())
        })
        .await
    }
}

pub(super) fn get(
    conn: &Connection,
    id: &str,
) -> Result<Option<WorkflowTemplateDocument>, AppError> {
    conn.query_row(&format!("{SELECT} WHERE id = ?1"), [id], decode)
        .optional()
        .map_err(db_error)
}

fn decode(row: &Row<'_>) -> rusqlite::Result<WorkflowTemplateDocument> {
    let mut doc: WorkflowTemplateDocument = read_json(row, 3)?;
    let template = &mut doc.graph;
    template.id = row.get(0)?;
    template.name = row.get(1)?;
    template.builtin = row.get(2)?;
    template.updated_at = row.get(4)?;
    Ok(doc)
}

fn builtin() -> AppError {
    invalid("Built-in workflow templates are immutable. Clone the template to make changes.")
}

fn audit(
    conn: &Connection,
    action: &str,
    id: &str,
    payload: Option<serde_json::Value>,
) -> Result<(), AppError> {
    audit_logs::insert(
        conn,
        audit_logs::AuditEntry {
            actor: "user".into(),
            action: action.into(),
            subject_type: Some("workflow_template".into()),
            subject_id: Some(id.into()),
            payload,
        },
    )
    .map(|_| ())
}
