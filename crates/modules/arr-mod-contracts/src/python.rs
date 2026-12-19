use std::collections::BTreeSet;

use arr_kernel_api::contracts::SymbolKind;
use tree_sitter::Node;

use crate::{
    syntax::{named, qualify, unparen, Source},
    Extracted, Surface,
};

pub(crate) fn extract(source: Source<'_>, root: Node<'_>, out: &mut Surface) -> Extracted {
    let exports = explicit_exports(source, root);
    for statement in named(root) {
        let item = definition(statement);
        let Some(name) = source.name(item).filter(|name| {
            !name.starts_with('_') && exports.as_ref().is_none_or(|names| names.contains(*name))
        }) else {
            continue;
        };
        let kind = match item.kind() {
            "function_definition" => SymbolKind::Fn,
            "class_definition" => SymbolKind::Class,
            _ => continue,
        };
        if let Some(signature) = header(source, statement, item) {
            out.insert(name.to_owned(), kind, signature)?;
            if let Some(body) = item
                .child_by_field_name("body")
                .filter(|_| kind == SymbolKind::Class)
            {
                class_members(source, body, name, out)?;
            }
        }
    }
    Ok(())
}

fn definition(statement: Node<'_>) -> Node<'_> {
    statement
        .child_by_field_name("definition")
        .unwrap_or(statement)
}

fn header(source: Source<'_>, statement: Node<'_>, item: Node<'_>) -> Option<String> {
    let body = item.child_by_field_name("body")?;
    source.prefix(statement, body.start_byte())
}

fn assignments(statement: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    named(statement).filter(move |node| {
        statement.kind() == "expression_statement" && node.kind() == "assignment"
    })
}

fn class_members(source: Source<'_>, body: Node<'_>, class: &str, out: &mut Surface) -> Extracted {
    for statement in named(body) {
        let item = definition(statement);
        if item.kind() == "function_definition" {
            if let (Some(name), Some(signature)) =
                (source.name(item), header(source, statement, item))
            {
                if !name.starts_with('_') {
                    out.insert(qualify(class, "::", name), SymbolKind::Method, signature)?;
                }
            }
        }
        for assignment in assignments(statement) {
            let Some(left) = assignment
                .child_by_field_name("left")
                .filter(|node| node.kind() == "identifier")
            else {
                continue;
            };
            let name = source.text(left);
            if !name.starts_with('_') {
                let end = assignment
                    .child_by_field_name("type")
                    .map_or(assignment.end_byte(), |ty| ty.end_byte());
                if let Some(signature) = source.prefix(assignment, end) {
                    out.insert(qualify(class, ".", name), SymbolKind::Variable, signature)?;
                }
            }
        }
    }
    Ok(())
}

fn explicit_exports(source: Source<'_>, root: Node<'_>) -> Option<BTreeSet<String>> {
    let mut exports = None;
    for assignment in named(root).flat_map(assignments) {
        if assignment
            .child_by_field_name("left")
            .is_none_or(|left| source.text(left) != "__all__")
        {
            continue;
        }
        exports = assignment
            .child_by_field_name("right")
            .map(unparen)
            .and_then(|value| {
                if matches!(value.kind(), "list" | "tuple") {
                    named(value)
                        .map(|entry| string_literal(source, entry))
                        .collect()
                } else {
                    None
                }
            });
    }
    exports
}

fn string_literal(source: Source<'_>, node: Node<'_>) -> Option<String> {
    let node = unparen(node);
    if node.kind() == "concatenated_string" {
        let mut text = String::new();
        for literal in named(node) {
            decode_string(source, literal, &mut text)?;
        }
        return Some(text);
    }
    let mut text = String::new();
    decode_string(source, node, &mut text)?;
    Some(text)
}

fn decode_string(source: Source<'_>, node: Node<'_>, output: &mut String) -> Option<()> {
    if node.kind() != "string" || node.has_error() {
        return None;
    }
    for part in named(node) {
        match part.kind() {
            "string_start" if source.text(part).starts_with(['b', 'B', 'f', 'F']) => return None,
            "string_content" => {
                if source.text(node).starts_with(['r', 'R']) {
                    output.push_str(source.text(part));
                } else {
                    decode_escapes(source.text(part), output)?;
                }
            }
            "interpolation" => return None,
            _ => (),
        }
    }
    Some(())
}

fn decode_escapes(text: &str, output: &mut String) -> Option<()> {
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\\' {
            output.push(ch);
            continue;
        }
        let ch = chars.next()?;
        match ch {
            'x' | 'u' | 'U' => {
                let width = match ch {
                    'x' => 2,
                    'u' => 4,
                    _ => 8,
                };
                let mut code = 0_u32;
                for _ in 0..width {
                    code = code * 16 + chars.next()?.to_digit(16)?;
                }
                // A surrogate cannot occur in a Python identifier.
                output.push(char::from_u32(code).unwrap_or('\u{fffd}'));
            }
            '0'..='7' => {
                let mut code = ch.to_digit(8)?;
                for _ in 0..2 {
                    let Some(digit) = chars.next_if(|ch| matches!(ch, '0'..='7')) else {
                        break;
                    };
                    code = code * 8 + digit.to_digit(8)?;
                }
                output.push(char::from_u32(code)?);
            }
            '\r' | '\n' => {
                if ch == '\r' {
                    chars.next_if_eq(&'\n');
                }
            }
            '\\' | '\'' | '"' => output.push(ch),
            _ => {
                // Neither control escapes nor an unknown escape can be an
                // identifier character; keep them distinct from a plain name.
                output.push('\\');
                output.push(ch);
            }
        }
    }
    Some(())
}
