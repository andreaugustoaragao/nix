use std::path::Path;

use ast_grep_core::tree_sitter::LanguageExt;
use tree_sitter::{Node, Parser, Point};

use crate::SupportLang;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum MatchKind {
    Definition,
    Code,
    Comment,
    StringLiteral,
}

impl MatchKind {
    pub fn as_str(self) -> &'static str {
        match self {
            MatchKind::Definition => "definition",
            MatchKind::Code => "code",
            MatchKind::Comment => "comment",
            MatchKind::StringLiteral => "string",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScopeHeader {
    pub line: u64,
    pub text: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct LineTarget {
    pub line: u64,
    pub byte_col: usize,
    pub byte_end_col: usize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LineAstInfo {
    pub kind: MatchKind,
    pub scopes: Vec<ScopeHeader>,
}

pub fn analyze_lines(path: &Path, source: &str, targets: &[LineTarget]) -> Option<Vec<LineAstInfo>> {
    if targets.is_empty() {
        return Some(Vec::new());
    }
    let language = SupportLang::from_path(path)?;
    let mut parser = Parser::new();
    parser.set_language(&language.get_ts_language()).ok()?;
    let tree = parser.parse(source, None)?;
    let root = tree.root_node();

    let source_lines: Vec<&str> = source
        .split('\n')
        .map(|l| l.trim_end_matches('\r'))
        .collect();
    let mut line_start_bytes = Vec::with_capacity(source_lines.len());
    let mut offset = 0usize;
    for raw_line in source.split('\n') {
        line_start_bytes.push(offset);
        offset = offset.saturating_add(raw_line.len() + 1);
    }

    let mut out = Vec::with_capacity(targets.len());
    for target in targets {
        let row = target.line.saturating_sub(1) as usize;
        if target.line == 0 || row >= source_lines.len() {
            out.push(LineAstInfo {
                kind: MatchKind::Code,
                scopes: Vec::new(),
            });
            continue;
        }
        let line_str = source_lines[row];
        let line_byte_len = line_str.len();
        let start_col = target.byte_col.min(line_byte_len);
        let end_col = target.byte_end_col.clamp(start_col, line_byte_len);

        let line_bytes = line_str.as_bytes();
        let mut trimmed_start = start_col;
        while trimmed_start < end_col && matches!(line_bytes[trimmed_start], b' ' | b'\t') {
            trimmed_start += 1;
        }
        let mut trimmed_end = end_col;
        while trimmed_end > trimmed_start && matches!(line_bytes[trimmed_end - 1], b' ' | b'\t') {
            trimmed_end -= 1;
        }
        let (eff_start, eff_end) = if trimmed_start < trimmed_end {
            (trimmed_start, trimmed_end)
        } else {
            (start_col, end_col)
        };

        let start_point = Point {
            row,
            column: eff_start,
        };
        let end_point = Point {
            row,
            column: eff_end,
        };

        let node = root
            .descendant_for_point_range(start_point, end_point)
            .unwrap_or(root);

        let line_base = line_start_bytes.get(row).copied().unwrap_or(source.len());
        let match_start_byte = line_base.saturating_add(eff_start);
        let match_end_byte = line_base.saturating_add(eff_end);

        let kind = classify_node(node, source.as_bytes(), match_start_byte, match_end_byte);
        let scopes = collect_scopes(node, target.line, &source_lines, language);

        out.push(LineAstInfo { kind, scopes });
    }

    Some(out)
}

fn is_comment_kind(kind: &str) -> bool {
    matches!(
        kind,
        "comment"
            | "line_comment"
            | "block_comment"
            | "doc_comment"
            | "html_comment"
            | "multiline_comment"
            | "documentation_comment"
            | "documentation_block_comment"
            | "bracket_comment"
            | "js_comment"
            | "haddock"
            | "Comment"
            | "comment_statement"
    )
}

fn is_interpolation_kind(kind: &str) -> bool {
    matches!(
        kind,
        "template_substitution"
            | "interpolation"
            | "string_interpolation"
            | "interpolated_expression"
            | "interpolated_identifier"
            | "command_substitution"
            | "expansion"
            | "simple_expansion"
            | "arithmetic_expansion"
            | "interpolation_expression"
            | "template_interpolation"
    )
}

fn is_string_kind(kind: &str) -> bool {
    matches!(
        kind,
        "string"
            | "string_literal"
            | "interpreted_string_literal"
            | "raw_string_literal"
            | "template_string"
            | "string_expression"
            | "indented_string_expression"
            | "string_content"
            | "string_fragment"
    )
}

fn ranges_overlap(a_start: usize, a_end: usize, b_start: usize, b_end: usize) -> bool {
    if a_start == a_end {
        b_start <= a_start && a_start <= b_end
    } else if b_start == b_end {
        a_start <= b_start && b_start <= a_end
    } else {
        a_start < b_end && b_start < a_end
    }
}

fn node_overlaps_match(node: Node<'_>, match_start_byte: usize, match_end_byte: usize) -> bool {
    ranges_overlap(
        match_start_byte,
        match_end_byte,
        node.start_byte(),
        node.end_byte(),
    )
}

fn ts_binding_matches(node: Node<'_>, match_start_byte: usize, match_end_byte: usize) -> bool {
    match node.kind() {
        "identifier" | "shorthand_property_identifier_pattern" => {
            node_overlaps_match(node, match_start_byte, match_end_byte)
        }
        "object_pattern" | "array_pattern" | "rest_pattern" => {
            let mut cursor = node.walk();
            node.named_children(&mut cursor)
                .any(|child| ts_binding_matches(child, match_start_byte, match_end_byte))
        }
        "pair_pattern" => node
            .child_by_field_name("value")
            .is_some_and(|val| ts_binding_matches(val, match_start_byte, match_end_byte)),
        "assignment_pattern" | "object_assignment_pattern" => node
            .child_by_field_name("left")
            .is_some_and(|left| ts_binding_matches(left, match_start_byte, match_end_byte)),
        _ => false,
    }
}

fn go_spec_is_package_level(spec: Node<'_>, decl_kind: &str, list_kind: &str) -> bool {
    let Some(mut parent) = spec.parent() else {
        return false;
    };
    if parent.kind() == list_kind {
        let Some(outer) = parent.parent() else {
            return false;
        };
        parent = outer;
    }
    parent.kind() == decl_kind
        && parent
            .parent()
            .is_some_and(|grandparent| grandparent.kind() == "source_file")
}

fn node_matches_definition(
    decl: Node<'_>,
    source_bytes: &[u8],
    match_start_byte: usize,
    match_end_byte: usize,
) -> bool {
    let kind = decl.kind();
    match kind {
        // Rust
        "function_item"
        | "function_signature_item"
        | "struct_item"
        | "enum_item"
        | "trait_item"
        | "type_item"
        | "associated_type"
        | "const_item"
        | "static_item"
        | "mod_item"
        | "macro_definition"
        | "union_item"
        // TS / JS / Go
        | "function_declaration"
        | "generator_function_declaration"
        | "function_signature"
        | "method_definition"
        | "class_declaration"
        | "abstract_class_declaration"
        | "interface_declaration"
        | "type_alias_declaration"
        | "enum_declaration"
        | "internal_module"
        // Python
        | "function_definition"
        | "class_definition"
        // Go
        | "method_declaration"
        | "type_spec"
        | "type_alias" => decl
            .child_by_field_name("name")
            .is_some_and(|n| node_overlaps_match(n, match_start_byte, match_end_byte)),
        // Python type alias
        "type_alias_statement" => decl
            .child_by_field_name("left")
            .is_some_and(|n| node_overlaps_match(n, match_start_byte, match_end_byte)),
        // Python module-level assignment
        "assignment" => {
            let Some(expr_stmt) = decl.parent() else {
                return false;
            };
            if expr_stmt.kind() != "expression_statement"
                || !expr_stmt.parent().is_some_and(|p| p.kind() == "module")
            {
                return false;
            }
            decl.child_by_field_name("left")
                .is_some_and(|left| {
                    left.kind() == "identifier"
                        && node_overlaps_match(left, match_start_byte, match_end_byte)
                })
        }
        // Rust impl
        "impl_item" => {
            let Some(mut ty) = decl.child_by_field_name("type") else {
                return false;
            };
            loop {
                match ty.kind() {
                    "generic_type"
                    | "reference_type"
                    | "pointer_type"
                    | "slice_type"
                    | "bracketed_type" => {
                        let Some(inner) = ty.child_by_field_name("type") else {
                            return false;
                        };
                        ty = inner;
                    }
                    "array_type" => {
                        let Some(elem) = ty.child_by_field_name("element") else {
                            return false;
                        };
                        ty = elem;
                    }
                    "scoped_type_identifier" => {
                        let Some(name) = ty.child_by_field_name("name") else {
                            return false;
                        };
                        ty = name;
                    }
                    _ => break,
                }
            }
            if ty.kind() != "type_identifier"
                || !node_overlaps_match(ty, match_start_byte, match_end_byte)
            {
                return false;
            }
            if let Some(type_params) = decl.child_by_field_name("type_parameters")
                && let Ok(ty_text) = ty.utf8_text(source_bytes)
            {
                let mut cursor = type_params.walk();
                for tp in type_params.named_children(&mut cursor) {
                    let tp_ident = tp
                        .child_by_field_name("name")
                        .or_else(|| (tp.kind() == "type_identifier").then_some(tp));
                    if let Some(ident) = tp_ident
                        && ident.utf8_text(source_bytes).ok() == Some(ty_text)
                    {
                        return false;
                    }
                }
            }
            true
        }
        // Go package-level const
        "const_spec" => {
            if !go_spec_is_package_level(decl, "const_declaration", "const_spec_list") {
                return false;
            }
            let mut cursor = decl.walk();
            decl.children_by_field_name("name", &mut cursor)
                .any(|n| node_overlaps_match(n, match_start_byte, match_end_byte))
        }
        // Go package-level var
        "var_spec" => {
            if !go_spec_is_package_level(decl, "var_declaration", "var_spec_list") {
                return false;
            }
            let mut cursor = decl.walk();
            decl.children_by_field_name("name", &mut cursor)
                .any(|n| node_overlaps_match(n, match_start_byte, match_end_byte))
        }
        // Nix binding
        "binding" => decl
            .child_by_field_name("attrpath")
            .is_some_and(|n| node_overlaps_match(n, match_start_byte, match_end_byte)),
        // Top-level TS/JS variable declarator (not function-local let/var)
        "variable_declarator" => {
            let Some(lex) = decl.parent() else {
                return false;
            };
            if !matches!(lex.kind(), "lexical_declaration" | "variable_declaration") {
                return false;
            }
            let Some(scope) = lex.parent() else {
                return false;
            };
            if !matches!(
                scope.kind(),
                "program" | "export_statement" | "ambient_declaration"
            ) {
                return false;
            }
            decl.child_by_field_name("name")
                .is_some_and(|name| ts_binding_matches(name, match_start_byte, match_end_byte))
        }
        _ => false,
    }
}

fn classify_node(
    node: Node<'_>,
    source_bytes: &[u8],
    match_start_byte: usize,
    match_end_byte: usize,
) -> MatchKind {
    // 1. Comment check
    let mut cur = Some(node);
    while let Some(n) = cur {
        if is_comment_kind(n.kind()) {
            return MatchKind::Comment;
        }
        cur = n.parent();
    }

    // 2. String literal check (stopping at interpolation boundaries and excluding quoted member names)
    let mut cur = Some(node);
    while let Some(n) = cur {
        let k = n.kind();
        if is_interpolation_kind(k) {
            break;
        }
        if is_string_kind(k) {
            let mut str_node = n;
            while let Some(p) = str_node.parent() {
                if matches!(str_node.kind(), "string_content" | "string_fragment")
                    && is_string_kind(p.kind())
                {
                    str_node = p;
                } else {
                    break;
                }
            }
            let is_member_name = str_node.parent().is_some_and(|p| match p.kind() {
                "attrpath" => true,
                "method_definition"
                | "property_signature"
                | "method_signature"
                | "public_field_definition" => p.child_by_field_name("name") == Some(str_node),
                "field_definition" => p.child_by_field_name("property") == Some(str_node),
                _ => false,
            });
            if !is_member_name {
                return MatchKind::StringLiteral;
            }
        }
        cur = n.parent();
    }

    // 3. Definition check (stopping at interpolation boundaries)
    let mut cur = Some(node);
    while let Some(n) = cur {
        if is_interpolation_kind(n.kind()) {
            break;
        }
        if node_matches_definition(n, source_bytes, match_start_byte, match_end_byte) {
            return MatchKind::Definition;
        }
        cur = n.parent();
    }

    MatchKind::Code
}

fn named_decl_row(node: Node<'_>) -> usize {
    node.child_by_field_name("name")
        .map_or(node.start_position().row, |id| id.start_position().row)
}

fn scope_header_row(node: Node<'_>, language: SupportLang) -> Option<usize> {
    let kind = node.kind();
    match kind {
        // Rust
        "impl_item" => Some(node.start_position().row),
        "mod_item" | "trait_item" | "struct_item" | "enum_item" | "function_item" => {
            Some(named_decl_row(node))
        }
        // TS / JS
        "class_declaration"
        | "abstract_class_declaration"
        | "interface_declaration"
        | "function_declaration"
        | "generator_function_declaration"
        | "method_definition" => Some(named_decl_row(node)),
        "arrow_function" | "function_expression" | "generator_function" => {
            let parent = node.parent()?;
            match parent.kind() {
                "variable_declarator" | "public_field_definition" => Some(named_decl_row(parent)),
                "field_definition" => Some(
                    parent
                        .child_by_field_name("property")
                        .map_or(parent.start_position().row, |id| id.start_position().row),
                ),
                "pair" => Some(parent.start_position().row),
                _ => None,
            }
        }
        // Go
        "method_declaration" | "type_spec" => Some(named_decl_row(node)),
        // Python
        "class_definition" | "function_definition" => Some(named_decl_row(node)),
        // Nix
        "binding" => Some(node.start_position().row),
        // Generic fallback only for languages without explicit arms above
        _ if !matches!(
            language,
            SupportLang::Rust
                | SupportLang::TypeScript
                | SupportLang::Tsx
                | SupportLang::JavaScript
                | SupportLang::Go
                | SupportLang::Python
                | SupportLang::Nix
        ) =>
        {
            if !kind.contains("call")
                && !kind.contains("expression")
                && !kind.ends_with("_body")
                && !kind.ends_with("_clause")
                && !kind.ends_with("_heritage")
                && !kind.ends_with("_bounds")
                && !kind.ends_with("_pattern")
                && !kind.ends_with("_type")
                && !kind.ends_with("_list")
                && (kind.contains("function")
                    || kind.contains("method")
                    || kind.contains("class")
                    || kind.contains("struct")
                    || kind.contains("impl")
                    || kind.contains("trait")
                    || kind.contains("interface")
                    || kind.contains("module")
                    || kind.contains("namespace"))
            {
                Some(named_decl_row(node))
            } else {
                None
            }
        }
        _ => None,
    }
}

fn collect_scopes(
    node: Node<'_>,
    target_line: u64,
    source_lines: &[&str],
    language: SupportLang,
) -> Vec<ScopeHeader> {
    let mut inner_to_outer = Vec::new();
    let mut cur = node.parent();
    while let Some(n) = cur {
        if n.parent().is_none() {
            break;
        }
        if let Some(row) = scope_header_row(n, language) {
            let line = row as u64 + 1;
            if line < target_line
                && let Some(text) = source_lines.get(row)
            {
                inner_to_outer.push(ScopeHeader {
                    line,
                    text: (*text).to_string(),
                });
            }
        }
        cur = n.parent();
    }
    inner_to_outer.reverse();
    // Deduplicate by line number while preserving outer-to-inner order.
    let mut deduped: Vec<ScopeHeader> = Vec::with_capacity(inner_to_outer.len());
    for header in inner_to_outer {
        if deduped.last().is_some_and(|prev| prev.line == header.line) {
            continue;
        }
        if deduped.iter().any(|prev| prev.line == header.line) {
            continue;
        }
        deduped.push(header);
    }
    deduped
}

#[cfg(test)]
mod tests {
    use super::*;

    fn analyze_single(ext: &str, source: &str, line: u64, needle: &str) -> LineAstInfo {
        let path = Path::new("test").with_extension(ext);
        let line_str = source.split('\n').nth((line - 1) as usize).unwrap();
        let byte_col = line_str.find(needle).expect("needle not found on line");
        let byte_end_col = byte_col + needle.len();
        let res = analyze_lines(
            &path,
            source,
            &[LineTarget {
                line,
                byte_col,
                byte_end_col,
            }],
        )
        .expect("supported language");
        res.into_iter().next().unwrap()
    }

    #[test]
    fn rust_classification_and_scopes() {
        let src = "\
pub mod outer {
    pub struct Foo;
    impl Foo {
        // comment mentioning target
        pub fn target(&self, arg: i32) -> i32 {
            let s = \"string with target\";
            let local_target = 1;
            self.target(local_target)
        }
    }
}";
        // Line 2: struct Foo -> Definition, scope outer
        let def_struct = analyze_single("rs", src, 2, "Foo");
        assert_eq!(def_struct.kind, MatchKind::Definition);
        assert_eq!(def_struct.scopes.len(), 1);
        assert_eq!(def_struct.scopes[0].line, 1);

        // Line 3: impl Foo -> Definition
        let def_impl = analyze_single("rs", src, 3, "Foo");
        assert_eq!(def_impl.kind, MatchKind::Definition);

        // Line 4: // comment mentioning target -> Comment
        let cmt = analyze_single("rs", src, 4, "target");
        assert_eq!(cmt.kind, MatchKind::Comment);

        // Line 5: pub fn target -> Definition
        let def_fn = analyze_single("rs", src, 5, "target");
        assert_eq!(def_fn.kind, MatchKind::Definition);
        assert_eq!(
            def_fn.scopes.iter().map(|s| s.line).collect::<Vec<_>>(),
            vec![1, 3]
        );

        // Line 5: i32 return type -> Code (not Definition)
        let ret_ty = analyze_single("rs", src, 5, "i32");
        assert_eq!(ret_ty.kind, MatchKind::Code);

        // Line 6: string literal -> StringLiteral
        let str_lit = analyze_single("rs", src, 6, "target");
        assert_eq!(str_lit.kind, MatchKind::StringLiteral);

        // Line 8: call site -> Code, scopes [1, 3, 5]
        let call = analyze_single("rs", src, 8, "target");
        assert_eq!(call.kind, MatchKind::Code);
        assert_eq!(
            call.scopes.iter().map(|s| s.line).collect::<Vec<_>>(),
            vec![1, 3, 5]
        );
    }

    #[test]
    fn typescript_template_interpolation_and_scopes() {
        let src = "\
export const topHelper = () => {
  const localVar = 1;
  return `hello ${localVar} world`;
};
export class Widget {
  render() {
    // widget comment
    return topHelper();
  }
}";
        // Top-level const topHelper -> Definition
        let top_def = analyze_single("ts", src, 1, "topHelper");
        assert_eq!(top_def.kind, MatchKind::Definition);

        // Function-local const localVar -> Code (not Definition)
        let local_var = analyze_single("ts", src, 2, "localVar");
        assert_eq!(local_var.kind, MatchKind::Code);

        // Template string literal text -> StringLiteral
        let tpl_text = analyze_single("ts", src, 3, "hello");
        assert_eq!(tpl_text.kind, MatchKind::StringLiteral);

        // Inside ${localVar} interpolation -> Code (NOT StringLiteral)
        let tpl_interp = analyze_single("ts", src, 3, "localVar");
        assert_eq!(tpl_interp.kind, MatchKind::Code);
        assert_eq!(
            tpl_interp.scopes.iter().map(|s| s.line).collect::<Vec<_>>(),
            vec![1]
        );

        // Class method call -> Code, scopes [5, 6]
        let call = analyze_single("ts", src, 8, "topHelper");
        assert_eq!(call.kind, MatchKind::Code);
        assert_eq!(
            call.scopes.iter().map(|s| s.line).collect::<Vec<_>>(),
            vec![5, 6]
        );
    }

    #[test]
    fn go_classification_and_scopes() {
        let src = "\
package main

type Config struct {
    Name string
}

func (c *Config) Load(path string) error {
    // Load comment
    msg := \"Load string\"
    return nil
}";
        let ty = analyze_single("go", src, 3, "Config");
        assert_eq!(ty.kind, MatchKind::Definition);

        let meth = analyze_single("go", src, 7, "Load");
        assert_eq!(meth.kind, MatchKind::Definition);

        let cmt = analyze_single("go", src, 8, "Load");
        assert_eq!(cmt.kind, MatchKind::Comment);

        let lit = analyze_single("go", src, 9, "Load");
        assert_eq!(lit.kind, MatchKind::StringLiteral);
        assert_eq!(lit.scopes.iter().map(|s| s.line).collect::<Vec<_>>(), vec![7]);
    }

    #[test]
    fn python_fstring_and_scopes() {
        let src = "\
class Service:
    def handle(self, user_id):
        # handle comment
        msg = f\"user {user_id} ok\"
        return msg";
        let cls = analyze_single("py", src, 1, "Service");
        assert_eq!(cls.kind, MatchKind::Definition);

        let fn_def = analyze_single("py", src, 2, "handle");
        assert_eq!(fn_def.kind, MatchKind::Definition);

        let cmt = analyze_single("py", src, 3, "handle");
        assert_eq!(cmt.kind, MatchKind::Comment);

        let fstr_txt = analyze_single("py", src, 4, "user");
        assert_eq!(fstr_txt.kind, MatchKind::StringLiteral);

        let fstr_interp = analyze_single("py", src, 4, "user_id");
        assert_eq!(fstr_interp.kind, MatchKind::Code);
        assert_eq!(
            fstr_interp.scopes.iter().map(|s| s.line).collect::<Vec<_>>(),
            vec![1, 2]
        );
    }

    #[test]
    fn nix_bindings_and_interpolation() {
        let src = "\
{ pkgs }:
{
  # nix comment
  myPkg = pkgs.stdenv.mkDerivation {
    pname = \"hello-${pkgs.system}\";
  };
}";
        let b = analyze_single("nix", src, 4, "myPkg");
        assert_eq!(b.kind, MatchKind::Definition);

        let cmt = analyze_single("nix", src, 3, "nix");
        assert_eq!(cmt.kind, MatchKind::Comment);

        let lit = analyze_single("nix", src, 5, "hello");
        assert_eq!(lit.kind, MatchKind::StringLiteral);

        let interp = analyze_single("nix", src, 5, "system");
        assert_eq!(interp.kind, MatchKind::Code);
        // Should include binding lines 4 and 5? Wait: line 5 is pname binding itself, so < 5 is only line 4 (`myPkg = ...`), NOT anonymous attrset `{`!
        assert_eq!(
            interp.scopes.iter().map(|s| s.line).collect::<Vec<_>>(),
            vec![4]
        );
    }

    #[test]
    fn utf8_multibyte_byte_columns() {
        let src = "fn café() { let x = \"π\"; /* π */ }";
        let path = Path::new("utf8.rs");
        let fn_col = src.find("café").unwrap();
        let str_col = src.find('π').unwrap();
        let cmt_col = src.rfind('π').unwrap();
        let res = analyze_lines(
            path,
            src,
            &[
                LineTarget {
                    line: 1,
                    byte_col: fn_col,
                    byte_end_col: fn_col + "café".len(),
                },
                LineTarget {
                    line: 1,
                    byte_col: str_col,
                    byte_end_col: str_col + "π".len(),
                },
                LineTarget {
                    line: 1,
                    byte_col: cmt_col,
                    byte_end_col: cmt_col + "π".len(),
                },
            ],
        )
        .unwrap();
        assert_eq!(res[0].kind, MatchKind::Definition);
        assert_eq!(res[1].kind, MatchKind::StringLiteral);
        assert_eq!(res[2].kind, MatchKind::Comment);
    }

    #[test]
    fn unsupported_extension_returns_none() {
        let unsupported = analyze_lines(
            Path::new("notes.unknownext"),
            "hello",
            &[LineTarget {
                line: 1,
                byte_col: 0,
                byte_end_col: 5,
            }],
        );
        assert!(unsupported.is_none());
    }

    #[test]
    fn rust_impl_generic_and_scoped_type() {
        let src = "\
struct Wrapper<T>(T);
struct Target;
mod inner {
    pub struct Scoped<T>(T);
}
impl Wrapper<Target> {}
impl inner::Scoped<Target> {}
";
        let w = analyze_single("rs", src, 6, "Wrapper");
        assert_eq!(w.kind, MatchKind::Definition);

        let t = analyze_single("rs", src, 6, "Target");
        assert_eq!(t.kind, MatchKind::Code);

        let s = analyze_single("rs", src, 7, "Scoped");
        assert_eq!(s.kind, MatchKind::Definition);

        let t2 = analyze_single("rs", src, 7, "Target");
        assert_eq!(t2.kind, MatchKind::Code);
    }

    #[test]
    fn go_package_var_and_js_function_expression_scopes() {
        let go_src = "\
package main

var GlobalVar = 1

func helper() {
    var localVar = 2
    _ = localVar
}
";
        let g = analyze_single("go", go_src, 3, "GlobalVar");
        assert_eq!(g.kind, MatchKind::Definition);
        let l = analyze_single("go", go_src, 6, "localVar");
        assert_eq!(l.kind, MatchKind::Code);

        let js_src = "\
const fnExpr = function() {
  return targetCall();
};
const genExpr = function*() {
  yield targetCall();
};
";
        let c1 = analyze_single("js", js_src, 2, "targetCall");
        assert_eq!(c1.scopes.iter().map(|s| s.line).collect::<Vec<_>>(), vec![1]);
        let c2 = analyze_single("js", js_src, 5, "targetCall");
        assert_eq!(c2.scopes.iter().map(|s| s.line).collect::<Vec<_>>(), vec![4]);
    }

    #[test]
    fn python_no_module_scope_and_module_assignments() {
        let py_src = "\
import os

MODULE_CONST = 42
type Alias = int

def helper():
    local_var = os.getcwd()
    return local_var
";
        let call = analyze_single("py", py_src, 7, "getcwd");
        assert_eq!(call.scopes.iter().map(|s| s.line).collect::<Vec<_>>(), vec![6]);
        let mc = analyze_single("py", py_src, 3, "MODULE_CONST");
        assert_eq!(mc.kind, MatchKind::Definition);
        let ta = analyze_single("py", py_src, 4, "Alias");
        assert_eq!(ta.kind, MatchKind::Definition);
        let lv = analyze_single("py", py_src, 7, "local_var");
        assert_eq!(lv.kind, MatchKind::Code);
    }

    #[test]
    fn ts_multiline_class_decorated_method_and_destructuring() {
        let ts_src = "\
export const { srcKey: destVar = helperCall() } = getObj();
export class Service
  implements Runnable {
  @Log
  run() {
    return destVar;
  }
}
";
        assert_eq!(analyze_single("ts", ts_src, 1, "destVar").kind, MatchKind::Definition);
        assert_eq!(analyze_single("ts", ts_src, 1, "srcKey").kind, MatchKind::Code);
        assert_eq!(analyze_single("ts", ts_src, 1, "helperCall").kind, MatchKind::Code);
        assert_eq!(analyze_single("ts", ts_src, 1, "getObj").kind, MatchKind::Code);

        let body = analyze_single("ts", ts_src, 6, "destVar");
        assert_eq!(
            body.scopes.iter().map(|s| s.line).collect::<Vec<_>>(),
            vec![2, 5]
        );
    }

    #[test]
    fn go_grouped_var_type_alias_and_multi_const() {
        let go_src = "\
package main

var (
    GroupedVar = 1
)

type MyAlias = string

const A, B = 1, 2
";
        assert_eq!(analyze_single("go", go_src, 4, "GroupedVar").kind, MatchKind::Definition);
        assert_eq!(analyze_single("go", go_src, 7, "MyAlias").kind, MatchKind::Definition);
        assert_eq!(analyze_single("go", go_src, 9, "A").kind, MatchKind::Definition);
        assert_eq!(analyze_single("go", go_src, 9, "B").kind, MatchKind::Definition);
    }

    #[test]
    fn rust_impl_ref_type_and_blanket_type_param() {
        let rs_src = "\
struct MyType<T>(T);
struct TypeArg;
trait Trait {}
impl Trait for &MyType<TypeArg> {}
impl<T> Trait for T {}
";
        assert_eq!(analyze_single("rs", rs_src, 4, "MyType").kind, MatchKind::Definition);
        assert_eq!(analyze_single("rs", rs_src, 4, "TypeArg").kind, MatchKind::Code);
        assert_eq!(analyze_single("rs", rs_src, 5, "T").kind, MatchKind::Code);
    }

    #[test]
    fn nix_quoted_and_interpolated_attrpath() {
        let nix_src = "\
{
  services.\"matrix-synapse\".enable = true;
  services.${dynService}.enable = true;
}
";
        assert_eq!(
            analyze_single("nix", nix_src, 2, "matrix-synapse").kind,
            MatchKind::Definition
        );
        assert_eq!(
            analyze_single("nix", nix_src, 3, "dynService").kind,
            MatchKind::Code
        );
    }

