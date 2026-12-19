use crate::scope::Scope;
use regex::Regex;
use std::collections::{BTreeMap, BTreeSet};
use std::io::{self, Read};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use tree_sitter::{Language, Node, Parser};

pub(super) const SOURCE_LIMIT: u64 = 8 << 20;
type Names = BTreeSet<String>;

#[derive(Default)]
pub(super) struct Source {
    pub symbols: Vec<(String, usize)>,
    pub refs: Names,
    pub calls: BTreeSet<(String, String)>,
    pub contracts: Names,
}

pub(super) type Index = BTreeMap<PathBuf, Source>;

pub(super) fn build(scope: &Scope) -> io::Result<Index> {
    let mut index = Index::new();
    scope.visit(|path, file| {
        if file.metadata()?.len() > SOURCE_LIMIT {
            return Ok(());
        }
        let mut bytes = Vec::new();
        file.take(SOURCE_LIMIT + 1).read_to_end(&mut bytes)?;
        if bytes.len() as u64 <= SOURCE_LIMIT && !bytes.contains(&0) {
            if let Ok(text) = std::str::from_utf8(&bytes) {
                let source = parse(path, text)?;
                if !source.symbols.is_empty()
                    || !source.refs.is_empty()
                    || !source.contracts.is_empty()
                {
                    index.insert(path.to_owned(), source);
                }
            }
        }
        Ok(())
    })?;
    Ok(index)
}

fn language(ext: &str) -> Option<Language> {
    Some(match ext {
        "rs" => tree_sitter_rust::LANGUAGE.into(),
        "ts" | "mts" | "cts" => tree_sitter_typescript::LANGUAGE_TYPESCRIPT.into(),
        "tsx" => tree_sitter_typescript::LANGUAGE_TSX.into(),
        "js" | "mjs" | "cjs" | "jsx" => tree_sitter_javascript::LANGUAGE.into(),
        "py" | "pyi" => tree_sitter_python::LANGUAGE.into(),
        _ => return None,
    })
}

fn text<'a>(n: Node<'_>, source: &'a str) -> &'a str {
    &source[n.byte_range()]
}

