use std::{
    collections::BTreeSet,
    io::{self, Read},
    path::{Component, Path, PathBuf},
};

use arr_kernel_api::{
    context::{
        incomplete, AssembleRequest, AssembledContext, BundleInput, ContextAssembler,
        ContextAudience, ContextBundleProvider, ContextSource, DegradationLevel, EntryKind,
        RuleScope,
    },
    AppError, ErrorCode,
};

use crate::{
    bundle::{io_error, BundleStore},
    secure_fs::Dir,
};

const RULE_BYTES: usize = 32 * 1024;
const LOG_BYTES: usize = 16 * 1024;
const HEAD_TAIL_BYTES: usize = 4096;
const OMITTED: &str = "\n[... omitted ...]\n";
const REFERENCE_BYTES: usize = "\n\nFull context: .kordox/ctx/".len() + 64 + "/MANIFEST.md\n".len();

impl ContextAssembler for BundleStore {
    fn assemble(&self, request: AssembleRequest) -> Result<AssembledContext, AppError> {
        let max = request.budget.inline_bytes();
        let mut task = request.task;
        let mut materials = request.materials;
        if let Some(scope) = &request.rules {
            let rules = discover_rules(scope)?;
            if !rules.is_empty() {
                materials.insert(
                    0,
                    arr_kernel_api::context::ContextMaterial {
                        path: "rules.md".into(),
                        kind: EntryKind::Doc,
                        bytes: rules.into_bytes(),
                        author: None,
                        conversation: false,
                    },
                );
            }
        }
        if request.budget.audience == ContextAudience::ReviewerSanitized {
            let authors: BTreeSet<_> = materials
                .iter()
                .filter_map(|item| item.author.clone())
                .filter(|author| !author.trim().is_empty())
                .collect();
            let mut authors: Vec<_> = authors.into_iter().collect();
            authors.sort_by_key(|author| std::cmp::Reverse(author.len()));
            task = sanitize(&task, &authors);
            materials.retain(|item| !item.conversation);
            for item in &mut materials {
                // Git hunks are evidence, not provenance or conversation. In
                // particular, a source line resembling an author header stays.
                if item.kind == EntryKind::Diff {
                    continue;
                }
                if let Ok(text) = std::str::from_utf8(&item.bytes) {
                    item.bytes = sanitize(text, &authors).into_bytes();
                } else {
                    item.bytes.clear();
                }
                for author in &authors {
                    item.path = item.path.replace(author, "[author]");
                }
            }
        }
        materials.retain(|item| !item.bytes.is_empty());
        let full_bytes = materials.iter().fold(task.len(), |n, item| {
            n.saturating_add(heading(&item.path).len())
                .saturating_add(item.bytes.len())
        });
        let bundle_needed = full_bytes > max
            || materials.iter().any(|item| {
                (item.kind == EntryKind::Log && item.bytes.len() > LOG_BYTES)
                    || inline_text(&item.bytes).is_none()
            });
        let limit = max
            .checked_sub(if bundle_needed { REFERENCE_BYTES } else { 0 })
            .filter(|limit| task.len() <= *limit)
            .ok_or_else(|| {
                AppError::new(
                    ErrorCode::PromptTooLarge,
                    "Task and context reference exceed the inline budget",
                )
            })?;
        let mut inline = task.clone();
        let mut levels = Vec::new();
        let mut entries = Vec::new();
        for item in materials {
            let title = heading(&item.path);
            let available = limit
                .saturating_sub(inline.len())
                .saturating_sub(title.len());
            let available = if item.kind == EntryKind::Log {
                available.min(LOG_BYTES)
            } else {
                available
            };
            let (level, text) = match inline_text(&item.bytes) {
                Some(text) if text.len() <= available => (DegradationLevel::Full, text.to_owned()),
                Some(text)
                    if item.kind != EntryKind::Log
                        && available >= HEAD_TAIL_BYTES
                        && text.len() <= 8 * HEAD_TAIL_BYTES =>
                {
                    (DegradationLevel::HeadTail, head_tail(text))
                }
                Some(text) => {
                    let summary = match item.kind {
                        EntryKind::Diff => diff_summary(text, available),
                        EntryKind::Log => log_summary(text, available),
                        _ => None,
                    };
                    summary.map_or_else(
                        || (DegradationLevel::Materialize, String::new()),
                        |summary| (DegradationLevel::Summarize, summary),
                    )
                }
                None => (DegradationLevel::Materialize, String::new()),
            };
            if !text.is_empty() {
                inline.push_str(&title);
                inline.push_str(&text);
            }
            if level != DegradationLevel::Full {
                entries.push(BundleInput {
                    path: item.path.clone(),
                    kind: item.kind,
                    source: ContextSource::Bytes(item.bytes),
                });
            }
            levels.push((item.path, level));
        }
        let bundle = if entries.is_empty() {
            None
        } else {
            entries.push(BundleInput {
                path: "TASK.md".into(),
                kind: EntryKind::Prompt,
                source: ContextSource::Bytes(task.into_bytes()),
            });
            let manifest = self.build(request.base_sha, entries)?;
            inline.push_str(&format!(
                "\n\nFull context: .kordox/ctx/{}/MANIFEST.md\n",
                manifest.bundle_id
            ));
            Some(manifest)
        };
        Ok(AssembledContext {
            inline,
            levels,
            bundle,
        })
    }
}

