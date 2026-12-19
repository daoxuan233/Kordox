use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};

use arr_kernel_api::contracts::SymbolKind;
use tree_sitter::Node;

use crate::{
    syntax::{children, named, qualify, unparen, Source},
    Extracted, Surface, SurfaceLimit,
};

#[derive(Clone, Copy)]
struct Declaration<'tree> {
    node: Node<'tree>,
    ambient: bool,
    binding_keyword: Option<&'static str>,
}

// Charge AST scans and cached expansion separately: an alias can produce work
// even when all of its members are private or no signature can be emitted.
const MAX_WORK: usize = 65_536;

struct Work(usize);

impl Work {
    fn visit(&mut self, nodes: usize) -> Extracted {
        self.0 = self.0.checked_sub(nodes).ok_or(SurfaceLimit)?;
        Ok(())
    }

    fn children(&mut self, node: Node<'_>) -> Extracted {
        self.visit(node.child_count())
    }

    fn prefix(&mut self, node: Node<'_>, end: usize) -> Extracted {
        self.children(node)?;
        for child in children(node).take_while(|child| child.start_byte() < end) {
            self.visit(child.descendant_count())?;
        }
        Ok(())
    }

    fn header(&mut self, node: Node<'_>) -> Extracted {
        self.prefix(
            node,
            node.child_by_field_name("body")
                .map_or(node.end_byte(), |body| body.start_byte()),
        )
    }
}

fn declarations<'tree>(
    work: &mut Work,
    node: Node<'tree>,
) -> Result<impl Iterator<Item = Declaration<'tree>>, SurfaceLimit> {
    let ambient = node.kind() == "ambient_declaration";
    let node = if ambient {
        work.children(node)?;
        named(node).next().unwrap_or(node)
    } else if node.kind() == "expression_statement" {
        // The TypeScript grammar can parse a local namespace as an expression.
        work.children(node)?;
        named(node)
            .next()
            .filter(|child| child.kind() == "internal_module")
            .unwrap_or(node)
    } else {
        node
    };
    let binding_keyword = match node.kind() {
        "lexical_declaration" => {
            work.children(node)?;
            Some(
                node.child_by_field_name("kind")
                    .map_or("let", |kind| kind.kind()),
            )
        }
        "variable_declaration" => {
            work.children(node)?;
            Some("var")
        }
        _ => None,
    };
    Ok(std::iter::once(node)
        .filter(move |_| binding_keyword.is_none())
        .chain(
            binding_keyword
                .map(|_| named(node).filter(|child| child.kind() == "variable_declarator"))
                .into_iter()
                .flatten(),
        )
        .map(move |node| Declaration {
            node,
            ambient,
            binding_keyword,
        }))
}

fn declared_names<'src>(
    work: &mut Work,
    source: Source<'src>,
    node: Node<'_>,
) -> Result<BTreeSet<&'src str>, SurfaceLimit> {
    work.children(node)?;
    if node.kind() != "variable_declarator" {
        return Ok(source.name(node).into_iter().collect());
    }
    let mut names = BTreeSet::new();
    let mut pending: Vec<_> = node.child_by_field_name("name").into_iter().collect();
    while let Some(pattern) = pending.pop() {
        work.visit(1)?;
        work.children(pattern)?;
        match pattern.kind() {
            "identifier" | "shorthand_property_identifier_pattern" if !pattern.has_error() => {
                names.insert(source.text(pattern));
            }
            "array_pattern" | "object_pattern" | "rest_pattern" => pending.extend(named(pattern)),
            "pair_pattern" => pending.extend(pattern.child_by_field_name("value")),
            "assignment_pattern" | "object_assignment_pattern" => {
                pending.extend(pattern.child_by_field_name("left"));
            }
            _ => (),
        }
    }
    Ok(names)
}

pub(crate) fn extract(source: Source<'_>, root: Node<'_>, out: &mut Surface) -> Extracted {
    let mut exports = Exports {
        source,
        out,
        scopes: vec![(String::new(), root)],
        work: Work(MAX_WORK),
        scope_cache: BTreeMap::new(),
        signatures: BTreeMap::new(),
        members: BTreeMap::new(),
    };
    while let Some((name, body)) = exports.scopes.pop() {
        exports.scope(&name, body)?;
    }
    Ok(())
}