fn definition(n: Node<'_>) -> Option<Node<'_>> {
    match n.kind() {
        "function_item"
        | "function_signature_item"
        | "struct_item"
        | "enum_item"
        | "trait_item"
        | "type_item"
        | "const_item"
        | "static_item"
        | "mod_item"
        | "macro_definition"
        | "function_declaration"
        | "generator_function_declaration"
        | "class_declaration"
        | "abstract_class_declaration"
        | "type_alias_declaration"
        | "interface_declaration"
        | "enum_declaration"
        | "method_definition"
        | "method_signature"
        | "variable_declarator"
        | "function_definition"
        | "class_definition" => n
            .child_by_field_name("name")
            .filter(|n| !n.is_error() && n.named_child_count() == 0),
        _ => None,
    }
}

fn call_name<'a>(mut n: Node<'_>, source: &'a str) -> Option<&'a str> {
    loop {
        if matches!(
            n.kind(),
            "identifier" | "field_identifier" | "property_identifier"
        ) {
            return Some(text(n, source));
        }
        n = ["field", "attribute", "property", "name", "function"]
            .iter()
            .find_map(|key| n.child_by_field_name(key))?;
    }
}

fn public(n: Node<'_>, ext: &str, source: &str) -> bool {
    if ext != "rs" {
        return matches!(ext, "ts" | "tsx" | "mts" | "cts") && n.kind() == "export_statement";
    }
    // Named and tuple fields are already part of their enclosing type's signature.
    if matches!(
        n.kind(),
        "field_declaration" | "ordered_field_declaration_list"
    ) {
        return false;
    }
    let mut cursor = n.walk();
    let mut children = n.named_children(&mut cursor);
    children.any(|c| c.kind() == "visibility_modifier" && text(c, source) == "pub")
}

// Compare declaration tokens, not formatting, comments, or executable bodies.
fn signature(root: Node<'_>, source: &str) -> String {
    let mut out = Vec::new();
    let mut stack = vec![root];
    while let Some(n) = stack.pop() {
        if matches!(
            n.kind(),
            "block" | "statement_block" | "comment" | "line_comment" | "block_comment"
        ) {
            continue;
        }
        if n.parent().is_some_and(|p| {
            (matches!(
                p.kind(),
                "variable_declarator" | "const_item" | "static_item"
            ) && p.child_by_field_name("value") == Some(n)
                && !matches!(n.kind(), "arrow_function" | "function_expression"))
                || (p.kind() == "arrow_function" && p.child_by_field_name("body") == Some(n))
                || (matches!(p.kind(), "mod_item" | "impl_item")
                    && p.child_by_field_name("body") == Some(n))
        }) {
            continue;
        }
        if n.child_count() == 0 {
            out.push(text(n, source));
        } else {
            let mut cursor = n.walk();
            let children: Vec<_> = n.children(&mut cursor).collect();
            stack.extend(children.into_iter().rev());
        }
    }
    out.join(" ")
}

pub(super) fn parse(path: &Path, source: &str) -> io::Result<Source> {
    let ext = path.extension().and_then(|s| s.to_str()).unwrap_or("");
    let Some(lang) = language(ext) else {
        return fallback(source);
    };
    let mut parser = Parser::new();
    parser.set_language(&lang).map_err(io::Error::other)?;
    let tree = parser
        .parse(source, None)
        .ok_or_else(|| io::Error::other("parse failed"))?;
    let mut out = Source::default();
    let mut stack = vec![(tree.root_node(), None)];
    while let Some((n, mut owner)) = stack.pop() {
        if let Some(name) = definition(n) {
            let name = text(name, source);
            out.symbols
                .push((name.to_owned(), n.start_position().row + 1));
            if n.kind() != "variable_declarator"
                || n.child_by_field_name("value").is_some_and(|v| {
                    matches!(
                        v.kind(),
                        "arrow_function" | "function_expression" | "generator_function"
                    )
                })
            {
                owner = Some(name);
            }
        }
        if matches!(n.kind(), "call_expression" | "call") {
            if let (Some(owner), Some(callee)) = (
                owner,
                n.child_by_field_name("function")
                    .and_then(|f| call_name(f, source)),
            ) {
                out.calls.insert((owner.to_owned(), callee.to_owned()));
            }
        }
        if matches!(
            n.kind(),
            "identifier" | "type_identifier" | "field_identifier" | "property_identifier"
        ) && !n.parent().is_some_and(|p| definition(p) == Some(n))
        {
            out.refs.insert(text(n, source).to_owned());
        }
        if public(n, ext, source) {
            let sig = signature(n, source);
            let implementation = n
                .parent()
                .and_then(|p| p.parent())
                .filter(|p| p.kind() == "impl_item");
            if let Some(imp) = implementation {
                out.contracts
                    .insert(format!("{}: {sig}", signature(imp, source)));
            } else {
                out.contracts.insert(sig);
            }
        }
        let mut cursor = n.walk();
        stack.extend(n.named_children(&mut cursor).map(|child| (child, owner)));
    }
    out.symbols.sort_by_key(|(_, line)| *line);
    Ok(out)
}

fn fallback(source: &str) -> io::Result<Source> {
    static PATTERNS: LazyLock<Result<(Regex, Regex), regex::Error>> = LazyLock::new(|| {
        Ok((
            Regex::new(
                r"\b(?:func|function|class|struct|interface|enum|def|fn|type)\s+([A-Za-z_]\w*)",
            )?,
            Regex::new(r"\b[A-Za-z_]\w*\b")?,
        ))
    });
    let (decl, word) = PATTERNS.as_ref().map_err(io::Error::other)?;
    let mut out = Source::default();
    for (line, s) in source.lines().enumerate() {
        for cap in decl.captures_iter(s) {
            out.symbols.push((cap[1].to_owned(), line + 1));
        }
        out.refs
            .extend(word.find_iter(s).map(|m| m.as_str().to_owned()));
    }
    Ok(out)
}