fn inline_text(bytes: &[u8]) -> Option<&str> {
    if bytes.contains(&0) {
        return None;
    }
    std::str::from_utf8(bytes).ok()
}

fn heading(path: &str) -> String {
    format!("\n\n## {path}\n")
}

fn head_tail(text: &str) -> String {
    let half = (HEAD_TAIL_BYTES - OMITTED.len()) / 2;
    let head = text.floor_char_boundary(half);
    let tail = text.ceil_char_boundary(text.len() - half);
    format!("{}{OMITTED}{}", &text[..head], &text[tail..])
}

fn diff_summary(text: &str, budget: usize) -> Option<String> {
    let mut headers = String::new();
    let (mut added, mut removed, mut files, mut hunks) = (0, 0, 0, 0);
    let mut in_hunk = false;
    let mut overflow = false;
    for line in text.lines() {
        if line.starts_with("diff --git ") {
            files += 1;
            in_hunk = false;
        } else if line.starts_with("@@ ") {
            hunks += 1;
            in_hunk = true;
        } else {
            if in_hunk {
                added += usize::from(line.starts_with('+'));
                removed += usize::from(line.starts_with('-'));
            }
            continue;
        }
        if headers.len().saturating_add(line.len()) < budget {
            headers.push_str(line);
            headers.push('\n');
        } else {
            overflow = true;
        }
    }
    if files == 0 || overflow {
        return None;
    }
    let summary = format!("{files} files, {hunks} hunks, +{added} -{removed}\n{headers}");
    (summary.len() <= budget).then_some(summary)
}

fn log_summary(text: &str, budget: usize) -> Option<String> {
    let clean = strip_ansi(text);
    let lines: Vec<_> = clean.lines().collect();
    let mut selected: BTreeSet<_> = (0..lines.len().min(40))
        .chain(lines.len().saturating_sub(160)..lines.len())
        .collect();
    for (index, _) in lines
        .iter()
        .enumerate()
        .filter(|(_, line)| {
            let line = line.trim_start();
            [
                "error[E",
                "-->",
                "panicked at",
                "error TS",
                "\u{25cf}",
                "FAIL",
                "E   ",
            ]
            .iter()
            .any(|feature| line.contains(feature))
        })
        .take(60)
    {
        selected.extend(index.saturating_sub(3)..(index + 4).min(lines.len()));
    }
    let mut last = None;
    let mut output = String::new();
    let gaps = selected
        .iter()
        .zip(selected.iter().skip(1))
        .filter(|(left, right)| **left + 1 != **right)
        .count();
    let content = budget.checked_sub(gaps * OMITTED.len() + selected.len())?;
    let line_cap = content / selected.len().max(1);
    if line_cap < 16 {
        return None;
    }
    for index in selected {
        if last.is_some_and(|last| last + 1 != index) {
            output.push_str(OMITTED);
        }
        let line = lines[index];
        if line.len() > line_cap {
            output.push_str(&line[..line.floor_char_boundary(line_cap - 3)]);
            output.push_str("...");
        } else {
            output.push_str(line);
        }
        output.push('\n');
        last = Some(index);
    }
    (!output.is_empty()).then_some(output)
}

