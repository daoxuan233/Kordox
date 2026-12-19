#![forbid(unsafe_code)]
#![deny(clippy::unwrap_used, clippy::expect_used)]

use std::fmt::Write as _;
use std::{sync::Arc, time::Duration};

use arr_kernel_api::{
    contracts::{
        ContractDelta, ContractIndex, ContractIndexer, ContractInput, ContractLanguage, Coverage,
        FileStatus, SymbolChange, SymbolKind, CAP_CONTRACTS_INDEX,
    },
    AppError, CapabilityId, CommandHandler, EventSubscriber, Hook, HookPoint, KernelModule,
    Registrar, Service, TopicPattern,
};
use arr_mod_contracts::ContractsModule;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error>>;

#[derive(Default)]
struct Registration(Option<Service>);

impl Registrar for Registration {
    fn command(&mut self, _: &'static str, _: Arc<dyn CommandHandler>) -> Result<(), AppError> {
        panic!("contracts must not register commands");
    }

    fn subscribe(&mut self, _: TopicPattern, _: Arc<dyn EventSubscriber>) {
        panic!("contracts must not subscribe to events");
    }

    fn hook(&mut self, _: HookPoint, _: i32, _: Duration, _: Arc<dyn Hook>) {
        panic!("contracts must not register hooks");
    }

    fn provide(&mut self, cap: CapabilityId, service: Service) -> Result<(), AppError> {
        assert_eq!(cap, CAP_CONTRACTS_INDEX);
        assert!(self.0.replace(service).is_none());
        Ok(())
    }
}

fn indexer() -> TestResult<Arc<Arc<dyn ContractIndexer>>> {
    let mut registration = Registration::default();
    ContractsModule.register(&mut registration)?;
    registration
        .0
        .ok_or("missing indexer")?
        .downcast::<Arc<dyn ContractIndexer>>()
        .map_err(|_| "incorrect capability type".into())
}

fn input(
    lang: ContractLanguage,
    path: &str,
    status: FileStatus,
    before: Option<&[u8]>,
    after: Option<&[u8]>,
) -> ContractInput {
    ContractInput {
        lang,
        path: path.into(),
        status,
        before: before.map(<[u8]>::to_vec),
        after: after.map(<[u8]>::to_vec),
    }
}

fn full(index: &ContractIndex) {
    assert_eq!(
        index.coverage,
        Coverage::Full,
        "{:?}",
        index.partial_reasons
    );
    assert!(index.partial_reasons.is_empty());
}

fn partial(index: &ContractIndex, code: &str, context: &str) {
    assert_eq!(index.coverage, Coverage::Partial);
    assert!(
        index
            .partial_reasons
            .iter()
            .any(|reason| reason.contains(code) && reason.contains(context)),
        "missing {code}/{context} in {:?}",
        index.partial_reasons
    );
}

fn keys(index: &ContractIndex) -> Vec<&str> {
    index
        .deltas
        .iter()
        .map(|delta| delta.symbol.as_str())
        .collect()
}

fn find<'a>(index: &'a ContractIndex, name: &str) -> TestResult<&'a ContractDelta> {
    index
        .deltas
        .iter()
        .find(|delta| {
            delta
                .symbol
                .rsplit_once('#')
                .is_some_and(|(_, key)| key == name)
        })
        .ok_or_else(|| format!("missing {name} in {:?}", keys(index)).into())
}

