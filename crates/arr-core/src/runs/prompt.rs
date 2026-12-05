use crate::{
    aliases::model::Limits,
    error::{AppError, ErrorCode},
    runner::contract::PromptDelivery,
    storage::repo::turns::TurnRecord,
};

pub(super) struct Prompt {
    pub text: String,
    pub history_ids: Vec<String>,
    pub history_bytes: usize,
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
    delivery: &PromptDelivery,
    completed: impl DoubleEndedIterator<Item = &'a TurnRecord>,
) -> Result<Prompt, AppError> {
    let mut budget = usize::try_from(limits.max_prompt_bytes).unwrap_or(usize::MAX);
    if let PromptDelivery::Arg { max_bytes } = delivery {
        budget = budget.min(*max_bytes);
    }
    let request = request_text(current, refs, suffix);
    if request.len() > budget {
        return Err(AppError::new(
            ErrorCode::PromptTooLarge,
            "Current request exceeds the prompt budget",
        ));
    }
    const HEADER: &str = "[历史对话]\n";
    let allowance = (budget - request.len())
        .saturating_sub(HEADER.len())
        .min(usize::try_from(limits.history_max_bytes).unwrap_or(usize::MAX));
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
        if entry.len() > allowance - history_bytes {
            break;
        }
        history_bytes += entry.len();
        history.push((turn.id.clone(), entry));
    }
    let mut text = String::new();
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
