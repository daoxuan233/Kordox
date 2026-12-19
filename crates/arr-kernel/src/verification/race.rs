//! Run only the trusted target-HEAD check, never a profile supplied by a seat.
//! The check emits JUnit on stdout; file/classname or suite name identifies the author.
use std::{collections::BTreeMap, time::Duration};

use arr_kernel_api::{
    verify::{VerifyCheckStatus as Status, VerifyError, VerifyInvocation, VerifyMode},
    AppError, ErrorCode,
};
use arr_types::{environment::EnvStrip, types::TranscriptStream};
use quick_xml::{events::Event, Reader, XmlVersion};
use tokio::sync::watch;

use super::{execute::verification_env, freeze, VERIFIER_NEEDS};
use crate::{runs::RunService, sandbox::VerificationSource, storage::Storage};

pub(crate) struct HarvestRef<'a> {
    pub sha: &'a str,
    pub author: &'a str,
    pub tests_dir: &'a str,
    pub rejected: bool,
}

pub(crate) struct OverlaySource {
    pub author: String,
    pub directory: String,
    pub files: BTreeMap<String, Vec<u8>>,
    pub digest: String,
    pub rejection: Option<AppError>,
}

#[derive(Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Debug)]
pub(crate) enum Verdict {
    Pass,
    Fail,
    Error,
}

type Case = (String, String, String);
pub(crate) type Cases = BTreeMap<Case, Verdict>;
pub(crate) type Results = Vec<Vec<[Option<Cases>; 2]>>;

fn author_of<'a>(
    file: &str,
    class: &str,
    suite: &str,
    authors: &[&'a OverlaySource],
) -> Option<&'a str> {
    let file = file.replace('\\', "/");
    for field in [&file[..], class, suite] {
        // A filename or class token must not override an unambiguous author path.
        let mut directories = authors.iter().filter(|a| {
            field.starts_with(&format!("{}/", a.directory))
                || field.contains(&format!("/{}/", a.directory))
        });
        if let Some(found) = directories.next() {
            return directories.next().is_none().then_some(&found.author);
        }
        if let Some((prefix, _)) = field.trim_start_matches("./").split_once('/') {
            if let Some(found) = authors.iter().find(|a| a.author == prefix) {
                return Some(&found.author);
            }
        }
        let mut matches = authors
            .iter()
            .filter(|a| field.split(['.', '/', ':']).any(|s| s == a.author) || field == a.author);
        if let Some(found) = matches.next() {
            return matches.next().is_none().then_some(&found.author);
        }
    }
    match authors {
        [only] => Some(&only.author),
        _ => None,
    }
}

// No partial credit for a truncated document, duplicate case key, ambiguous
// author, DTD or unknown entity. No test output is persisted in the event.
fn junit(bytes: &[u8], authors: &[&OverlaySource]) -> Option<BTreeMap<String, Cases>> {
    let text = std::str::from_utf8(bytes).ok()?;
    if text
        .chars()
        .any(|c| c < ' ' && !matches!(c, '\n' | '\r' | '\t'))
    {
        return None;
    }
    let mut xml = Reader::from_str(text);
    xml.config_mut().expand_empty_elements = true;
    xml.config_mut().check_comments = true;
    let mut root = false;
    let mut stack: Vec<(String, String)> = vec![];
    let mut case = None;
    let mut results = BTreeMap::<String, Cases>::new();
    let mut declaration = false;
    loop {
        match xml.read_event().ok()? {
            Event::Decl(d) if !root && !declaration => {
                d.version().ok()?;
                declaration = true;
            }
            Event::Start(e) => {
                if stack.len() >= 64 {
                    return None;
                }
                let tag = e.name().as_ref().to_owned();
                if stack.is_empty() {
                    if root || !matches!(tag.as_str(), "testsuites" | "testsuite") {
                        return None;
                    }
                    root = true;
                }
                let mut name = String::new();
                let mut file = String::new();
                let mut class = String::new();
                for attr in e.attributes() {
                    let attr = attr.ok()?;
                    let val = attr.normalized_value(XmlVersion::Implicit1_0).ok()?;
                    match attr.key.as_ref() {
                        "name" => name = val.into_owned(),
                        "file" => file = val.into_owned(),
                        "classname" => class = val.into_owned(),
                        _ => {}
                    }
                }
                match tag.as_str() {
                    "testcase" => {
                        let (parent, suite) = stack.last()?;
                        if case.is_some() || parent != "testsuite" || name.is_empty() {
                            return None;
                        }
                        let author = author_of(&file, &class, suite, authors)?;
                        case = Some((
                            author.to_owned(),
                            (file, class, name.clone()),
                            Verdict::Pass,
                        ));
                    }
                    "error" | "failure" | "skipped" => {
                        let (_, _, verdict) = case.as_mut()?;
                        *verdict = (*verdict).max(if tag == "failure" {
                            Verdict::Fail
                        } else {
                            Verdict::Error
                        });
                    }
                    _ => {}
                }
                stack.push((tag, name));
            }
            Event::End(_) => {
                if stack.pop()?.0 == "testcase" {
                    let (author, key, status) = case.take()?;
                    if results
                        .entry(author)
                        .or_default()
                        .insert(key, status)
                        .is_some()
                    {
                        return None;
                    }
                }
            }
            Event::Text(t) if !stack.is_empty() || t.trim().is_empty() => {}
            Event::CData(_) if !stack.is_empty() => {}
            Event::GeneralRef(r) if !stack.is_empty() => {
                if r.resolve_char_ref().ok()?.is_none()
                    && !matches!(r.as_ref(), "amp" | "quot" | "apos" | "lt" | "gt")
                {
                    return None;
                }
            }
            Event::Comment(_) | Event::PI(_) => {}
            Event::Eof if root && stack.is_empty() => return Some(results),
            _ => return None,
        }
    }
}