macro_rules! golden {
    ($test:ident, $language:ident, $lang:literal, $ext:literal, $fresh:literal, $signature:literal) => {
        #[test]
        fn $test() -> TestResult {
            let indexer = indexer()?;
            let make = |status, before, after| input(
                ContractLanguage::$language,
                concat!("api.", $ext),
                status,
                before,
                after,
            );
            let before = include_bytes!(concat!("fixtures/", $lang, "/before.", $ext)).as_slice();
            let after = include_bytes!(concat!("fixtures/", $lang, "/after.", $ext)).as_slice();
            let added = indexer.index(&[make(FileStatus::Added, None, Some(before))]);
            let deleted = indexer.index(&[make(FileStatus::Deleted, Some(before), None)]);
            full(&added);
            full(&deleted);
            assert_eq!(keys(&added), [concat!($lang, ":api.", $ext, "#retired"), concat!($lang, ":api.", $ext, "#send")]);
            assert_eq!(keys(&added), keys(&deleted));
            for (added, deleted) in added.deltas.iter().zip(&deleted.deltas) {
                assert!(matches!(
                    (&added.change, &deleted.change),
                    (SymbolChange::Added { after_sha256 }, SymbolChange::Removed { before_sha256 })
                        if after_sha256 == before_sha256 && after_sha256.len() == 64
                ));
                assert!(deleted.signature_after.is_none());
            }
            let modified = indexer.index(&[make(FileStatus::Modified, Some(before), Some(after))]);
            full(&modified);
            assert_eq!(modified.deltas.len(), 3);
            let changed = find(&modified, "send")?;
            assert_eq!(changed.kind, SymbolKind::Fn);
            assert_eq!(changed.signature_after.as_deref(), Some($signature));
            assert!(matches!(changed.change, SymbolChange::Changed { .. }));
            assert!(matches!(find(&modified, "retired")?.change, SymbolChange::Removed { .. }));
            assert!(matches!(find(&modified, $fresh)?.change, SymbolChange::Added { .. }));
            assert_eq!(
                modified,
                indexer.index(&[make(FileStatus::TypeChanged, Some(before), Some(after))]),
            );
            for variant in [
                include_bytes!(concat!("fixtures/", $lang, "/comments.", $ext)).as_slice(),
                include_bytes!(concat!("fixtures/", $lang, "/whitespace.", $ext)).as_slice(),
            ] {
                let unchanged = indexer.index(&[make(FileStatus::Modified, Some(before), Some(variant))]);
                full(&unchanged);
                assert!(unchanged.deltas.is_empty(), "{unchanged:?}");
            }
            Ok(())
        }
    };
}

golden!(
    rust_golden,
    Rust,
    "rust",
    "rs",
    "Fresh",
    "pub async fn send<T: Copy>(copies: u32, value: T) -> u32"
);
golden!(
    typescript_golden,
    TypeScript,
    "typescript",
    "ts",
    "Fresh",
    "export function send<T>(copies: bigint, value: T): T"
);
golden!(
    javascript_golden,
    JavaScript,
    "javascript",
    "js",
    "fresh",
    "export function send(copies, value)"
);
golden!(
    python_golden,
    Python,
    "python",
    "py",
    "Fresh",
    "async def send(copies: int, value: bytes) -> bytes:"
);

#[test]
fn rust_nominal_paths_and_public_members() -> TestResult {
    let code = br#"
impl outer::Widget {
    pub fn create() -> Self { Self { live: 1, hidden: 0 } }
}
pub mod outer {
    pub struct Widget { pub live: u8, hidden: u8 }
    pub fn create() {}
    pub enum Mode<T> { Off, On(T), Custom { key: u8 } }
    pub trait Draw { fn draw(&self, at: u8); }
    pub struct Tuple(pub u8, pub(super) u16, bool, pub u32) where u8: Copy;
    impl Widget {
        pub fn read(&self) -> u8 { self.live }
        pub(crate) fn internal() {}
    }
}
pub mod other {
    pub struct Widget;
    impl Widget { pub fn create() -> Self { Self } }
}
mod hidden {
    pub fn unrelated() {}
    impl super::other::Widget { pub fn read(&self) {} }
}
struct Internal;
impl Internal { pub fn not_exported() {} }
pub type External = u64;
pub const LIMIT: usize = 3;
pub static mut COUNT: usize = 0;
"#;
    let result = indexer()?.index(&[input(
        ContractLanguage::Rust,
        "shape.rs",
        FileStatus::Added,
        None,
        Some(code),
    )]);
    full(&result);
    let expected = [
        ("COUNT", SymbolKind::Variable),
        ("External", SymbolKind::Type),
        ("LIMIT", SymbolKind::Const),
        ("other::Widget", SymbolKind::Struct),
        ("other::Widget::create", SymbolKind::Method),
        ("other::Widget::read", SymbolKind::Method),
        ("outer::Draw", SymbolKind::Trait),
        ("outer::Draw::draw", SymbolKind::Method),
        ("outer::Mode", SymbolKind::Enum),
        ("outer::Mode::Custom", SymbolKind::Enum),
        ("outer::Mode::Off", SymbolKind::Enum),
        ("outer::Mode::On", SymbolKind::Enum),
        ("outer::Tuple", SymbolKind::Struct),
        ("outer::Tuple.0", SymbolKind::Variable),
        ("outer::Tuple.3", SymbolKind::Variable),
        ("outer::Widget", SymbolKind::Struct),
        ("outer::Widget.live", SymbolKind::Variable),
        ("outer::Widget::create", SymbolKind::Method),
        ("outer::Widget::read", SymbolKind::Method),
        ("outer::create", SymbolKind::Fn),
    ];
    assert_eq!(result.deltas.len(), expected.len(), "{result:?}");
    for (delta, (name, kind)) in result.deltas.iter().zip(expected) {
        assert_eq!(delta.symbol, format!("rust:shape.rs#{name}"));
        assert_eq!(delta.kind, kind);
    }
    assert_eq!(
        find(&result, "LIMIT")?.signature_after.as_deref(),
        Some("pub const LIMIT: usize")
    );
    assert_eq!(
        find(&result, "outer::Tuple")?.signature_after.as_deref(),
        Some("pub struct Tuple() where u8: Copy")
    );
    Ok(())
}

