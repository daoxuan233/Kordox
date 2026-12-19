use crate::{
    aliases::model::Limits,
    error::{AppError, ErrorCode},
    runner::contract::PromptDelivery,
    storage::repo::turns::TurnRecord,
};
use arr_kernel_api::context::{
    incomplete, AssembleRequest, ContextAudience, ContextBudget, ContextMaterial, EntryKind,
};
use arr_types::execution::FILE_PROMPT_HEADER;
use std::path::{Path, PathBuf};

pub(super) struct Prompt {
    pub text: String,
    pub history_ids: Vec<String>,
    pub history_bytes: usize,
}

pub(super) async fn append_contracts(
    path: &Path,
    prompt: &mut String,
    text: &str,
    limit: u64,
) -> Result<(), AppError> {
    prompt.push_str("\n<contract-notices>\n");
    prompt.push_str(text);
    prompt.push_str("\n</contract-notices>\n");
    if prompt.len() as u64 > limit && !prompt.starts_with(FILE_PROMPT_HEADER) {
        prompt.insert_str(0, &format!("{FILE_PROMPT_HEADER}Inline bytes: {limit}\n"));
    }
    tokio::fs::write(path, prompt.as_bytes())
        .await
        .map_err(|_| incomplete())
}

pub(super) fn request_text(current: &str, refs: &[String], suffix: Option<&str>) -> String {
    let mut request = format!("[本轮请求]\n{current}\n[引用文件]\n{}", refs.join("\n"));
    if let Some(suffix) = suffix {
        request.push_str("\n[运行约束]\n");
        request.push_str(suffix);
    }
    request
}

pub(super) fn assemble<'a>(
    current: &str,
    refs: &[String],
    suffix: Option<&str>,
    limits: &Limits,
    _delivery: &PromptDelivery,
    completed: impl DoubleEndedIterator<Item = &'a TurnRecord>,
) -> Result<Prompt, AppError> {
    let budget = usize::try_from(limits.max_prompt_bytes).unwrap_or(usize::MAX);
    let request = request_text(current, refs, suffix);
    if budget == 0 {
        return Err(AppError::new(
            ErrorCode::PromptTooLarge,
            "No inline prompt budget",
        ));
    }
    const HEADER: &str = "[历史对话]\n";
    let allowance = usize::try_from(limits.history_max_bytes).unwrap_or(usize::MAX);
    let mut history = Vec::new();
    let mut history_bytes = 0;
    for turn in completed
        .rev()
        .filter(|t| t.reply_text.is_some())
        .take(limits.history_max_turns as usize)
    {
        let entry = format!(
            "用户：{}\n助手：{}\n",
            turn.user_prompt,
            turn.reply_text.as_deref().unwrap_or_default()
        );
        history_bytes += entry.len();
        history.push((turn.id.clone(), entry));
    }
    let mut text = String::new();
    // Workspace::create materializes the complete source in the private span.
    // Retain every selected turn even when none of it can be inlined.
    let header_len = if history.is_empty() { 0 } else { HEADER.len() };
    let total = request
        .len()
        .saturating_add(header_len)
        .saturating_add(history_bytes);
    if history_bytes > allowance || total > budget {
        text.push_str(FILE_PROMPT_HEADER);
        let inline = if history_bytes > allowance {
            allowance.min(budget)
        } else {
            budget
        };
        text.push_str(&format!("Inline bytes: {inline}\n"));
    }
    let mut history_ids = Vec::new();
    if !history.is_empty() {
        text.push_str(HEADER);
    }
    for (id, entry) in history.into_iter().rev() {
        text.push_str(&entry);
        history_ids.push(id);
    }
    text.push_str(&request);
    Ok(Prompt {
        text,
        history_ids,
        history_bytes,
    })
}