    #[test]
    fn indented_comment_line_leading_whitespace_trimmed() {
        let rs_src = "fn f() {\n    // TODO: fix\n}\n";
        let res = analyze_lines(
            Path::new("test.rs"),
            rs_src,
            &[LineTarget {
                line: 2,
                byte_col: 0,
                byte_end_col: "    // TODO".len(),
            }],
        )
        .unwrap();
        assert_eq!(res[0].kind, MatchKind::Comment);
    }

    #[test]
    fn ts_class_field_string_initializer_and_decorated_arrow_field() {
        let ts_src = "\
class Config {
  url = \"https://example.com\";
  @Log
  run = (x: number) => {
    return x;
  };
}
";
        let url_info = analyze_single("ts", ts_src, 2, "https://example.com");
        assert_eq!(url_info.kind, MatchKind::StringLiteral);

        let body_info = analyze_single("ts", ts_src, 5, "return");
        let scope_lines: Vec<u64> = body_info.scopes.iter().map(|s| s.line).collect();
        assert_eq!(scope_lines, vec![1, 4]);

        let header_info = analyze_single("ts", ts_src, 4, "run");
        let header_scopes: Vec<u64> = header_info.scopes.iter().map(|s| s.line).collect();
        assert_eq!(header_scopes, vec![1]);
    }
}