#[test]
fn rust_private_visibility_and_implementation_only_edits_are_invisible() -> TestResult {
    let before = r#"
pub mod outer {
    pub struct Public { pub live: u8, hidden: u8 }
    pub fn exposed() -> u8 { 0 }
    pub(crate) fn crate_only(_: u8) {}
    pub(super) fn parent_only(_: u8) {}
    pub(in crate) fn restricted(_: u8) {}
    fn private(_: u8) {}
    impl Public { pub(crate) fn hidden(&self, _: u8) {} }
}
pub const LIMIT: u8 = 1;
"#;
    let after = before
        .replace("_: u8", "_: u16")
        .replace("hidden: u8", "hidden: u16")
        .replace("{ 0 }", "{ 1 }")
        .replace("= 1;", "= 2;");
    let result = indexer()?.index(&[input(
        ContractLanguage::Rust,
        "shape.rs",
        FileStatus::Modified,
        Some(before.as_bytes()),
        Some(after.as_bytes()),
    )]);
    full(&result);
    assert!(result.deltas.is_empty(), "{result:?}");
    Ok(())
}

#[test]
fn typescript_default_aliases_and_class_visibility() -> TestResult {
    let before = r#"
export default function named(value: string) {}
export { remote as exported } from "./source";
function local(value: string): string { return value; }
export { local as forwarding };
export class Widget {
    public live: number = 1;
    #secret: number = 1;
    read(): string { return ""; }
    private hidden(): number { return 0; }
    protected limited(): number { return 0; }
}
export type Result<T> = T | null;
export enum State { Ready, Done }
"#;
    let indexer = indexer()?;
    let from = |status, a, b| input(ContractLanguage::TypeScript, "shape.ts", status, a, b);
    let added = indexer.index(&[from(FileStatus::Added, None, Some(before.as_bytes()))]);
    full(&added);
    assert_eq!(
        keys(&added),
        [
            "typescript:shape.ts#Result",
            "typescript:shape.ts#State",
            "typescript:shape.ts#Widget",
            "typescript:shape.ts#Widget.live",
            "typescript:shape.ts#Widget::read",
            "typescript:shape.ts#default",
            "typescript:shape.ts#exported",
            "typescript:shape.ts#forwarding",
        ]
    );
    assert_eq!(find(&added, "default")?.kind, SymbolKind::Fn);
    assert_eq!(find(&added, "forwarding")?.kind, SymbolKind::Fn);
    let after = before
        .replace("function named(value: string)", "function (value: number)")
        .replace(
            "local(value: string): string",
            "local(value: number): number",
        )
        .replace("#secret: number = 1", "#secret: boolean = false")
        .replace("hidden(): number", "hidden(): bigint")
        .replace("limited(): number", "limited(): bigint")
        .replace("live: number = 1", "live: number = 2");
    let changed = indexer.index(&[from(
        FileStatus::Modified,
        Some(before.as_bytes()),
        Some(after.as_bytes()),
    )]);
    full(&changed);
    assert_eq!(
        keys(&changed),
        [
            "typescript:shape.ts#default",
            "typescript:shape.ts#forwarding"
        ]
    );
    assert!(changed
        .deltas
        .iter()
        .all(|d| matches!(d.change, SymbolChange::Changed { .. })));
    Ok(())
}

