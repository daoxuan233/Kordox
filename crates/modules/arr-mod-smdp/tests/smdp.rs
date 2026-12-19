#![forbid(unsafe_code)]
use arr_kernel_api::{
    hook::{HookData, ReviewEvidence},
    HookCtx, HookOutcome, KernelModule,
};
use arr_mod_smdp::SmdpModule;
use arr_types::{
    template::{SmdpConfig, SmdpLayer, SmdpMode},
    ModelFamilyKey,
};

fn amend(ctx: HookCtx<'_>) -> HookData {
    let HookOutcome::Amend(data) = SmdpModule::amend(ctx) else {
        panic!("expected amendment")
    };
    data
}

#[test]
fn auto_scores_distinct_families_and_actual_review_pairs() {
    let a = ModelFamilyKey {
        provider: "one".into(),
        model_family: "small".into(),
    };
    let b = ModelFamilyKey {
        provider: "two".into(),
        ..a.clone()
    };
    let score = |seats: &[_], pairs: &[_], mode| {
        amend(HookCtx::ScoreSeats {
            run_id: "r",
            candidates: seats,
            review_pairs: pairs,
            config: &SmdpConfig {
                mode,
                ..Default::default()
            },
        })
    };
    let one = score(&[a.clone(), a.clone()], &[], SmdpMode::Auto);
    assert_eq!(one["familyCount"], 1);
    assert_eq!(one["layers"][4], "L4");
    let seats = [a.clone(), b.clone()];
    assert_eq!(
        score(&seats, &[(a.clone(), b)], SmdpMode::Auto)["layers"],
        HookData::Array(vec![])
    );
    let pairs = [(a.clone(), a)];
    assert_eq!(score(&seats, &pairs, SmdpMode::Auto)["layers"][0], "L0");
    assert_eq!(
        score(&seats, &pairs, SmdpMode::Off)["layers"],
        HookData::Array(vec![])
    );
    assert_eq!(
        score(&seats, &pairs, SmdpMode::Lightweight)["layers"][1],
        "L2"
    );
    assert!(SmdpModule.manifest().requires.is_empty());
}

#[test]
fn prereg_is_blind_and_schema_is_only_requested_for_review() {
    for prereg in [false, true] {
        let result = amend(HookCtx::BeforeReviewPrompt {
            run_id: "r",
            prompt: "Seat Alpha used MODEL-B session-123",
            identities: &["seat alpha".into(), "model-b".into(), "session-123".into()],
            prereg,
            structured: true,
            layers: &[SmdpLayer::L0, SmdpLayer::L1, SmdpLayer::L2, SmdpLayer::L3],
        });
        let text = result["task"].as_str().unwrap_or_default();
        for secret in ["Alpha", "MODEL-B", "session-123", "--resume"] {
            assert!(!text.contains(secret));
        }
        assert_eq!(text.contains("至少 3"), prereg);
        assert_eq!(text.contains("JSON Schema"), !prereg);
        assert_eq!(text.contains("diff 原文未脱敏"), !prereg);
    }
}

#[test]
fn short_identities_match_whole_words_only() {
    let result = amend(HookCtx::BeforeReviewPrompt {
        run_id: "r",
        prompt: "A AI: maintain src/a_file.rs",
        identities: &["a".into(), "ai".into()],
        prereg: false,
        structured: false,
        layers: &[SmdpLayer::L0],
    });
    assert!(result["task"]
        .as_str()
        .unwrap_or_default()
        .starts_with("[redacted] [redacted]: maintain src/a_file.rs"));
}

#[test]
fn ledger_is_advisory_and_cannot_change_a_verdict() {
    for (kind, lines, verified, expected) in [
        ("code", &[0][..], false, 0),
        ("code", &[4], false, 1),
        ("command", &[], false, 0),
        ("command", &[], true, 1),
    ] {
        let data = amend(HookCtx::OnReviewVerdict {
            run_id: "run",
            verdict: "blocking",
            evidence: ReviewEvidence {
                kind,
                file: "src/lib.rs",
                lines,
                evidence_ref: "check",
                verified_command: verified,
                repro_passed: Some(true),
            },
        });
        assert_eq!(data["weight"], expected);
        assert_eq!(data["reproPassed"], true);
        assert!(data.get("verdict").is_none());
    }
}
