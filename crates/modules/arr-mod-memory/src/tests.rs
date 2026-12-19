// SPDX-License-Identifier: Apache-2.0
use super::{ActorKind, CandidateDraft, DecisionFacts, MemoryModule, MemoryRules};
use arr_kernel_api::memory::{CandidatePayload::*, InvalidReason::*};

#[test]
fn capture_requires_all_four_conditions() {
    let mut facts = DecisionFacts {
        project_id: "p".into(),
        run_id: "r".into(),
        decision_id: "d".into(),
        actor: ActorKind::User,
        task_card_id: None,
        note: Some("  必须重试  ".into()),
        choice: "stop".into(),
        kind: "step_failure".into(),
    };
    for kind in [
        "verify_failed",
        "harvest_findings",
        "d4_plan_dispute",
        "d4_taskcard_dispute",
        "r3_fuse",
        "step_failure",
        "merge_conflict",
        "contract_drift",
    ] {
        facts.kind = kind.into();
        for choice in [
            "stop",
            "replan",
            "revise_once",
            "retry_step",
            "eject_card",
            "requeue_with_notice",
        ] {
            facts.choice = choice.into();
            assert!(MemoryModule.should_capture(&facts));
            // Neither a schedule's prior consent nor a window-end stop is a user decision.
            assert!(!MemoryModule.should_capture(&DecisionFacts {
                actor: ActorKind::System,
                ..facts.clone()
            }));
        }
    }
    for negative in [
        DecisionFacts {
            actor: ActorKind::System,
            choice: "wait_and_resume".into(),
            kind: "capacity_exhausted".into(),
            ..facts.clone()
        },
        DecisionFacts {
            kind: "race_inconclusive".into(),
            ..facts.clone()
        },
        DecisionFacts {
            choice: "continue".into(),
            ..facts.clone()
        },
        DecisionFacts {
            note: None,
            ..facts.clone()
        },
        DecisionFacts {
            note: Some("  三个字 ".into()),
            ..facts
        },
    ] {
        assert!(!MemoryModule.should_capture(&negative));
    }
}

#[test]
fn validates_bounds_and_markdown() {
    let mut d = CandidateDraft {
        title: "字".repeat(80),
        rationale: "字".repeat(400),
        path_prefix: "".into(),
        payload: SoftRule {
            markdown: "a".repeat(2048),
        },
    };
    let check = |draft: &CandidateDraft| MemoryModule.validate_static(draft);
    assert_eq!(check(&d), Ok(()));
    assert_eq!(
        check(&CandidateDraft {
            title: "a".repeat(81),
            ..d.clone()
        }),
        Err(InvalidTitle)
    );
    assert_eq!(
        check(&CandidateDraft {
            rationale: "a".repeat(401),
            ..d.clone()
        }),
        Err(InvalidRationale)
    );
    for path in ["..", "/tests/", "c:/tmp", "a\\b", "a//b", &"字".repeat(86)] {
        assert_eq!(
            check(&CandidateDraft {
                path_prefix: path.into(),
                ..d.clone()
            }),
            Err(InvalidPathPrefix)
        );
    }
    for text in [
        "[link](foo)",
        "![x](y)",
        "<a>",
        "[id]: somewhere",
        "https://example.org",
        "",
    ] {
        d.payload = SoftRule {
            markdown: text.into(),
        };
        assert_eq!(check(&d), Err(InvalidMarkdown));
    }
    d.payload = SoftRule {
        markdown: "字".repeat(683),
    };
    assert_eq!(check(&d), Err(PayloadTooLarge));
}

#[test]
fn test_locations_and_syntax() {
    let check = |path: &str, language: &str, content: &str| {
        MemoryModule.validate_static(&CandidateDraft {
            title: "t".into(),
            rationale: "r".into(),
            path_prefix: "src/".into(),
            payload: RegressionTest {
                path: path.into(),
                language: language.into(),
                content: content.into(),
            },
        })
    };
    for (path, lang, source) in [
        ("tests/foo.rs", "rust", "fn foo() {}"),
        ("src/foo_test.rs", "rust", "fn bar() {}"),
        ("ui/__tests__/foo.js", "javascript", "let bar = 2;"),
        ("test_case.py", "python", "assert True"),
        ("x.test.ts", "typescript", "let ok:boolean = true;"),
        ("x.test.tsx", "typescript", "const y = <X/>;"),
    ] {
        assert_eq!(check(path, lang, source), Ok(()));
    }
    for path in [
        "src/foo.rs",
        "/tests/x.rs",
        "tests/../x.rs",
        "C:/tests/x.rs",
        ".git/tests/x.rs",
    ] {
        assert_eq!(check(path, "rust", "fn x() {}"), Err(InvalidTestPath));
    }
    assert_eq!(check("tests/x.rs", "rust", "fn bad("), Err(InvalidSyntax));
    assert_eq!(check("tests/x.go", "go", "test"), Err(UnsupportedLanguage));
    assert_eq!(
        check("tests/x.rs", "rust", &"x".repeat(8193)),
        Err(PayloadTooLarge)
    );
}