#[test]
fn javascript_anonymous_default_class_and_literal_types() -> TestResult {
    let code = br#"
export default class {
    name = "a string";
    #secret = 1;
    getName() { return this.name; }
}
export const count = -3, label = "/* not a comment */";
export const opaque = compute();
"#;
    let result = indexer()?.index(&[input(
        ContractLanguage::JavaScript,
        "shape.js",
        FileStatus::Added,
        None,
        Some(code),
    )]);
    full(&result);
    assert_eq!(
        keys(&result),
        [
            "javascript:shape.js#count",
            "javascript:shape.js#default",
            "javascript:shape.js#default.name",
            "javascript:shape.js#default::getName",
            "javascript:shape.js#label",
            "javascript:shape.js#opaque",
        ]
    );
    assert_eq!(find(&result, "default")?.kind, SymbolKind::Class);
    assert_eq!(
        find(&result, "label")?.signature_after.as_deref(),
        Some("export const label: string")
    );
    assert_eq!(
        find(&result, "opaque")?.signature_after.as_deref(),
        Some("export const opaque")
    );
    Ok(())
}

#[test]
fn ecmascript_exported_bindings_track_public_signatures() -> TestResult {
    let before = br#"
export let x = 1;
export var y = 2;
export const useStore = create(factory);
export const { a, b } = obj;
export const X = Y;
"#;
    let after = br#"
export let x = "text";
export var y = false;
export const useStore = () => build();
export const { a, renamed: b } = obj;
export const X = 12;
"#;
    let implementation_only = br#"
export let x = /*c*/ 1;
export var y = 3;
export const useStore = create(otherFactory);
export const { a, b } = other;
export const X = Z;
"#;
    let indexer = indexer()?;
    for (lang, path) in [
        (ContractLanguage::JavaScript, "bindings.js"),
        (ContractLanguage::TypeScript, "bindings.ts"),
    ] {
        let make = |status, a, b| input(lang, path, status, a, b);
        let added = indexer.index(&[make(FileStatus::Added, None, Some(before))]);
        let deleted = indexer.index(&[make(FileStatus::Deleted, Some(before), None)]);
        let changed = indexer.index(&[make(FileStatus::Modified, Some(before), Some(after))]);
        let unchanged = indexer.index(&[make(
            FileStatus::Modified,
            Some(before),
            Some(implementation_only),
        )]);
        for index in [&added, &deleted, &changed, &unchanged] {
            full(index);
        }
        assert_eq!(added.deltas.len(), 6);
        assert_eq!(keys(&added), keys(&deleted));
        assert_eq!(keys(&added), keys(&changed));
        assert!(unchanged.deltas.is_empty(), "{unchanged:?}");
        for (name, kind, signature, new_signature) in [
            (
                "x",
                SymbolKind::Variable,
                "export let x: number",
                "export let x: string",
            ),
            (
                "y",
                SymbolKind::Variable,
                "export var y: number",
                "export var y: boolean",
            ),
            (
                "useStore",
                SymbolKind::Const,
                "export const useStore",
                "export const useStore = () =>",
            ),
            (
                "a",
                SymbolKind::Const,
                "export const { a, b }",
                "export const { a, renamed: b }",
            ),
            (
                "b",
                SymbolKind::Const,
                "export const { a, b }",
                "export const { a, renamed: b }",
            ),
            (
                "X",
                SymbolKind::Const,
                "export const X",
                "export const X: number",
            ),
        ] {
            let (added, deleted, changed) = (
                find(&added, name)?,
                find(&deleted, name)?,
                find(&changed, name)?,
            );
            assert_eq!(added.kind, kind);
            assert_eq!(changed.kind, kind);
            assert_eq!(added.signature_after.as_deref(), Some(signature));
            assert_eq!(changed.signature_after.as_deref(), Some(new_signature));
            assert!(deleted.signature_after.is_none());
            assert!(matches!(
                (&added.change, &deleted.change, &changed.change),
                (SymbolChange::Added { after_sha256 }, SymbolChange::Removed { before_sha256 },
                    SymbolChange::Changed { before_sha256: old, after_sha256: new })
                    if after_sha256 == before_sha256 && before_sha256 == old && old != new
            ));
        }
    }
    Ok(())
}