struct Exports<'src, 'tree, 'out> {
    source: Source<'src>,
    out: &'out mut Surface,
    scopes: Vec<(String, Node<'tree>)>,
    work: Work,
    scope_cache: BTreeMap<usize, Rc<Scope<'src, 'tree>>>,
    signatures: BTreeMap<usize, Option<(SymbolKind, String)>>,
    members: BTreeMap<usize, Vec<Member>>,
}

type Locals<'src, 'tree> = BTreeMap<&'src str, Vec<Declaration<'tree>>>;

#[derive(Default)]
struct Scope<'src, 'tree> {
    locals: Locals<'src, 'tree>,
    exports: Vec<Node<'tree>>,
}

struct Member {
    name: String,
    kind: SymbolKind,
    separator: &'static str,
    signature: String,
}

impl<'src, 'tree> Exports<'src, 'tree, '_> {
    fn scope_data(&mut self, body: Node<'tree>) -> Result<Rc<Scope<'src, 'tree>>, SurfaceLimit> {
        if let Some(data) = self.scope_cache.get(&body.id()) {
            return Ok(Rc::clone(data));
        }
        self.work.children(body)?;
        let mut data = Scope::default();
        for statement in named(body) {
            let node = if statement.kind() == "export_statement" {
                data.exports.push(statement);
                self.work.children(statement)?;
                let Some(declaration) = statement.child_by_field_name("declaration") else {
                    continue;
                };
                declaration
            } else {
                statement
            };
            for declaration in declarations(&mut self.work, node)? {
                for name in declared_names(&mut self.work, self.source, declaration.node)? {
                    let bindings = data.locals.entry(name).or_default();
                    if bindings
                        .last()
                        .is_none_or(|last| last.node.id() != declaration.node.id())
                    {
                        bindings.push(declaration);
                    }
                }
            }
        }
        let data = Rc::new(data);
        self.scope_cache.insert(body.id(), Rc::clone(&data));
        Ok(data)
    }

    fn scope(&mut self, scope: &str, body: Node<'tree>) -> Extracted {
        let source = self.source;
        let data = self.scope_data(body)?;
        self.work.visit(data.exports.len())?;
        for &statement in &data.exports {
            self.work.children(statement)?;
            let default = children(statement).any(|node| node.kind() == "default");
            if let Some(node) = statement.child_by_field_name("declaration") {
                for declaration in declarations(&mut self.work, node)? {
                    self.declaration(scope, declaration, default.then_some("default"))?;
                }
            } else if let Some(value) = statement.child_by_field_name("value").filter(|_| default) {
                let value = export_value(&mut self.work, value)?;
                let mut resolved = false;
                if value.kind() == "identifier" {
                    if let Some(bindings) = data.locals.get(source.text(value)) {
                        for &binding in bindings {
                            resolved |= self.declaration(scope, binding, Some("default"))?;
                        }
                    }
                }
                if !resolved {
                    resolved = self.declaration(
                        scope,
                        Declaration {
                            node: value,
                            ambient: false,
                            binding_keyword: None,
                        },
                        Some("default"),
                    )?;
                }
                if !resolved {
                    self.work.visit(value.descendant_count())?;
                    if let Some(signature) = source.signature(value) {
                        self.out.insert(
                            qualify(scope, "::", "default"),
                            SymbolKind::Variable,
                            format!("export default {signature}"),
                        )?;
                    }
                }
            } else {
                self.reexports(scope, statement, &data.locals)?;
            }
        }
        Ok(())
    }

    fn declaration(
        &mut self,
        scope: &str,
        declaration: Declaration<'tree>,
        exported: Option<&str>,
    ) -> Result<bool, SurfaceLimit> {
        self.work.visit(1)?;
        let source = self.source;
        let node = declaration.node;
        let signature = match self.signatures.entry(node.id()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert(declaration_signature(&mut self.work, source, declaration)?)
            }
        };
        let Some((kind, signature)) = signature else {
            return Ok(false);
        };
        let kind = *kind;
        let names = if exported.is_some() {
            BTreeSet::new()
        } else {
            declared_names(&mut self.work, source, node)?
        };
        let default = if exported == Some("default") {
            " default"
        } else {
            ""
        };
        let ambient = if declaration.ambient { " declare" } else { "" };
        let resolved = exported.is_some() || !names.is_empty();
        let mut expansion = None;
        let expand = kind == SymbolKind::Class || node.kind() == "internal_module";
        for name in exported.into_iter().chain(names) {
            let name = qualify(scope, "::", name);
            if expand {
                expansion = Some(name.clone());
            }
            self.out
                .insert(name, kind, format!("export{default}{ambient} {signature}"))?;
        }
        // Classes and namespaces have exactly one name per declaration.
        if let Some(name) = expansion {
            self.work.children(node)?;
            if let Some(body) = node.child_by_field_name("body") {
                if kind == SymbolKind::Class {
                    self.class_members(&name, body)?;
                } else {
                    self.scopes.push((name, body));
                }
            }
        }
        Ok(resolved)
    }

    fn reexports(
        &mut self,
        scope: &str,
        statement: Node<'tree>,
        locals: &Locals<'src, 'tree>,
    ) -> Extracted {
        let source = self.source;
        let target = statement.child_by_field_name("source");
        let type_clause = children(statement).any(|child| child.kind() == "type");
        for clause in named(statement) {
            if clause.kind() == "namespace_export" {
                self.work.visit(statement.descendant_count())?;
                if let (Some(name), Some(signature)) =
                    (named(clause).next(), source.signature(statement))
                {
                    let name = property_name(source, name);
                    self.out.insert(
                        qualify(scope, "::", &name),
                        SymbolKind::Variable,
                        signature,
                    )?;
                }
            }
            if clause.kind() != "export_clause" {
                continue;
            }
            self.work.children(clause)?;
            for specifier in named(clause) {
                self.work.children(specifier)?;
                let Some(original) = specifier.child_by_field_name("name") else {
                    continue;
                };
                let alias = specifier.child_by_field_name("alias").unwrap_or(original);
                let name = property_name(source, alias);
                let type_only =
                    type_clause || children(specifier).any(|child| child.kind() == "type");
                let mut resolved = false;
                if target.is_none() {
                    let original = property_name(source, original);
                    if let Some(bindings) = locals.get(original.as_str()) {
                        self.work.visit(bindings.len())?;
                        for &binding in bindings {
                            if type_only
                                && !matches!(
                                    binding.node.kind(),
                                    "interface_declaration" | "type_alias_declaration"
                                )
                            {
                                continue;
                            }
                            resolved |= self.declaration(scope, binding, Some(&name))?;
                        }
                    }
                }
                if !resolved {
                    self.work.visit(specifier.descendant_count())?;
                    if let Some(specifier) = source.signature(specifier) {
                        let kind = if type_only {
                            SymbolKind::Type
                        } else {
                            SymbolKind::Variable
                        };
                        let from = target.map_or_else(String::new, |target| {
                            format!(" from {}", source.text(target))
                        });
                        let type_prefix = if type_clause { " type" } else { "" };
                        let signature = format!("export{type_prefix} {{ {specifier} }}{from}");
                        self.out
                            .insert(qualify(scope, "::", &name), kind, signature)?;
                    }
                }
            }
        }
        Ok(())
    }

    fn class_members(&mut self, scope: &str, body: Node<'tree>) -> Extracted {
        let members = match self.members.entry(body.id()) {
            std::collections::btree_map::Entry::Occupied(entry) => entry.into_mut(),
            std::collections::btree_map::Entry::Vacant(entry) => {
                entry.insert(class_members(&mut self.work, self.source, body)?)
            }
        };
        self.work.visit(members.len())?;
        for member in members {
            self.out.insert(
                qualify(scope, member.separator, &member.name),
                member.kind,
                member.signature.clone(),
            )?;
        }
        Ok(())
    }
}

