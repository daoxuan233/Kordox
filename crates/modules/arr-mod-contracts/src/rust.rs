use std::collections::BTreeSet;

use arr_kernel_api::contracts::SymbolKind;
use tree_sitter::Node;

use crate::{
    syntax::{named, qualify, Source},
    Extracted, Surface,
};

#[derive(Clone, Copy)]
struct Scope<'src, 'tree> {
    name: &'src str,
    body: Node<'tree>,
    parent: Option<usize>,
    public: bool,
}

pub(crate) fn extract(source: Source<'_>, root: Node<'_>, out: &mut Surface) -> Extracted {
    let mut scopes = vec![Scope {
        name: "",
        body: root,
        parent: None,
        public: true,
    }];
    let mut types = BTreeSet::new();
    let mut impls = Vec::new();
    let mut scope_id = 0;
    while let Some(&scope) = scopes.get(scope_id) {
        for item in named(scope.body) {
            match item.kind() {
                "mod_item" => {
                    if let (Some(name), Some(body)) =
                        (source.name(item), item.child_by_field_name("body"))
                    {
                        scopes.push(Scope {
                            name: ident(name),
                            body,
                            parent: Some(scope_id),
                            public: scope.public && public(source, item),
                        });
                    }
                }
                "impl_item" => impls.push((scope_id, item)),
                _ if scope.public && public(source, item) => {
                    if let Some(name) = source.name(item).map(ident) {
                        let mut path = module_path(&scopes, scope_id);
                        path.push(name);
                        let kind = match item.kind() {
                            "function_item" => SymbolKind::Fn,
                            "struct_item" => SymbolKind::Struct,
                            "enum_item" => SymbolKind::Enum,
                            "trait_item" => SymbolKind::Trait,
                            "type_item" => SymbolKind::Type,
                            "const_item" => SymbolKind::Const,
                            "static_item" => SymbolKind::Variable,
                            _ => continue,
                        };
                        if let Some(signature) = signature(source, item) {
                            let qualified = path.join("::");
                            if matches!(
                                kind,
                                SymbolKind::Struct | SymbolKind::Enum | SymbolKind::Type
                            ) {
                                types.insert(path);
                            }
                            out.insert(qualified.clone(), kind, signature)?;
                            members(source, item, &qualified, out)?;
                        }
                    }
                }
                _ => (),
            }
        }
        scope_id += 1;
    }

    // Resolve same-blob nominal types before visiting impls, regardless of
    // declaration order or the visibility of the module containing the impl.
    for (scope_id, item) in impls {
        if item.child_by_field_name("trait").is_some() {
            // Trait impl methods cannot declare pub. The public signatures
            // belong to the trait, not to each implementation.
            continue;
        }
        let (Some(target), Some(body)) = (
            item.child_by_field_name("type"),
            item.child_by_field_name("body"),
        ) else {
            continue;
        };
        let Some(path) = impl_path(source, target, &scopes, scope_id) else {
            continue;
        };
        if !types.contains(&path) {
            continue;
        }
        let qualified = path.join("::");
        let constrained = target.kind() == "generic_type"
            || item.child_by_field_name("type_parameters").is_some()
            || named(item).any(|child| child.kind() == "where_clause");
        let header = if constrained {
            source.header(item)
        } else {
            None
        };
        for method in
            named(body).filter(|&node| node.kind() == "function_item" && public(source, node))
        {
            if let (Some(name), Some(signature)) = (source.name(method), source.header(method)) {
                let signature = if let Some(header) = &header {
                    format!("{header}; {signature}")
                } else {
                    signature
                };
                out.insert(
                    qualify(&qualified, "::", ident(name)),
                    SymbolKind::Method,
                    signature,
                )?;
            }
        }
    }
    Ok(())
}

fn public(source: Source<'_>, item: Node<'_>) -> bool {
    named(item).any(|node| node.kind() == "visibility_modifier" && source.text(node) == "pub")
}

fn ident(name: &str) -> &str {
    name.strip_prefix("r#").unwrap_or(name)
}

