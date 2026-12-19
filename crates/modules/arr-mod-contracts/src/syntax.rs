use tree_sitter::{Node, TreeCursor};

pub(crate) fn children(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    let mut cursor = node.walk();
    let mut next = cursor.goto_first_child();
    std::iter::from_fn(move || {
        if !next {
            return None;
        }
        let child = cursor.node();
        next = cursor.goto_next_sibling();
        Some(child)
    })
}

pub(crate) fn named(node: Node<'_>) -> impl Iterator<Item = Node<'_>> {
    children(node).filter(|child| child.is_named() && !child.is_extra())
}

pub(crate) fn within_depth(root: Node<'_>) -> bool {
    let mut cursor = root.walk();
    while advance(&mut cursor, true) {
        if cursor.depth() > 256 {
            return false;
        }
    }
    true
}

fn advance(cursor: &mut TreeCursor<'_>, descend: bool) -> bool {
    if descend && cursor.goto_first_child() {
        return true;
    }
    loop {
        if cursor.goto_next_sibling() {
            return true;
        }
        if !cursor.goto_parent() {
            return false;
        }
    }
}

pub(crate) fn qualify(scope: &str, separator: &str, name: &str) -> String {
    if scope.is_empty() {
        name.to_owned()
    } else {
        format!("{scope}{separator}{name}")
    }
}

pub(crate) fn unparen(mut node: Node<'_>) -> Node<'_> {
    while node.kind() == "parenthesized_expression" {
        let Some(child) = named(node).next() else {
            break;
        };
        node = child;
    }
    node
}

#[derive(Clone, Copy)]
pub(crate) struct Source<'a>(pub &'a str);

impl<'a> Source<'a> {
    pub(crate) fn text(self, node: Node<'_>) -> &'a str {
        self.0.get(node.byte_range()).unwrap_or_default()
    }

    pub(crate) fn name(self, node: Node<'_>) -> Option<&'a str> {
        let name = node.child_by_field_name("name")?;
        (!name.has_error()).then(|| self.text(name))
    }

    pub(crate) fn header(self, node: Node<'_>) -> Option<String> {
        self.prefix(
            node,
            node.child_by_field_name("body")
                .map_or(node.end_byte(), |body| body.start_byte()),
        )
    }

    pub(crate) fn signature(self, node: Node<'_>) -> Option<String> {
        self.prefix(node, node.end_byte())
    }

    pub(crate) fn prefix(self, root: Node<'_>, end: usize) -> Option<String> {
        // Walk only the signature tokens. Deriving spaces from the tokens,
        // not the source gaps, makes comments and formatting invisible.
        let mut out = String::new();
        let mut prev = None;
        let mut cursor = root.walk();
        let mut parents: Vec<Node<'_>> = Vec::new();
        loop {
            let node = cursor.node();
            if (node.is_error() || node.is_missing()) && node.start_byte() <= end {
                return None;
            }
            if node.start_byte() >= end {
                break;
            }
            let literal = matches!(
                node.kind(),
                "string_literal"
                    | "raw_string_literal"
                    | "char_literal"
                    | "byte_string_literal"
                    | "raw_byte_string_literal"
                    | "string_content"
                    | "regex"
                    | "lifetime"
            );
            let descend = !node.is_extra() && node.child_count() != 0 && !literal;
            if !descend && !node.is_extra() && node.end_byte() <= end {
                if node.has_error() {
                    return None;
                }
                let text = self.text(node);
                if !text.is_empty() {
                    let tok = Token::new(text, node, parents.last().copied());
                    if prev.is_some_and(|prev| space_between(prev, tok)) {
                        out.push(' ');
                    }
                    out.push_str(text);
                    prev = Some(tok);
                }
            }
            if descend {
                parents.push(node);
            }
            if !advance(&mut cursor, descend) {
                break;
            }
            parents.truncate(cursor.depth() as usize);
        }
        out.truncate(out.trim_end_matches([' ', ';']).len());
        (!out.is_empty()).then_some(out)
    }
}

#[derive(Clone, Copy)]
struct Token<'a> {
    text: &'a str,
    parent: &'static str,
    join_left: bool,
    join_right: bool,
}

impl<'a> Token<'a> {
    fn new(text: &'a str, node: Node<'_>, parent: Option<Node<'_>>) -> Self {
        let parent_kind = parent.map_or("", |parent| parent.kind());
        let (join_left, join_right) = match (parent_kind, parent) {
            ("string" | "template_string" | "format_specifier", Some(parent)) => (
                node.start_byte() != parent.start_byte() || parent_kind == "format_specifier",
                node.end_byte() != parent.end_byte(),
            ),
            ("template_substitution" | "interpolation" | "format_expression", _)
                if matches!(node.kind(), "${" | "{" | "}" | "type_conversion") =>
            {
                (true, true)
            }
            _ => (false, false),
        };
        Self {
            text,
            parent: parent_kind,
            join_left,
            join_right,
        }
    }
}

fn space_between(left: Token<'_>, right: Token<'_>) -> bool {
    if left.join_right || right.join_left {
        return false;
    }
    let angle = |t: Token<'_>| {
        matches!(
            t.parent,
            "type_parameters" | "type_arguments" | "bracketed_type"
        )
    };
    match (left.text, right.text) {
        ("{", "}") => false,
        (_, ")" | "]" | "," | ";" | ":" | "::" | "." | "?." | "?") => false,
        ("(" | "[" | "::" | "." | "?." | "@" | "...", _) => false,
        ("<", _) if angle(left) => false,
        (_, ">") if angle(right) => false,
        (_, "<") if angle(right) => matches!(
            left.text,
            "=" | "=>" | "->" | ":" | "," | "return" | "export" | "default"
        ),
        ("&", _)
            if matches!(
                left.parent,
                "reference_type" | "self_parameter" | "reference_pattern"
            ) =>
        {
            false
        }
        ("*", _)
            if matches!(
                left.parent,
                "pointer_type" | "list_splat_pattern" | "dictionary_splat_pattern"
            ) =>
        {
            false
        }
        ("**", _) if left.parent == "dictionary_splat_pattern" => false,
        (_, "(") => matches!(
            left.text,
            "=" | "=>" | "->" | ":" | "," | "|" | "&" | "in" | "return" | "where"
        ),
        (_, "[")
            if matches!(
                right.parent,
                "subscript"
                    | "index_expression"
                    | "subscript_expression"
                    | "array_type"
                    | "type_parameter"
            ) =>
        {
            !matches!(left.text.chars().last(), Some(c) if c.is_alphanumeric() || c == '_' || matches!(c, ')' | ']' | '>'))
        }
        _ => true,
    }
}