fn declaration_signature(
    work: &mut Work,
    source: Source<'_>,
    declaration: Declaration<'_>,
) -> Result<Option<(SymbolKind, String)>, SurfaceLimit> {
    let node = declaration.node;
    let (kind, header) = match node.kind() {
        "function_declaration"
        | "function_signature"
        | "function_expression"
        | "generator_function_declaration"
        | "generator_function"
        | "arrow_function" => (SymbolKind::Fn, true),
        "class_declaration" | "class" | "abstract_class_declaration" => (SymbolKind::Class, true),
        "interface_declaration" => (SymbolKind::Interface, false),
        "type_alias_declaration" => (SymbolKind::Type, false),
        "enum_declaration" => (SymbolKind::Enum, false),
        "internal_module" => (SymbolKind::Variable, true),
        "variable_declarator" => {
            let Some(keyword) = declaration.binding_keyword else {
                return Ok(None);
            };
            let kind = if keyword == "const" {
                SymbolKind::Const
            } else {
                SymbolKind::Variable
            };
            return Ok(binding(work, source, node)?
                .map(|signature| (kind, format!("{keyword} {signature}"))));
        }
        _ => return Ok(None),
    };
    let signature = if header {
        work.header(node)?;
        source.header(node)
    } else {
        work.visit(node.descendant_count())?;
        source.signature(node)
    };
    Ok(signature.map(|signature| (kind, signature)))
}