#[test]
fn typescript_aliases_reuse_declarations_and_qualified_members() -> TestResult {
    let code = br#"
const [C, C] = opaque;
export default C;
export { C as binding };
namespace N {
    export let x;
    export class Widget { method() {} }
}
export { N as first, N as second };
"#;
    let result = indexer()?.index(&[input(
        ContractLanguage::TypeScript,
        "aliases.ts",
        FileStatus::Added,
        None,
        Some(code),
    )]);
    full(&result);
    assert_eq!(
        find(&result, "default")?.signature_after.as_deref(),
        Some("export default const [C, C]")
    );
    assert_eq!(
        find(&result, "binding")?.signature_after.as_deref(),
        Some("export const [C, C]")
    );
    for alias in ["first", "second"] {
        assert_eq!(
            find(&result, &format!("{alias}::x"))?
                .signature_after
                .as_deref(),
            Some("export let x")
        );
        assert_eq!(
            find(&result, &format!("{alias}::Widget::method"))?.kind,
            SymbolKind::Method
        );
    }
    Ok(())
}

#[test]
fn typescript_export_expansion_has_a_deterministic_budget() -> TestResult {
    let repeated = format!("const [{}] = x; export default C;", "C,".repeat(250_000));
    let mut class = String::from("class C {");
    for i in 0..3_000 {
        write!(class, "private p{i};")?;
    }
    class.push_str("} export {");
    for i in 0..28_000 {
        write!(class, "C as c{i},")?;
    }
    class.push_str("};");
    let mut destructured = format!("const [A,B,{}] = x; export {{", "C,".repeat(1_024));
    for i in 0..4_096 {
        let name = if i % 2 == 0 { 'A' } else { 'B' };
        write!(destructured, "{name} as c{i},")?;
    }
    destructured.push_str("};");
    let mut type_only = "var C;".repeat(1_024);
    type_only.push_str("export type {");
    for i in 0..1_024 {
        write!(type_only, "C as c{i},")?;
    }
    type_only.push_str("};");

    let indexer = indexer()?;
    for (path, code) in [
        ("repeated.ts", repeated),
        ("class.ts", class),
        ("destructured.ts", destructured),
        ("type-only.ts", type_only),
    ] {
        let inputs = [input(
            ContractLanguage::TypeScript,
            path,
            FileStatus::Added,
            None,
            Some(code.as_bytes()),
        )];
        let result = indexer.index(&inputs);
        partial(&result, "parse_error:surface_budget", path);
        assert_eq!(
            result.partial_reasons,
            [format!("parse_error:surface_budget:{path}:after")]
        );
        if path == "type-only.ts" {
            // Most work is rejected binding candidates, not emitted bytes.
            assert!(result.deltas.len() < 128);
        }
        assert_eq!(result, indexer.index(&inputs));
    }
    Ok(())
}

