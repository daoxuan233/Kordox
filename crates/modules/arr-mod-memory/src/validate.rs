// SPDX-License-Identifier: Apache-2.0
use arr_kernel_api::memory::{
    CandidateDraft, CandidatePayload,
    InvalidReason::{self, *},
};
use tree_sitter::{Language, Parser};

fn relative(path: &str) -> bool {
    !path.contains("..")
        && !path.contains(['\\', ':', '<', '>', '"', '|', '?', '*'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| {
            !part.is_empty()
                && !part.ends_with(['.', ' '])
                && !part.eq_ignore_ascii_case(".git")
                && !part.eq_ignore_ascii_case(".kordox")
        })
}

fn test_path(path: &str) -> bool {
    let (parent, file) = path.rsplit_once('/').unwrap_or(("", path));
    path.len() <= 512
        && relative(path)
        && (parent
            .split('/')
            .any(|p| matches!(p, "tests" | "__tests__"))
            || file
                .rsplit_once('.')
                .is_some_and(|(stem, ext)| stem.ends_with("_test") && !ext.is_empty())
            || (file.starts_with("test_") && file.ends_with(".py"))
            || file.ends_with(".test.ts")
            || file.ends_with(".test.tsx"))
}

fn grammar(language: &str, path: &str) -> Result<Language, InvalidReason> {
    Ok(match language.to_ascii_lowercase().as_str() {
        "rust" => tree_sitter_rust::LANGUAGE,
        "python" => tree_sitter_python::LANGUAGE,
        "javascript" => tree_sitter_javascript::LANGUAGE,
        "typescript" if path.ends_with(".tsx") => tree_sitter_typescript::LANGUAGE_TSX,
        "typescript" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT,
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX,
        _ => return Err(UnsupportedLanguage),
    }
    .into())
}

// Deliberately not a YAML parser. Only the host's sandboxed dry run can accept the rule.
fn header<'a>(yaml: &'a str, key: &str) -> Result<&'a str, InvalidReason> {
    let mut values = yaml.lines().filter_map(|line| line.strip_prefix(key));
    let value = values.next().ok_or(InvalidRuleYaml)?.trim();
    if values.next().is_some() {
        return Err(InvalidRuleYaml);
    }
    Ok(value)
}

fn plain(markdown: &str) -> bool {
    let lower = markdown.to_ascii_lowercase();
    !markdown.trim().is_empty()
        && !markdown.contains(['<', '\0'])
        && !["](", "][", "]:", "![", "://", "mailto:", "www."]
            .iter()
            .any(|s| lower.contains(s))
}

pub(super) fn check(draft: &CandidateDraft) -> Result<(), InvalidReason> {
    if draft.title.trim().is_empty()
        || draft.title.contains('\0')
        || draft.title.chars().count() > 80
    {
        return Err(InvalidTitle);
    }
    if draft.rationale.trim().is_empty()
        || draft.rationale.contains('\0')
        || draft.rationale.chars().count() > 400
    {
        return Err(InvalidRationale);
    }
    let prefix = &draft.path_prefix;
    if prefix.len() > 256
        || (!prefix.is_empty() && !relative(prefix.strip_suffix('/').unwrap_or(prefix)))
    {
        return Err(InvalidPathPrefix);
    }
    match &draft.payload {
        CandidatePayload::RegressionTest {
            path,
            language,
            content,
        } => {
            if content.len() > 8192 {
                return Err(PayloadTooLarge);
            }
            if !test_path(path) {
                return Err(InvalidTestPath);
            }
            let mut parser = Parser::new();
            parser
                .set_language(&grammar(language, path)?)
                .map_err(|_| UnsupportedLanguage)?;
            if content.trim().is_empty()
                || content.contains('\0')
                || parser
                    .parse(content, None)
                    .is_none_or(|tree| tree.root_node().has_error())
            {
                return Err(InvalidSyntax);
            }
        }
        CandidatePayload::AstGrepRule { rule_yaml } => {
            if rule_yaml.len() > 4096 {
                return Err(PayloadTooLarge);
            }
            let id = header(rule_yaml, "id:")?;
            if !(3..=64).contains(&id.len())
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
            {
                return Err(InvalidRuleId);
            }
            grammar(header(rule_yaml, "language:")?, "")?;
        }
        CandidatePayload::SoftRule { markdown } => {
            if markdown.len() > 2048 {
                return Err(PayloadTooLarge);
            }
            if !plain(markdown) {
                return Err(InvalidMarkdown);
            }
        }
    }
    Ok(())
}