fn class_members(
    work: &mut Work,
    source: Source<'_>,
    body: Node<'_>,
) -> Result<Vec<Member>, SurfaceLimit> {
    work.children(body)?;
    let mut members = Vec::new();
    for member in named(body) {
        work.children(member)?;
        let Some(name) = member
            .child_by_field_name("name")
            .or_else(|| member.child_by_field_name("property"))
        else {
            continue;
        };
        if name.kind() == "private_property_identifier" || restricted(source, member) {
            continue;
        }
        let (kind, separator, signature) = match member.kind() {
            "method_definition" | "method_signature" | "abstract_method_signature" => {
                work.header(member)?;
                (SymbolKind::Method, "::", source.header(member))
            }
            "field_definition" | "public_field_definition" => {
                (SymbolKind::Variable, ".", binding(work, source, member)?)
            }
            _ => continue,
        };
        if let Some(signature) = signature {
            work.visit(name.descendant_count())?;
            members.push(Member {
                name: property_name(source, name),
                kind,
                separator,
                signature,
            });
        }
        if member.kind() == "method_definition"
            && source.text(name) == "constructor"
            && !children(member).any(|node| node.kind() == "static")
        {
            if let Some(params) = member.child_by_field_name("parameters") {
                parameter_properties(work, source, params, &mut members)?;
            }
        }
    }
    Ok(members)
}

fn parameter_properties(
    work: &mut Work,
    source: Source<'_>,
    params: Node<'_>,
    members: &mut Vec<Member>,
) -> Extracted {
    work.children(params)?;
    for param in named(params) {
        work.children(param)?;
        if restricted(source, param)
            || !children(param)
                .any(|node| matches!(node.kind(), "accessibility_modifier" | "readonly"))
        {
            continue;
        }
        let name = param
            .child_by_field_name("pattern")
            .or_else(|| param.child_by_field_name("name"));
        if let Some(name) = name.filter(|node| node.kind() == "identifier") {
            if let Some(signature) = binding(work, source, param)? {
                members.push(Member {
                    name: source.text(name).to_owned(),
                    kind: SymbolKind::Variable,
                    separator: ".",
                    signature,
                });
            }
        }
    }
    Ok(())
}

fn restricted(source: Source<'_>, node: Node<'_>) -> bool {
    named(node).any(|child| {
        child.kind() == "accessibility_modifier"
            && matches!(source.text(child), "private" | "protected")
    })
}

fn property_name(source: Source<'_>, node: Node<'_>) -> String {
    let text = source.text(node);
    if node.kind() == "string" {
        if let Ok(decoded) = serde_json::from_str::<String>(text) {
            return decoded;
        }
        if let Some(inner) = text.strip_prefix('\'').and_then(|s| s.strip_suffix('\'')) {
            return inner.to_owned();
        }
    }
    if node.kind() == "computed_property_name" {
        return source.signature(node).unwrap_or_else(|| text.to_owned());
    }
    text.to_owned()
}

fn export_value<'tree>(
    work: &mut Work,
    mut value: Node<'tree>,
) -> Result<Node<'tree>, SurfaceLimit> {
    while value.kind() == "parenthesized_expression" {
        work.children(value)?;
        let Some(inner) = named(value).next() else {
            break;
        };
        value = inner;
    }
    Ok(value)
}

fn binding_end(binding: Node<'_>) -> usize {
    children(binding)
        .find(|node| node.kind() == "=")
        .map_or(binding.end_byte(), |eq| eq.start_byte())
}