#[test]
fn typescript_const_patterns_and_public_parameter_properties() -> TestResult {
    let code = br#"
export const { shown: visible, companion }: { shown: number; companion: string } = get();
export class Host {
    constructor(public readonly endpoint: string, private token: string, protected key: number) {}
}
"#;
    let result = indexer()?.index(&[input(
        ContractLanguage::TypeScript,
        "shape.ts",
        FileStatus::Added,
        None,
        Some(code),
    )]);
    full(&result);
    assert_eq!(
        keys(&result),
        [
            "typescript:shape.ts#Host",
            "typescript:shape.ts#Host.endpoint",
            "typescript:shape.ts#Host::constructor",
            "typescript:shape.ts#companion",
            "typescript:shape.ts#visible",
        ]
    );
    assert_eq!(find(&result, "Host.endpoint")?.kind, SymbolKind::Variable);
    assert_eq!(find(&result, "visible")?.kind, SymbolKind::Const);
    Ok(())
}

#[test]
fn python_static_all_and_class_member_visibility() -> TestResult {
    let before = r#"
__all__ = ("publ" "ic", 'Box')
def public(message: str) -> str:
    return message
def omitted() -> None:
    pass
def _private() -> None:
    pass
class Box:
    count: int = 1
    _hidden: int = 1
    @classmethod
    async def create(cls, value: str = "keep  # literal") -> "Box":
        return cls()
    def _internal(self):
        pass
"#;
    let indexer = indexer()?;
    let make = |status, a, b| input(ContractLanguage::Python, "api.py", status, a, b);
    let result = indexer.index(&[make(FileStatus::Added, None, Some(before.as_bytes()))]);
    full(&result);
    assert_eq!(
        keys(&result),
        [
            "python:api.py#Box",
            "python:api.py#Box.count",
            "python:api.py#Box::create",
            "python:api.py#public",
        ]
    );
    assert!(find(&result, "Box::create")?
        .signature_after
        .as_deref()
        .is_some_and(|s| s.contains("async def create") && s.contains("\"keep  # literal\"")));
    let after = before.replace("(\"publ\" \"ic\", 'Box')", "['omitted', 'Box']");
    let changed = indexer.index(&[make(
        FileStatus::Modified,
        Some(before.as_bytes()),
        Some(after.as_bytes()),
    )]);
    full(&changed);
    assert_eq!(
        keys(&changed),
        ["python:api.py#omitted", "python:api.py#public"]
    );
    assert!(matches!(
        changed.deltas[0].change,
        SymbolChange::Added { .. }
    ));
    assert!(matches!(
        changed.deltas[1].change,
        SymbolChange::Removed { .. }
    ));
    Ok(())
}

#[test]
fn sha256_matches_the_hand_written_jcs_golden_vector() -> TestResult {
    let result = indexer()?.index(&[input(
        ContractLanguage::Rust,
        "api.rs",
        FileStatus::Added,
        None,
        Some(b"pub fn ping() {}"),
    )]);
    full(&result);
    let ping = find(&result, "ping")?;
    assert_eq!(ping.signature_after.as_deref(), Some("pub fn ping()"));
    // SHA-256 of {"kind":"fn","lang":"rust","name":"ping","path":"api.rs","signature":"pub fn ping()"}
    assert_eq!(
        ping.change,
        SymbolChange::Added {
            after_sha256: "89de1445d82d81dfb210771eb58db8e59580cb43b4e651567c2e9c82995badac".into(),
        }
    );
    Ok(())
}

#[test]
fn kind_changes_keep_the_same_key() -> TestResult {
    let result = indexer()?.index(&[input(
        ContractLanguage::TypeScript,
        "shape.ts",
        FileStatus::Modified,
        Some(b"export const value: number = 3;"),
        Some(b"export function value(): number { return 3; }"),
    )]);
    full(&result);
    assert_eq!(keys(&result), ["typescript:shape.ts#value"]);
    assert_eq!(result.deltas[0].kind, SymbolKind::Fn);
    assert!(matches!(
        result.deltas[0].change,
        SymbolChange::Changed { .. }
    ));
    Ok(())
}