fn module_path<'src>(scopes: &[Scope<'src, '_>], mut scope_id: usize) -> Vec<&'src str> {
    let mut path = Vec::new();
    while let Some(parent) = scopes[scope_id].parent {
        path.push(scopes[scope_id].name);
        scope_id = parent;
    }
    path.reverse();
    path
}

fn impl_path<'src>(
    source: Source<'src>,
    mut target: Node<'_>,
    scopes: &[Scope<'src, '_>],
    scope_id: usize,
) -> Option<Vec<&'src str>> {
    let mut parts = Vec::new();
    loop {
        match target.kind() {
            "generic_type" => target = target.child_by_field_name("type")?,
            "scoped_type_identifier" | "scoped_identifier" => {
                parts.push(source.name(target)?);
                target = target.child_by_field_name("path")?;
            }
            "identifier" | "type_identifier" | "crate" | "self" | "super" => {
                parts.push(source.text(target));
                break;
            }
            _ => return None,
        }
    }
    let mut path = module_path(scopes, scope_id);
    let mut parts = parts.into_iter().rev().peekable();
    match parts.peek().copied() {
        Some("crate") => {
            path.clear();
            parts.next();
        }
        Some("self") => {
            parts.next();
        }
        Some("super") => {
            while parts.peek() == Some(&"super") {
                path.pop()?;
                parts.next();
            }
        }
        _ => (),
    }
    path.extend(parts.map(ident));
    Some(path)
}

fn signature(source: Source<'_>, item: Node<'_>) -> Option<String> {
    match item.kind() {
        "const_item" | "static_item" => {
            source.prefix(item, item.child_by_field_name("type")?.end_byte())
        }
        "struct_item" => {
            let mut header = source.header(item)?;
            if let Some(body) = item.child_by_field_name("body") {
                if body.kind() == "ordered_field_declaration_list" {
                    header.push_str("()");
                    if let Some(clause) = named(item).find(|&node| {
                        node.kind() == "where_clause" && node.start_byte() >= body.end_byte()
                    }) {
                        header.push(' ');
                        header.push_str(&source.signature(clause)?);
                    }
                } else {
                    header.push_str(" {}");
                }
            }
            Some(header)
        }
        _ => source.header(item),
    }
}

fn members(source: Source<'_>, item: Node<'_>, name: &str, out: &mut Surface) -> Extracted {
    let Some(body) = item.child_by_field_name("body") else {
        return Ok(());
    };
    if body.kind() == "ordered_field_declaration_list" {
        let mut cursor = body.walk();
        let mut is_public = false;
        let mut index = 0;
        if cursor.goto_first_child() {
            loop {
                let field = cursor.node();
                if field.kind() == "visibility_modifier" {
                    is_public = source.text(field) == "pub";
                } else if cursor.field_name() == Some("type") {
                    if let Some(signature) = is_public.then(|| source.signature(field)).flatten() {
                        out.insert(
                            format!("{name}.{index}"),
                            SymbolKind::Variable,
                            format!("pub {signature}"),
                        )?;
                    }
                    is_public = false;
                    index += 1;
                }
                if !cursor.goto_next_sibling() {
                    break;
                }
            }
        }
        return Ok(());
    }
    for member in named(body) {
        let (kind, separator) = match (item.kind(), member.kind()) {
            ("struct_item", "field_declaration") if public(source, member) => {
                (SymbolKind::Variable, ".")
            }
            ("enum_item", "enum_variant") => (SymbolKind::Enum, "::"),
            ("trait_item", "function_item" | "function_signature_item") => {
                (SymbolKind::Method, "::")
            }
            ("trait_item", "associated_type" | "type_item") => (SymbolKind::Type, "::"),
            ("trait_item", "const_item") => (SymbolKind::Const, "::"),
            _ => continue,
        };
        let signature = if member.kind() == "enum_variant" {
            source.signature(member)
        } else {
            signature(source, member)
        };
        if let (Some(member_name), Some(signature)) = (source.name(member), signature) {
            out.insert(
                qualify(name, separator, ident(member_name)),
                kind,
                signature,
            )?;
        }
    }
    Ok(())
}