pub(crate) struct Suite<'a> {
    pub db: &'a Storage,
    pub runs: &'a RunService,
    pub project: &'a str,
    pub path: &'a str,
    pub head: &'a str,
    pub check_id: &'a str,
    pub tests_dir: &'a str,
}

impl Suite<'_> {
    pub(crate) async fn execute(
        &self,
        seats: &[(&str, OverlaySource)],
        mut cancel: watch::Receiver<bool>,
    ) -> Result<Results, AppError> {
        let runs = self.runs;
        let process = runs.verifier_process()?;
        let mut tree = VerificationSource::race_checkout(runs, self.path).await?;
        let baseline = tree.baseline(self.head).await?;
        let unavailable = || {
            AppError::new(
                ErrorCode::GuardForbidden,
                "Race requires an approved target check",
            )
        };
        let (snapshot, profile) = freeze(self.db, runs, self.project, baseline)
            .await?
            .ok_or_else(unavailable)?;
        if snapshot.trusted_at.is_none()
            || snapshot.source
                != crate::storage::repo::verify_profiles::VerifyProfileSource::RepoFile
            || profile.defaults.mode == VerifyMode::Skip
        {
            return Err(unavailable());
        }
        let provider = runs.verifier.as_ref().ok_or_else(unavailable)?;
        let (_, needs) = provider.parse(&snapshot.config_toml)?;
        let check = profile
            .checks
            .iter()
            .find(|c| c.id == self.check_id)
            .ok_or_else(unavailable)?;
        let timeout = Duration::from_secs(
            check
                .timeout_secs
                .unwrap_or(profile.defaults.timeout_secs)
                .into(),
        );
        let mut env = verification_env(
            &EnvStrip::default().effective(),
            &profile.defaults.env_passthrough,
        );
        env.set.extend(runs.verification_git_env(false)?);

        // [author][implementation][repeat]; None is an unusable document.
        let mut results = vec![vec![[None, None]; seats.len()]; seats.len()];
        for (x, (sha, own)) in seats.iter().enumerate() {
            for own_only in [true, false] {
                let authors: Vec<_> = seats
                    .iter()
                    .enumerate()
                    .filter(|(y, (_, tests))| (*y == x) == own_only && !tests.files.is_empty())
                    .map(|(_, (_, tests))| tests)
                    .collect();
                if authors.is_empty() {
                    continue;
                }
                for repeat in [0, 1] {
                    let worktree = tree
                        .overlay_checkout(
                            HarvestRef {
                                sha,
                                author: &own.author,
                                tests_dir: self.tests_dir,
                                rejected: own.rejection.is_some(),
                            },
                            &authors,
                        )
                        .await?;
                    if *cancel.borrow() {
                        tree.check_finished();
                        return Err(super::invalid("Race verification cancelled"));
                    }
                    let mut output = Some(Vec::new());
                    let request = VerifyInvocation {
                        check,
                        worktree,
                        env: env.clone(),
                        timeout,
                        cancel: &mut cancel,
                    };
                    let outcome = VERIFIER_NEEDS
                        .scope(
                            needs.clone(),
                            provider.run_check_with_cleanup(process, request, &mut |line| {
                                if let (TranscriptStream::Stdout, Some(buf)) =
                                    (line.stream, &mut output)
                                {
                                    if buf.len().saturating_add(line.bytes.len()) > 8 * 1024 * 1024
                                    {
                                        output = None;
                                    } else {
                                        buf.extend_from_slice(&line.bytes);
                                    }
                                }
                                Ok(())
                            }),
                        )
                        .await;
                    if let Err(VerifyError::Cleanup(error)) = outcome {
                        return Err(error);
                    }
                    tree.check_finished();
                    if matches!(outcome, Err(VerifyError::Cancelled)) {
                        return Err(super::invalid("Race verification cancelled"));
                    }
                    if outcome.is_ok_and(|o| matches!(o.status, Status::Passed | Status::Failed)) {
                        if let Some(mut document) =
                            output.as_deref().and_then(|out| junit(out, &authors))
                        {
                            for (y, (_, tests)) in seats.iter().enumerate() {
                                if let Some(cases) = document.remove(&tests.author) {
                                    results[y][x][repeat] = Some(cases);
                                }
                            }
                        }
                    }
                }
            }
        }
        Ok(results)
    }
}