#[test]
fn template_interpolation_ignores_comments_but_not_literal_whitespace() -> TestResult {
    let before = b"export function render(x = `prefix  ${value} suffix`) {}";
    let commented = b"export function render(x = `prefix  ${ /* explanation */ value} suffix`) {}";
    let edited = b"export function render(x = `prefix ${value} suffix`) {}";
    let indexer = indexer()?;
    let compare = |after: &[u8]| {
        indexer.index(&[input(
            ContractLanguage::JavaScript,
            "render.js",
            FileStatus::Modified,
            Some(before),
            Some(after),
        )])
    };
    let unchanged = compare(commented);
    full(&unchanged);
    assert!(unchanged.deltas.is_empty(), "{unchanged:?}");
    let changed = compare(edited);
    full(&changed);
    assert_eq!(keys(&changed), ["javascript:render.js#render"]);
    Ok(())
}

#[test]
fn file_count_is_bounded() -> TestResult {
    let inputs = (0..257)
        .rev()
        .map(|i| {
            input(
                ContractLanguage::Rust,
                &format!("item-{i:03}.rs"),
                FileStatus::Added,
                None,
                Some(b"pub fn item() {}"),
            )
        })
        .collect::<Vec<_>>();
    let indexer = indexer()?;
    let result = indexer.index(&inputs);
    partial(&result, "too_many_files", "257");
    assert_eq!(result.deltas.len(), 256);
    assert_eq!(result.deltas[0].symbol, "rust:item-001.rs#item");
    full(&indexer.index(&inputs[..256]));
    Ok(())
}

#[test]
fn size_limits_apply_to_both_sides_and_are_inclusive() -> TestResult {
    let mut max = b"pub fn item() {}".to_vec();
    max.resize(1_048_576, b' ');
    let indexer = indexer()?;
    let accepted = indexer.index(&[input(
        ContractLanguage::Rust,
        "max.rs",
        FileStatus::Added,
        None,
        Some(&max),
    )]);
    full(&accepted);
    assert_eq!(accepted.deltas.len(), 1);
    max.push(b' ');
    let result = indexer.index(&[
        input(
            ContractLanguage::Rust,
            "previous.rs",
            FileStatus::Modified,
            Some(&max),
            Some(b"pub fn item() {}"),
        ),
        input(
            ContractLanguage::Rust,
            "next.rs",
            FileStatus::Modified,
            Some(b"pub fn item() {}"),
            Some(&max),
        ),
    ]);
    partial(&result, "file_too_large", "previous.rs:before:1048577");
    partial(&result, "file_too_large", "next.rs:after:1048577");
    assert!(result.deltas.is_empty());
    Ok(())
}

#[test]
fn recovery_binary_input_and_depth_limits_are_auditable_and_deterministic() -> TestResult {
    let deep = format!(
        "pub fn deep() {{ let _ = {}0{}; }}",
        "(".repeat(600),
        ")".repeat(600)
    );
    let inputs = [
        input(
            ContractLanguage::Rust,
            "syntax.rs",
            FileStatus::Added,
            None,
            Some(b"pub fn keep() {}\npub fn malformed("),
        ),
        input(
            ContractLanguage::Rust,
            "deep.rs",
            FileStatus::Added,
            None,
            Some(deep.as_bytes()),
        ),
        input(
            ContractLanguage::JavaScript,
            "binary.js",
            FileStatus::Modified,
            Some(b"export function kept() {}"),
            Some(&[0xff]),
        ),
        input(
            ContractLanguage::Python,
            "z.py",
            FileStatus::Modified,
            None,
            Some(b"def added(): pass"),
        ),
        input(
            ContractLanguage::TypeScript,
            "remove.ts",
            FileStatus::TypeChanged,
            Some(b"export function removed() {}"),
            None,
        ),
    ];
    let indexer = indexer()?;
    let result = indexer.index(&inputs);
    partial(&result, "parse_error", "syntax.rs:after");
    partial(&result, "invalid_utf8", "binary.js:after");
    partial(&result, "syntax_depth_limit", "deep.rs:after");
    assert_eq!(
        keys(&result),
        [
            "python:z.py#added",
            "rust:syntax.rs#keep",
            "typescript:remove.ts#removed"
        ]
    );
    assert_eq!(result, indexer.index(&inputs));
    assert_eq!(
        serde_json::to_vec(&result.deltas)?,
        serde_json::to_vec(&indexer.index(&inputs).deltas)?
    );
    Ok(())
}