impl super::RunService {
    /// Ordinary chat and write profiles cannot take a managed review checkout.
    /// Their original is already materialized by Workspace::create. Publish the
    /// bundle index next to it, under the same span lifetime, not in the card.
    pub(crate) async fn span_prompt_index(
        exec: &arr_kernel_api::exec::ExecServices,
        source: &Path,
    ) -> Result<Option<PathBuf>, AppError> {
        use tokio::io::AsyncReadExt;
        let mut file = tokio::fs::File::open(source)
            .await
            .map_err(|_| incomplete())?;
        let mut header = [0u8; FILE_PROMPT_HEADER.len()];
        match file.read_exact(&mut header).await {
            Ok(_) if header == FILE_PROMPT_HEADER.as_bytes() => {}
            Ok(_) => return Ok(None),
            Err(error) if error.kind() == std::io::ErrorKind::UnexpectedEof => return Ok(None),
            Err(_) => return Err(incomplete()),
        }
        let Some(assembler) = exec.context_assembler() else {
            // No index to substitute: let the selected transport use the full source.
            return Ok(None);
        };
        let mut bytes = header.to_vec();
        file.read_to_end(&mut bytes)
            .await
            .map_err(|_| incomplete())?;
        let inline = bytes[header.len()..]
            .split(|byte| *byte == b'\n')
            .next()
            .and_then(|line| std::str::from_utf8(line).ok())
            .and_then(|line| line.strip_prefix("Inline bytes: "))
            .and_then(|limit| limit.parse::<usize>().ok())
            .ok_or_else(incomplete)?;
        let source = source.to_owned();
        tokio::task::spawn_blocking(move || {
            use std::io::Write;
            let task = "Read prompt.txt and follow the current request.";
            let request = AssembleRequest {
                budget: ContextBudget {
                    window_tokens: 32_768,
                    delivery_max_bytes: inline,
                    audience: ContextAudience::Executor,
                },
                task: task.into(),
                materials: vec![ContextMaterial {
                    path: "prompt.txt".into(),
                    kind: EntryKind::Prompt,
                    bytes,
                    author: None,
                    conversation: false,
                }],
                base_sha: None,
                rules: None,
            };
            let assembled = match assembler.assemble(request) {
                Ok(result) => result,
                // Even the manifest pointer would not fit: use the original.
                Err(e) if e.code == ErrorCode::PromptTooLarge => return Ok(Some(source)),
                Err(e) => return Err(e),
            };
            let manifest = assembled.bundle.ok_or_else(incomplete)?;
            let entry = manifest
                .entries
                .iter()
                .find(|item| item.path == "prompt.txt")
                .ok_or_else(incomplete)?;
            let index = source.with_file_name("MANIFEST.md");
            let mut output = std::fs::File::create_new(&index).map_err(|_| incomplete())?;
            writeln!(
                output,
                "# Context bundle {}\n\n{task}\n\nFileRef: {} ({} bytes)",
                manifest.bundle_id,
                source.display(),
                entry.size
            )
            .map_err(|_| incomplete())?;
            Ok(Some(index))
        })
        .await
        .map_err(|_| incomplete())?
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn overflow_retains_history_and_current_request_in_order() -> Result<(), AppError> {
        let limits = Limits {
            history_max_bytes: 100,
            max_prompt_bytes: 1024,
            history_max_turns: 2,
            ..Limits::default()
        };
        let turns = [1, 2].map(|seq| TurnRecord {
            id: seq.to_string(),
            session_id: "chat".into(),
            seq,
            user_prompt: format!("request-{seq}"),
            refs: vec![],
            reply_text: Some(format!("{}-reply-{seq}", "x".repeat(128))),
            reply_span_id: None,
            created_at: 0,
        });
        for request in ["short", &"y".repeat(2048)] {
            let prompt = assemble(
                request,
                &[],
                None,
                &limits,
                &PromptDelivery::Stdin { arg_marker: None },
                turns.iter(),
            )?;
            assert_eq!(prompt.history_ids, ["1", "2"]);
            assert!(prompt.text.starts_with(FILE_PROMPT_HEADER));
            assert!(prompt.text.contains("-reply-1\n用户：request-2"));
            assert!(prompt.text.contains("-reply-2\n[本轮请求]"));
            assert!(prompt.text.ends_with(&request_text(request, &[], None)));
        }
        Ok(())
    }
}