fn strip_ansi(text: &str) -> String {
    let mut text = text.chars().peekable();
    let mut clean = String::new();
    while let Some(ch) = text.next() {
        if ch != '\u{1b}' {
            clean.push(ch);
            continue;
        }
        match text.next() {
            Some('[') => {
                for ch in text.by_ref() {
                    if ('@'..='~').contains(&ch) {
                        break;
                    }
                }
            }
            Some(']' | 'P' | '^' | '_') => {
                while let Some(ch) = text.next() {
                    if ch == '\u{7}' || (ch == '\u{1b}' && text.next_if_eq(&'\\').is_some()) {
                        break;
                    }
                }
            }
            _ => (),
        }
    }
    clean
}

fn sanitize(text: &str, authors: &[String]) -> String {
    let mut clean: String = text
        .split_inclusive('\n')
        .filter(|line| {
            let line = line.trim_start().to_ascii_lowercase();
            ![
                "author:",
                "committer:",
                "co-authored-by:",
                "signed-off-by:",
                "from:",
            ]
            .iter()
            .any(|header| line.starts_with(header))
        })
        .collect();
    for author in authors {
        clean = clean.replace(author, "[author]");
    }
    clean
}

fn discover_rules(scope: &RuleScope) -> Result<String, AppError> {
    let mut directories = vec![(
        PathBuf::new(),
        Dir::open(&scope.worktree, false).map_err(io_error)?,
    )];
    for component in scope.directory.components() {
        let Component::Normal(part) = component else {
            return Err(incomplete());
        };
        let (relative, parent) = directories.last().ok_or_else(incomplete)?;
        match parent.child(part, false) {
            Ok(dir) => directories.push((relative.join(part), dir)),
            // A task can target a new path. Inherit from its nearest existing ancestor.
            Err(error) if error.kind() == io::ErrorKind::NotFound => break,
            Err(error) => return Err(io_error(error)),
        }
    }
    let mut rules = String::new();
    for (relative, dir) in directories.into_iter().rev() {
        if !scope.reads_agents_md_verified {
            append_rule(&dir, &relative, "AGENTS.md", &mut rules)?;
        }
        append_rule(&dir, &relative, "CLAUDE.md", &mut rules)?;
        match dir.descend(Path::new(".kordox/rules"), false) {
            Ok(dir) => {
                let mut names = dir.names().map_err(io_error)?;
                names.sort_unstable();
                for name in names {
                    if let Some(name) = name.to_str().filter(|name| name.ends_with(".md")) {
                        append_rule(&dir, &relative.join(".kordox/rules"), name, &mut rules)?;
                    }
                }
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => (),
            Err(error) => return Err(io_error(error)),
        }
        if rules.len() == RULE_BYTES {
            break;
        }
    }
    Ok(rules)
}

fn append_rule(dir: &Dir, relative: &Path, name: &str, out: &mut String) -> Result<(), AppError> {
    let title = heading(&relative.join(name).to_string_lossy().replace('\\', "/"));
    let available = RULE_BYTES
        .saturating_sub(out.len())
        .saturating_sub(title.len());
    if available == 0 {
        return Ok(());
    }
    let file = match dir.open_file(name, false) {
        Ok(file) => file,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(io_error(error)),
    };
    let mut bytes = Vec::new();
    file.take(available as u64)
        .read_to_end(&mut bytes)
        .map_err(io_error)?;
    let text = String::from_utf8_lossy(&bytes);
    out.push_str(&title);
    out.push_str(&text[..text.floor_char_boundary(available.min(text.len()))]);
    Ok(())
}