#[test]
fn only_top_level_yaml_headers() {
    let check = |yaml: &str| {
        MemoryModule.validate_static(&CandidateDraft {
            title: "t".into(),
            rationale: "r".into(),
            path_prefix: "".into(),
            payload: AstGrepRule {
                rule_yaml: yaml.into(),
            },
        })
    };
    assert_eq!(check("id: foo-1\nlanguage: rust\nrule: {}"), Ok(()));
    assert_eq!(check("  id: foo\nlanguage: rust"), Err(InvalidRuleYaml));
    assert_eq!(check("id: Bad\nlanguage: rust"), Err(InvalidRuleId));
    assert_eq!(check("id: ab\nlanguage: rust"), Err(InvalidRuleId));
    assert_eq!(
        check("id: foo\nid: bar\nlanguage: rust"),
        Err(InvalidRuleYaml)
    );
    assert_eq!(check("id: foo\n  language: rust"), Err(InvalidRuleYaml));
    assert_eq!(check("id: foo\nlanguage: go"), Err(UnsupportedLanguage));
    assert_eq!(check(&"x".repeat(4097)), Err(PayloadTooLarge));
}

#[test]
fn compile_golden_and_both_limits() {
    let rule = |i: u64| super::SoftRule {
        rule_id: format!("R-{i:04}"),
        scope: if i == 0 { "src/" } else { "" }.into(),
        markdown: "text".into(),
        hit_count: i / 2,
        last_hit_at: Some(i as i64),
    };
    let mut rules: Vec<_> = (0..3).map(rule).collect();
    let block = MemoryModule.compile(&rules);
    let body="## 仓库规则（经确认的评审批注沉淀）\n违反下列任一规则时，请在评审意见中引用其 ID（如 [R-AB12]）。\n- [R-0001]（作用域 ）text\n- [R-0002]（作用域 ）text\n- [R-0000]（作用域 src/）text\n";
    use sha2::{Digest, Sha256};
    assert_eq!(
        block.text,
        format!(
            "<!-- kordox:rules:begin v1 sha256={} -->\n{body}<!-- kordox:rules:end -->\n",
            hex::encode(Sha256::digest(body))
        )
    );
    rules.reverse();
    assert_eq!(MemoryModule.compile(&rules), block);
    rules.extend((3..42).map(rule));
    assert_eq!(
        MemoryModule.compile(&rules).omitted_rule_ids,
        ["R-0000", "R-0001"]
    );
    for row in &mut rules {
        row.markdown = "a".repeat(2048);
    }
    let capped = MemoryModule.compile(&rules);
    assert!(capped.text.len() <= 8192);
    assert_eq!(capped.omitted_rule_ids.len(), 39);
    assert_eq!(MemoryModule.compile(&rules), capped);
}

#[test]
fn compile_evicts_by_hits_then_recency_before_sorting_for_display() {
    let mut rules: Vec<_> = (0..42)
        .map(|i| super::SoftRule {
            rule_id: format!("R-{i:04}"),
            scope: "src/".into(),
            markdown: "Review.".into(),
            hit_count: 3,
            last_hit_at: None,
        })
        .collect();
    rules[35].hit_count = 1;
    rules[35].last_hit_at = Some(100);
    rules[17].hit_count = 2;
    rules[17].last_hit_at = Some(20);
    rules[6].hit_count = 2;
    rules[6].last_hit_at = Some(30);
    let result = MemoryModule.compile(&rules);
    assert_eq!(result.omitted_rule_ids, ["R-0035", "R-0017"]);
    assert_eq!(
        result.text.lines().filter(|s| s.starts_with("- [")).count(),
        40
    );
    rules.reverse();
    assert_eq!(MemoryModule.compile(&rules), result);
}
