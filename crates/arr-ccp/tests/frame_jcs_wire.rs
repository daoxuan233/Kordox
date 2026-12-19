use arr_ccp::{
    digest::confirm_gate_digest,
    kdf::{mailbox_auth_key, role_proof, Role},
};
use arr_ccp::{error::*, frame::*, jcs::canonical_json, wire::*};
use ring::digest::{digest, SHA256};
use serde_json::{from_value, json, to_value, Value};

#[test]
fn relay_frame_and_role_proof_vectors() {
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/frame-v1.json");
    let spec: Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(spec["schema"], "kordox.ccp-frame/1");
    let frames = spec["frames"].as_array().unwrap();
    assert!(!frames.is_empty());
    for c in frames {
        let raw = if let Some(s) = c["hex"].as_str() {
            hex::decode(s).unwrap()
        } else {
            let mut raw = hex::decode(c["prefix_hex"].as_str().unwrap()).unwrap();
            let [fill]: [u8; 1] = hex::decode(c["fill_hex"].as_str().unwrap())
                .unwrap()
                .try_into()
                .unwrap();
            raw.resize(c["len"].as_u64().unwrap().try_into().unwrap(), fill);
            raw
        };
        if c["valid"].as_bool().unwrap() {
            let (kind, body) = decode(&raw).unwrap();
            let name = match kind {
                FrameKind::NoiseHandshake => "noise_handshake",
                FrameKind::NoiseTransport => "noise_transport",
                FrameKind::Close => "close",
            };
            assert_eq!(c["kind"], name);
            assert_eq!(encode(kind, body).unwrap(), raw);
        } else {
            assert_eq!(
                format!("{:?}", decode(&raw).unwrap_err()),
                c["error"],
                "{}",
                c["name"]
            );
        }
    }
    let cases = spec["role_proof"].as_array().unwrap();
    assert!(!cases.is_empty());
    for c in cases {
        let hash = hex::decode(c["h_pair_hex"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let mailbox = mailbox_auth_key(&hash);
        assert_eq!(hex::encode(mailbox), c["mailbox_auth_hex"]);
        let role = match c["role"].as_str().unwrap() {
            "gw" => Role::Gateway,
            "dev" => Role::Device,
            s => panic!("unknown role {s}"),
        };
        assert_eq!(
            hex::encode(role_proof(&mailbox, role, c["minute"].as_u64().unwrap())),
            c["role_proof_hex"]
        );
    }
}

fn request(method: &str, params: Value) -> JsonRpcRequest {
    from_value(json!({"jsonrpc":"2.0","method":method,"id":"one","params":params})).unwrap()
}

fn params<P: MethodParams>(fields: Value) -> Result<P, i32> {
    request(P::NAME, fields).into_params()
}

fn auth() -> Value {
    json!({"requestId":"one","ts":0,"sig":"example"})
}

#[test]
fn frame_header_and_transport_boundaries() {
    assert_eq!(decode(&[]), Err(FrameError::Empty));
    assert_eq!(decode(&[1]), Err(FrameError::Short));
    assert_eq!(decode(&[2, 0x30]), Err(FrameError::BadVersion));
    assert_eq!(decode(&[1, 0xff]), Err(FrameError::UnknownKind));
    for (tag, kind) in [
        (0x10, FrameKind::NoiseHandshake),
        (0x20, FrameKind::NoiseTransport),
        (0x30, FrameKind::Close),
    ] {
        assert_eq!(encode(kind, &[]).unwrap(), [1, tag]);
        for size in [0, 1, 65_533] {
            let body = vec![9; size];
            let raw = encode(kind, &body).unwrap();
            assert_eq!(raw.len(), size + 2);
            assert_eq!(decode(&raw), Ok((kind, body.as_slice())));
        }
        assert_eq!(encode(kind, &vec![0; 65_534]), Err(FrameError::TooLarge));
        assert_eq!(decode(&vec![1; 65_536]), Err(FrameError::TooLarge));
    }
}

fn vectors() -> Vec<Value> {
    serde_json::from_str(include_str!("../vectors/jcs.json")).unwrap()
}

fn vector_input(case: &Value) -> Value {
    match (case.get("input"), case.get("input_text")) {
        (Some(input), None) => input.clone(),
        (None, Some(Value::String(text))) => serde_json::from_str(text).unwrap(),
        _ => panic!("expected exactly one input in {}", case["name"]),
    }
}

#[test]
fn canonical_vectors_and_root_confirm_digest() {
    let cases = vectors();
    let golden = cases
        .iter()
        .find(|case| case["name"] == "confirm-gate-golden")
        .unwrap();
    let input = json!({"payload":{"\u{e000}":null,"\u{10000}":[1e30,1e-7,1e-6,-0.0]},
                       "reason":"remote_redispatch","tier":"t2"});
    assert_eq!(golden["input"], input);
    let message = format!(
        "kordox.confirm_gate.v1\x1f{}",
        canonical_json(&input).unwrap()
    );
    assert_eq!(message, golden["encoded"]);
    assert_eq!(
        hex::encode(confirm_gate_digest("remote_redispatch", "t2", &input["payload"]).unwrap()),
        golden["sha256_hex"]
    );
    assert_eq!(
        hex::encode(digest(&SHA256, message.as_bytes())),
        golden["sha256_hex"]
    );
    for case in cases {
        assert_eq!(
            canonical_json(&vector_input(&case)).unwrap(),
            case["canonical"],
            "{}",
            case["name"]
        );
    }
}

#[test]
#[ignore = "explicit maintenance of the JCS golden file"]
fn regenerate_vectors() {
    let original = vectors();
    let mut cases = original.clone();
    for case in &mut cases {
        let canonical = canonical_json(&vector_input(case)).unwrap();
        if case["name"] == "confirm-gate-golden" {
            let encoded = format!("kordox.confirm_gate.v1\x1f{canonical}");
            case["sha256_hex"] = hex::encode(digest(&SHA256, encoded.as_bytes())).into();
            case["encoded"] = encoded.into();
        }
        case["canonical"] = canonical.into();
    }
    if cases == original {
        return;
    }
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("vectors/jcs.json");
    std::fs::write(
        path,
        format!("{}\n", serde_json::to_string_pretty(&cases).unwrap()),
    )
    .unwrap();
}

#[test]
fn rpc_framing_and_response_budget() {
    for bad in [
        "[]",
        " \r\n\t[",
        "[{}]",
        "{}",
        r#"{"jsonrpc":"1.0","method":"x","id":"one"}"#,
        r#"{"jsonrpc":"2.0","method":"x","id":7}"#,
        r#"{"jsonrpc":"2.0","method":"x"}"#,
    ] {
        assert_eq!(
            JsonRpcRequest::decode(bad.as_bytes()).unwrap_err(),
            INVALID_REQUEST
        );
    }
    assert_eq!(JsonRpcRequest::decode(b"{").unwrap_err(), PARSE_ERROR);
    for n in [64, 65] {
        let raw = json!({"jsonrpc":"2.0","id":"\u{10000}".repeat(n),"method":"companion.ping"});
        assert_eq!(
            JsonRpcRequest::decode(raw.to_string().as_bytes()).is_ok(),
            n == 64
        );
    }
    let req =
        JsonRpcRequest::decode(br#"{"jsonrpc":"2.0","id":"","method":"companion.ping"}"#).unwrap();
    assert!(req.into_params::<CompanionPingParams>().is_ok());
    assert_eq!(
        JsonRpcResponse::Success {
            jsonrpc: RpcVersion::V2,
            id: "x".repeat(65),
            result: Value::Null,
        }
        .encode(),
        Err(ResponseError::Invalid)
    );

    let reply = |s| JsonRpcResponse::Success {
        jsonrpc: RpcVersion::V2,
        id: "one".into(),
        result: Value::String(s),
    };
    let overhead = reply(String::new()).encode().unwrap().len();
    let n = 60 * 1024 - overhead;
    let raw = reply("x".repeat(n)).encode().unwrap();
    assert_eq!(raw.len(), MAX_RESPONSE_BYTES);
    assert!(JsonRpcResponse::decode(&raw).is_ok());
    assert_eq!(
        reply("x".repeat(n + 1)).encode(),
        Err(ResponseError::TooLarge)
    );
    assert_eq!(
        JsonRpcResponse::decode(&[raw.as_slice(), b" "].concat()).unwrap_err(),
        ResponseError::TooLarge
    );
    assert!(JsonRpcResponse::decode(
        br#"{"jsonrpc":"2.0","id":"x","error":{"code":1,"message":"x"},"result":1}"#
    )
    .is_err());
}

#[test]
fn integer_limits_and_nullable_decision_shape() {
    const MAX: i64 = 9_007_199_254_740_991;
    for (n, valid) in [
        (MAX, true),
        (-MAX, true),
        (MAX + 1, false),
        (-MAX - 1, false),
    ] {
        let mut a = auth();
        a["ts"] = n.into();
        let res = params::<DeviceSelfRevokeParams>(json!({"auth":a}));
        assert_eq!(res.is_ok(), valid);
        if !valid {
            assert_eq!(res.unwrap_err(), INVALID_PARAMS);
        }
    }
    let hello = json!({"features":[],"clientVersion":"1"});
    for (number, valid) in [
        ("2e0", true),
        ("-0.0", true),
        ("42.5", false),
        ("9007199254740992.0", false),
        ("-9007199254740992.0", false),
    ] {
        let raw = format!(r#"{{"requestId":"one","ts":{number},"sig":"example"}}"#);
        assert_eq!(serde_json::from_str::<AuthEnvelope>(&raw).is_ok(), valid);
    }
    assert_eq!(
        to_value(params::<CompanionHelloParams>(hello.clone()).unwrap()).unwrap(),
        hello
    );
    for (n, valid) in [
        (json!(MAX), true),
        (json!(MAX + 1), false),
        (json!(-1), false),
        (Value::Null, false),
    ] {
        let mut p = hello.clone();
        p["afterSeq"] = n.clone();
        assert_eq!(params::<CompanionHelloParams>(p).is_ok(), valid);
        assert_eq!(
            params::<InboxSubscribeParams>(json!({"afterSeq":n})).is_ok(),
            valid
        );
    }
    let stale = json!({
        "state":"missing","currentRev":0,"actorChannel":null,"actorDeviceId":null,
        "actorDeviceName":null,"actorDeviceRevoked":false,"actorPath":null,"resolvedAt":null,"choice":null
    });
    for (n, valid) in [
        (Value::Null, true),
        (json!(MAX), true),
        (json!(-MAX), true),
        (json!(MAX + 1), false),
        (json!(-MAX - 1), false),
    ] {
        let mut detail = stale.clone();
        detail["resolvedAt"] = n;
        let parsed = from_value::<DecisionStaleDetail>(detail.clone());
        assert_eq!(parsed.is_ok(), valid);
        if valid {
            assert_eq!(to_value(parsed.unwrap()).unwrap(), detail);
        }
    }
    for key in stale.as_object().unwrap().keys() {
        let mut incomplete = stale.clone();
        incomplete.as_object_mut().unwrap().remove(key);
        assert!(
            from_value::<DecisionStaleDetail>(incomplete).is_err(),
            "{key}"
        );
    }
    assert!(to_value(RateLimitedDetail {
        retry_after_ms: u64::MAX
    })
    .is_err());
}

#[test]
fn typed_request_shapes_and_modes() {
    let mut p = json!({"projectId":"demo-api","sessionId":null,"templateId":null,"prompt":"",
                       "refs":[],"mode":"race","maxBudgetTokens":0,"auth":auth()});
    for n in 0..=5 {
        p["seats"] = json!(vec![json!({"seatId":"s","model":"m"}); n]);
        let res = params::<OrchStartParams>(p.clone());
        assert_eq!(res.is_ok(), (2..=4).contains(&n));
        if let Ok(v) = res {
            assert_eq!(v.tier(), MethodTier::T2);
        }
    }
    p.as_object_mut().unwrap().remove("seats");
    assert_eq!(
        params::<OrchStartParams>(p.clone()).unwrap_err(),
        INVALID_PARAMS
    );
    for (mode, tier) in [
        ("plan_only", MethodTier::T1),
        ("sandbox_write", MethodTier::T2),
        ("direct", MethodTier::T3),
    ] {
        p["mode"] = mode.into();
        assert_eq!(params::<OrchStartParams>(p.clone()).unwrap().tier(), tier);
    }
    p["seats"] = json!([]);
    assert!(params::<OrchStartParams>(p.clone()).is_err());
    p.as_object_mut().unwrap().remove("seats");
    p["notBefore"] = json!(1);
    assert_eq!(params::<OrchStartParams>(p).unwrap_err(), INVALID_PARAMS);
    assert!(params::<CompanionHelloParams>(
        json!({"clientVersion":"1","features":[],"clientPubkey":"x"})
    )
    .is_err());

    for (n, valid) in [(0, false), (1, true), (128, true), (129, false)] {
        let mut a = auth();
        a["requestId"] = "\u{10000}".repeat(n).into();
        assert_eq!(from_value::<AuthEnvelope>(a).is_ok(), valid);
    }
    let mut a = auth();
    a["unexpected"] = true.into();
    assert!(params::<DeviceSelfRevokeParams>(json!({"auth":a})).is_err());
    let resolve = json!({"runId":"r","decisionId":"d","expectedRev":1,"choice":"resume",
        "ackPriorRemoteJob":{"remoteJobId":"j","priorSummaryDigest":"d"}, "auth":auth()});
    assert!(params::<DecisionResolveParams>(resolve).is_ok());
    let discard = json!({"worktreeId":"w","snapshot":false,"auth":auth()});
    assert_eq!(
        to_value(params::<WorktreeDiscardParams>(discard.clone()).unwrap()).unwrap(),
        discard
    );
}

#[test]
fn decision_resolve_new_max_tokens_safe_integer() {
    let base = json!({
        "runId":"r","decisionId":"d","expectedRev":1,"choice":"raise_budget","auth":auth()
    });
    let omitted = params::<DecisionResolveParams>(base.clone()).unwrap();
    assert_eq!(omitted.new_max_tokens, None);
    assert_eq!(to_value(omitted).unwrap(), base);

    let decode = |number: &str| {
        let mut fields = base.clone();
        fields["newMaxTokens"] = serde_json::from_str(number).unwrap();
        params::<DecisionResolveParams>(fields)
    };
    for (number, expected) in [
        ("2", 2),
        ("2.0", 2),
        ("2e0", 2),
        ("0", 0),
        ("9007199254740991", 9_007_199_254_740_991),
    ] {
        let decoded = decode(number).unwrap();
        assert_eq!(decoded.new_max_tokens, Some(expected), "{number}");
        let mut canonical = base.clone();
        canonical["newMaxTokens"] = json!(expected);
        assert_eq!(
            canonical_json(&to_value(decoded).unwrap()).unwrap(),
            canonical_json(&canonical).unwrap(),
            "{number}"
        );
    }
    for number in [
        "9007199254740992",
        "9007199254740992e0",
        "-1",
        "1.5",
        "null",
        r#""2""#,
    ] {
        assert_eq!(decode(number).unwrap_err(), INVALID_PARAMS, "{number}");
    }
}

#[test]
fn method_inventory_and_strict_params() {
    let methods: std::collections::BTreeMap<_, _> =
        METHODS.iter().map(|m| (m.name, m.tier)).collect();
    assert_eq!(methods.len(), 25);
    macro_rules! cases {
        ($(($p:ty, $name:literal, $tier:ident, $sample:expr)),+ $(,)?) => {$({
            assert_eq!(<$p>::NAME,$name);
            assert_eq!(methods[$name],MethodTier::$tier);
            let mut v=$sample;
            assert!(params::<$p>(v.clone()).is_ok(), "{}", $name);
            v["unexpected"] = true.into();
            assert_eq!(params::<$p>(v).unwrap_err(), INVALID_PARAMS, "{}", $name);
        })+};
    }
    cases![
        (
            CompanionHelloParams,
            "companion.hello",
            T0,
            json!({"clientVersion":"1","features":[]})
        ),
        (CompanionPathsParams, "companion.paths", T0, json!({})),
        (
            InboxListParams,
            "inbox.list",
            T0,
            json!({"segment":"decide"})
        ),
        (
            InboxSubscribeParams,
            "inbox.subscribe",
            T0,
            json!({"afterSeq":0})
        ),
        (
            EvidenceGetParams,
            "evidence.get",
            T0,
            json!({"runId":"r","taskCardId":"c"})
        ),
        (
            MergePreviewParams,
            "merge.preview",
            T0,
            json!({"runId":"r","taskCardId":"c"})
        ),
        (ProjectListParams, "project.list", T0, json!({})),
        (
            ProjectFilesSearchParams,
            "project.files.search",
            T0,
            json!({"projectId":"p","query":"","limit":50})
        ),
        (
            SessionListParams,
            "session.list",
            T0,
            json!({"projectId":"p"})
        ),
        (
            RunStartParams,
            "run.start",
            T1,
            json!({"projectId":"p","prompt":"ask","refs":[],"auth":auth()})
        ),
        (
            OrchStartParams,
            "orch.start",
            OrchMode,
            json!({"projectId":"p","sessionId":null,"templateId":null,"mode":"plan_only","prompt":"","refs":[],"maxBudgetTokens":0,"auth":auth()})
        ),
        (
            RunStopParams,
            "run.stop",
            T1,
            json!({"runId":"r","expectedState":"running","auth":auth()})
        ),
        (
            DecisionResolveParams,
            "decision.resolve",
            DecisionChoice,
            json!({"runId":"r","decisionId":"d","expectedRev":1,"choice":"resume","auth":auth()})
        ),
        (
            MergeApplyParams,
            "merge.apply",
            MergeScope,
            json!({"runId":"r","taskCardId":"c","expectedOutputsDigest":"d","expectedTargetHead":"h","expectedTargetState":"s","approvedOutOfScopePaths":[],"allowRemerge":false,"idempotencyKey":"i","auth":auth()})
        ),
        (
            MergeRollbackParams,
            "merge.rollback",
            T2,
            json!({"mergeId":"m","expectedPostMergeState":"s","idempotencyKey":"i","auth":auth()})
        ),
        (
            WorktreeDiscardParams,
            "worktree.discard",
            T3,
            json!({"worktreeId":"w","snapshot":true,"auth":auth()})
        ),
        (
            PushRegisterParams,
            "push.register",
            T1,
            json!({"subscription":null,"auth":auth()})
        ),
        (
            DeviceSelfRevokeParams,
            "device.self_revoke",
            T1,
            json!({"auth":auth()})
        ),
        (CompanionPingParams, "companion.ping", T0, json!({})),
        (
            DeviceWebauthnRegisterParams,
            "device.webauthn_register",
            T1,
            json!({"credId":"id","publicKeySpki":"s","alg":-7,"transports":[],"auth":auth()})
        ),
        (
            MergeQueueGetParams,
            "merge.queue.get",
            T0,
            json!({"projectId":"p"})
        ),
        (
            MergeQueueApplyParams,
            "merge.queue.apply",
            MergeScope,
            json!({"queueId":"q","batchId":"b","expectedBatchDigest":"d","expectedTargetHead":"h",
                "expectedTargetState":"s","idempotencyKey":"i","auth":auth()})
        ),
        (
            RaceReportGetParams,
            "race.report.get",
            T0,
            json!({"runId":"r"})
        ),
        (
            MemoryCandidatesListParams,
            "memory.candidates.list",
            T0,
            json!({})
        ),
        (
            MemoryCandidateResolveParams,
            "memory.candidate.resolve",
            T1,
            json!({"candidateId":"c","scope":"dir","idempotencyKey":"i","auth":auth()})
        ),
    ];
    for scope in ["dir", "repo", "none", "project"] {
        let value = json!({"candidateId":"c","scope":scope,"idempotencyKey":"i","auth":auth()});
        assert_eq!(
            params::<MemoryCandidateResolveParams>(value).is_ok(),
            scope != "project"
        );
    }
    for batch in [json!("batch"), Value::Null] {
        let value = json!({"runId":"r","taskCardId":"c","batchId":batch});
        assert_eq!(
            params::<EvidenceGetParams>(value.clone()).is_ok(),
            batch.is_string()
        );
        assert_eq!(
            params::<MergePreviewParams>(value).is_ok(),
            batch.is_string()
        );
    }
}

#[test]
fn notifications_and_business_errors() {
    for (method, params) in [
        (
            "inbox.event",
            json!({"seq":1,"kind":"updated","projectId":"p","summary":{}}),
        ),
        ("paths.changed", json!({"epoch":1})),
        ("session.closing", json!({"reason":"idle"})),
    ] {
        let value = json!({"method":method,"params":params,"jsonrpc":"2.0"});
        assert_eq!(
            to_value(from_value::<ServerNotification>(value.clone()).unwrap()).unwrap(),
            value
        );
    }
    for code in [
        "PROTOCOL_VERSION",
        "DEVICE_NOT_PROVISIONED",
        "DEVICE_REVOKED",
        "SESSION_EXPIRED",
        "SIGNATURE_INVALID",
        "REQUEST_EXPIRED",
        "REQUEST_REPLAYED",
        "CONFIRMATION_REQUIRED",
        "GUARD_FORBIDDEN",
        "DECISION_STALE",
        "RUN_STATE_STALE",
        "IDEMPOTENCY_CONFLICT",
        "ROLLBACK_TARGET_DRIFTED",
        "SHADOW_MISSING",
        "WEBAUTHN_ALG_UNSUPPORTED",
        "RATE_LIMITED",
    ] {
        assert_eq!(
            to_value(from_value::<CcpErrorCode>(json!(code)).unwrap()).unwrap(),
            code
        );
    }
    let err = json!({"code":"GUARD_FORBIDDEN","detail":{"reason":"WebAuthnChallengeMismatch"}});
    assert_eq!(
        to_value(from_value::<CcpErrorData>(err.clone()).unwrap()).unwrap(),
        err
    );
    assert!(from_value::<CcpErrorData>(
        json!({"code":"RATE_LIMITED","detail":{"state":"pending"}})
    )
    .is_err());
}