fn binding(
    work: &mut Work,
    source: Source<'_>,
    node: Node<'_>,
) -> Result<Option<String>, SurfaceLimit> {
    work.children(node)?;
    let ty = node.child_by_field_name("type");
    let end = binding_end(node);
    work.prefix(node, ty.map_or(end, |ty| ty.end_byte()))?;
    let value = if ty.is_some() {
        None
    } else {
        node.child_by_field_name("value")
            .map(|value| export_value(work, value))
            .transpose()?
    };
    if let Some(value) = value {
        match value.kind() {
            "arrow_function" | "function_expression" | "generator_function" | "class" => {
                work.header(value)?
            }
            "as_expression" => {
                work.children(value)?;
                if children(value).any(|child| child.kind() == "const") {
                    work.visit(value.descendant_count())?;
                } else if let Some(ty) = named(value).last() {
                    work.visit(ty.descendant_count())?;
                }
            }
            "type_assertion" => {
                work.children(value)?;
                if let Some(ty) = named(value).next() {
                    work.visit(ty.descendant_count())?;
                }
            }
            "new_expression" => {
                work.children(value)?;
                for field in ["constructor", "type_arguments"] {
                    if let Some(ty) = value.child_by_field_name(field) {
                        work.visit(ty.descendant_count())?;
                    }
                }
            }
            "unary_expression" => {
                work.children(value)?;
                if let Some(argument) = value.child_by_field_name("argument") {
                    export_value(work, argument)?;
                }
            }
            _ => (),
        }
    }
    Ok(binding_signature(source, end, node, ty, value)
        .or_else(|| binding_prefix(source, node, end)))
}

fn binding_prefix(source: Source<'_>, binding: Node<'_>, end: usize) -> Option<String> {
    source.prefix(binding, end)
}

fn binding_signature(
    source: Source<'_>,
    end: usize,
    binding: Node<'_>,
    ty: Option<Node<'_>>,
    value: Option<Node<'_>>,
) -> Option<String> {
    if let Some(ty) = ty {
        return source.prefix(binding, ty.end_byte());
    }
    let value = value?;
    let prefix = || binding_prefix(source, binding, end);
    if matches!(
        value.kind(),
        "arrow_function" | "function_expression" | "generator_function" | "class"
    ) {
        return Some(format!("{} = {}", prefix()?, source.header(value)?));
    }
    if value.kind() == "as_expression" {
        // An assertion supplies a type, except `as const`, whose literal
        // initializer is itself part of the type.
        let ty = if children(value).any(|node| node.kind() == "const") {
            return Some(format!("{} = {}", prefix()?, source.signature(value)?));
        } else {
            named(value).last()?
        };
        return Some(format!("{}: {}", prefix()?, source.signature(ty)?));
    }
    if value.kind() == "type_assertion" {
        let ty = named(named(value).next()?).next()?;
        return Some(format!("{}: {}", prefix()?, source.signature(ty)?));
    }
    let ty = match value.kind() {
        "number" if source.text(value).ends_with('n') => "bigint",
        "number" => "number",
        "string" | "template_string" => "string",
        "true" | "false" => "boolean",
        "null" => "null",
        "undefined" => "undefined",
        "array" => "Array",
        "object" => "object",
        "regex" => "RegExp",
        "unary_expression" => {
            let operator = value.child_by_field_name("operator")?.kind();
            match operator {
                "!" | "delete" => "boolean",
                "void" => "undefined",
                "typeof" => "string",
                "+" => "number",
                "-" | "~" => {
                    let operand = unparen(value.child_by_field_name("argument")?);
                    if operand.kind() != "number" {
                        return None;
                    }
                    if source.text(operand).ends_with('n') {
                        "bigint"
                    } else {
                        "number"
                    }
                }
                _ => return None,
            }
        }
        "new_expression" => {
            let constructor = value.child_by_field_name("constructor")?;
            let mut ty = source.signature(constructor)?;
            if let Some(args) = value.child_by_field_name("type_arguments") {
                ty.push_str(&source.signature(args)?);
            }
            return Some(format!("{}: {ty}", prefix()?));
        }
        _ => return None,
    };
    Some(format!("{}: {ty}", prefix()?))
}
