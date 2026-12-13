import path from "node:path";

export type SourceTokenKind = "ident" | "string" | "template" | "number" | "punct" | "symbol";

export interface SourceToken {
  kind: SourceTokenKind;
  value: string;
  line: number;
  start: number;
  end: number;
}

export interface AstScreenEntry {
  name: string;
  file: string;
  line: number;
  confidence: number;
}

export interface AstRouteEntry {
  route: string;
  target?: string;
  file: string;
  line: number;
  confidence: number;
}

export interface AstTransitionEntry {
  from?: string;
  to: string;
  trigger: string;
  file: string;
  line: number;
  confidence: number;
}

export interface AstVisibleTextEntry {
  text: string;
  file: string;
  line: number;
}

export interface AstI18nReference {
  key: string;
  line: number;
}

export interface AstFlowExtraction {
  screens: AstScreenEntry[];
  routes: AstRouteEntry[];
  transitions: AstTransitionEntry[];
  visibleTexts: AstVisibleTextEntry[];
  i18nReferences: AstI18nReference[];
  constants: Record<string, string>;
}

export type SymbolTable = Record<string, string> | ReadonlyMap<string, string>;

interface ScreenSpan {
  name: string;
  line: number;
  startToken: number;
  endToken?: number;
}

const NESTED_BLOCK_COMMENT_EXTS = new Set([".swift", ".kt", ".dart"]);
const JS_FAMILY_EXTS = new Set([".js", ".jsx", ".ts", ".tsx"]);
const PUNCT_CHARS = new Set(["(", ")", "{", "}", "[", "]", ",", ";", ":", "."]);
const TWO_CHAR_SYMBOLS = new Set(["=>", "->", "::", "==", "!=", "<=", ">=", "&&", "||", "??"]);
const REGEX_PREV_KEYWORDS = new Set([
  "return",
  "case",
  "throw",
  "in",
  "of",
  "typeof",
  "void",
  "delete",
  "new",
  "yield",
  "await",
  "else",
  "do"
]);

const FLUTTER_WIDGET_BASES = new Set([
  "StatelessWidget",
  "StatefulWidget",
  "ConsumerWidget",
  "ConsumerStatefulWidget",
  "HookWidget",
  "HookConsumerWidget"
]);

const ANDROID_SCREEN_BASES = new Set([
  "Activity",
  "AppCompatActivity",
  "ComponentActivity",
  "FragmentActivity",
  "Fragment",
  "DialogFragment",
  "BottomSheetDialogFragment",
  "PreferenceFragmentCompat"
]);

const UIKIT_CONTROLLER_BASES = new Set([
  "UIViewController",
  "UITableViewController",
  "UICollectionViewController",
  "UINavigationController",
  "UITabBarController"
]);

const RN_STATIC_NAVIGATOR_FACTORIES = new Set([
  "createNativeStackNavigator",
  "createStackNavigator",
  "createBottomTabNavigator",
  "createDrawerNavigator",
  "createMaterialTopTabNavigator"
]);

const RN_NAVIGATOR_PREFIXES = new Set([
  "Stack",
  "Tab",
  "Drawer",
  "NativeStack",
  "BottomTab",
  "MaterialTopTab"
]);

const FLUTTER_PAGE_WRAPPERS = new Set([
  "MaterialPage",
  "CupertinoPage",
  "NoTransitionPage",
  "CustomTransitionPage",
  "MaterialPageRoute",
  "CupertinoPageRoute",
  "PageRouteBuilder"
]);

const VISIBLE_TEXT_PROPS = new Set([
  "title",
  "label",
  "labelText",
  "hintText",
  "semanticLabel",
  "contentDescription",
  "accessibilityLabel",
  "placeholder"
]);

const ROUTE_TARGET_EXCLUSIONS = new Set([
  "Color",
  "TextStyle",
  "Icon",
  "EdgeInsets",
  "BorderRadius"
]);

const SYMBOL_ACCESSOR_SUFFIXES = new Set(["route", "path", "rawValue", "name"]);

const DECLARATION_KEYWORDS = new Set(["const", "final", "val", "let", "var"]);
const MODIFIER_KEYWORDS = new Set([
  "export",
  "default",
  "public",
  "private",
  "protected",
  "internal",
  "open",
  "static",
  "readonly",
  "late",
  "override",
  "sealed",
  "abstract",
  "data",
  "inline",
  "external",
  "suspend",
  "async",
  "fileprivate"
]);

/**
 * Zero-dependency lexical tokenizer for Dart, TS/TSX, JS/JSX, Kotlin, Java, and Swift.
 * Skips line and block comments (including nested block comments for Swift/Kotlin/Dart)
 * and produces tokens with 1-based line numbers.
 */
export function tokenizeSource(content: string, ext: string): SourceToken[] {
  const normalizedExt = normalizeExt(ext);
  const supportsNestedComments = NESTED_BLOCK_COMMENT_EXTS.has(normalizedExt);
  const isSwift = normalizedExt === ".swift";
  const isDart = normalizedExt === ".dart";
  const isKotlin = normalizedExt === ".kt";
  const isJsFamily = JS_FAMILY_EXTS.has(normalizedExt);

  const tokens: SourceToken[] = [];
  const length = content.length;
  let index = 0;
  let line = 1;

  while (index < length) {
    const ch = content[index];

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\f" || ch === "\v") {
      index += 1;
      continue;
    }
    if (ch === "\n") {
      line += 1;
      index += 1;
      continue;
    }

    // Line comment //
    if (ch === "/" && content[index + 1] === "/") {
      index += 2;
      while (index < length && content[index] !== "\n") {
        index += 1;
      }
      continue;
    }

    // Block comment /* ... */
    if (ch === "/" && content[index + 1] === "*") {
      index += 2;
      let depth = 1;
      while (index < length && depth > 0) {
        if (supportsNestedComments && content[index] === "/" && content[index + 1] === "*") {
          depth += 1;
          index += 2;
          continue;
        }
        if (content[index] === "*" && content[index + 1] === "/") {
          depth -= 1;
          index += 2;
          continue;
        }
        if (content[index] === "\n") line += 1;
        index += 1;
      }
      continue;
    }

    // JS/TS regex literal (same-line, backtrack-safe)
    if (isJsFamily && ch === "/" && canStartJsRegex(tokens)) {
      const regexEnd = scanJsRegexLiteral(content, index);
      if (regexEnd > index) {
        tokens.push({
          kind: "symbol",
          value: content.slice(index, regexEnd),
          line,
          start: index,
          end: regexEnd
        });
        index = regexEnd;
        continue;
      }
    }

    // Dart raw strings: r'...', r"...", r'''...''', r"""..."""
    if (
      isDart &&
      ch === "r" &&
      (content[index + 1] === "'" || content[index + 1] === '"') &&
      !isIdentPart(content[index - 1] ?? "")
    ) {
      const quote = content[index + 1];
      const start = index;
      const startLine = line;
      const isTriple = content[index + 2] === quote && content[index + 3] === quote;
      if (isTriple) {
        const scanned = scanTripleQuoted(content, index + 1, quote, true, line);
        tokens.push({
          kind: "string",
          value: scanned.value,
          line: startLine,
          start,
          end: scanned.nextIndex
        });
        index = scanned.nextIndex;
        line = scanned.nextLine;
        continue;
      }
      const scanned = scanSingleLineString(content, index + 1, quote, true);
      if (scanned) {
        tokens.push({
          kind: "string",
          value: scanned.value,
          line: startLine,
          start,
          end: scanned.nextIndex
        });
        index = scanned.nextIndex;
        continue;
      }
    }

    // Triple-quoted strings: """...""" or '''...'''
    if (
      (ch === '"' && content[index + 1] === '"' && content[index + 2] === '"') ||
      (ch === "'" && !isSwift && content[index + 1] === "'" && content[index + 2] === "'")
    ) {
      const start = index;
      const startLine = line;
      const scanned = scanTripleQuoted(content, index, ch, isKotlin, line);
      tokens.push({
        kind: "string",
        value: scanned.value,
        line: startLine,
        start,
        end: scanned.nextIndex
      });
      index = scanned.nextIndex;
      line = scanned.nextLine;
      continue;
    }

    // Double-quoted or single-quoted string
    if (ch === '"' || (ch === "'" && !isSwift)) {
      const start = index;
      const startLine = line;
      const scanned = scanSingleLineString(content, index, ch, false);
      if (scanned) {
        tokens.push({
          kind: "string",
          value: scanned.value,
          line: startLine,
          start,
          end: scanned.nextIndex
        });
        index = scanned.nextIndex;
        continue;
      }
      // Unclosed quote on this line (e.g. apostrophe in JSX text like <Text>Don't</Text>):
      // emit as symbol instead of swallowing subsequent lines.
      tokens.push({
        kind: "symbol",
        value: ch,
        line: startLine,
        start,
        end: start + 1
      });
      index += 1;
      continue;
    }

    // JS/TS template string `...`
    if (ch === "`" && isJsFamily) {
      const start = index;
      const startLine = line;
      const scanned = scanTemplateString(content, index, line);
      tokens.push({
        kind: "template",
        value: scanned.value,
        line: startLine,
        start,
        end: scanned.nextIndex
      });
      index = scanned.nextIndex;
      line = scanned.nextLine;
      continue;
    }

    // Number literal
    if (isDigit(ch) || (ch === "." && isDigit(content[index + 1] ?? ""))) {
      const start = index;
      if (ch === "0" && (content[index + 1] === "x" || content[index + 1] === "X")) {
        index += 2;
        while (index < length && /[0-9a-fA-F_]/.test(content[index])) index += 1;
      } else {
        while (index < length && /[0-9_]/.test(content[index])) index += 1;
        if (content[index] === "." && isDigit(content[index + 1] ?? "")) {
          index += 1;
          while (index < length && /[0-9_]/.test(content[index])) index += 1;
        }
        if (content[index] === "e" || content[index] === "E") {
          const next = content[index + 1];
          const expStart = next === "+" || next === "-" ? index + 2 : index + 1;
          if (isDigit(content[expStart] ?? "")) {
            index = expStart;
            while (index < length && /[0-9_]/.test(content[index])) index += 1;
          }
        }
      }
      tokens.push({
        kind: "number",
        value: content.slice(start, index),
        line,
        start,
        end: index
      });
      continue;
    }

    // Identifier (Unicode-aware so Turkish/i18n JSX text and identifiers tokenize cleanly)
    if (isIdentStart(ch)) {
      const start = index;
      index += 1;
      while (index < length && isIdentPart(content[index])) {
        index += 1;
      }
      tokens.push({
        kind: "ident",
        value: content.slice(start, index),
        line,
        start,
        end: index
      });
      continue;
    }

    // Two-character symbols
    const pair = content.slice(index, index + 2);
    if (TWO_CHAR_SYMBOLS.has(pair)) {
      tokens.push({
        kind: "symbol",
        value: pair,
        line,
        start: index,
        end: index + 2
      });
      index += 2;
      continue;
    }

    // Structural punctuation
    if (PUNCT_CHARS.has(ch)) {
      tokens.push({
        kind: "punct",
        value: ch,
        line,
        start: index,
        end: index + 1
      });
      index += 1;
      continue;
    }

    // Fallback single-character symbol
    tokens.push({
      kind: "symbol",
      value: ch,
      line,
      start: index,
      end: index + 1
    });
    index += 1;
  }

  return tokens;
}

/**
 * Extract top-level and scoped string constants (classes, objects, enums, object literals)
 * into a flat lookup table mapping both qualified (`Routes.profile`) and bare (`profile`)
 * names to resolved string literals.
 */
export function extractStringConstants(tokens: SourceToken[]): Record<string, string> {
  const qualified: Record<string, string> = {};
  const bare: Record<string, string> = {};

  interface ScopeEntry {
    kind: "type" | "enum" | "block";
    name?: string;
    isStringEnum?: boolean;
  }

  const scopes: ScopeEntry[] = [];
  let pendingScope: ScopeEntry | undefined;
  let parenDepth = 0;

  const currentTypePrefix = (): string[] => {
    // Only treat bindings directly inside type/enum scopes (not inside method/block bodies) as members.
    if (scopes.some((scope) => scope.kind === "block")) return [];
    return scopes
      .filter((scope) => (scope.kind === "type" || scope.kind === "enum") && scope.name)
      .map((scope) => scope.name as string);
  };

  const currentEnumScope = (): ScopeEntry | undefined => {
    const top = scopes[scopes.length - 1];
    return top?.kind === "enum" ? top : undefined;
  };

  const recordBinding = (
    prefix: string[],
    name: string,
    value: string,
    extraSuffixes: string[] = []
  ): void => {
    if (!name || !isSafeRecordKey(name)) return;
    if (prefix.length > 0) {
      const fullKey = [...prefix, name].join(".");
      if (isSafeRecordKey(fullKey) && !hasOwn(qualified, fullKey)) {
        qualified[fullKey] = value;
      }
      for (const suffix of extraSuffixes) {
        const suffixedKey = `${fullKey}.${suffix}`;
        if (isSafeRecordKey(suffixedKey) && !hasOwn(qualified, suffixedKey)) {
          qualified[suffixedKey] = value;
        }
      }
    }
    if (!hasOwn(bare, name)) {
      bare[name] = value;
    }
  };

  const currentLookup = (): Record<string, string> => ({ ...bare, ...qualified });

  let index = 0;
  while (index < tokens.length) {
    const tok = tokens[index];

    if (tok.kind === "punct" && tok.value === "(") {
      parenDepth += 1;
      index += 1;
      continue;
    }
    if (tok.kind === "punct" && tok.value === ")") {
      parenDepth = Math.max(0, parenDepth - 1);
      index += 1;
      continue;
    }

    if (tok.kind === "punct" && tok.value === "{") {
      if (pendingScope) {
        scopes.push(pendingScope);
        pendingScope = undefined;
      } else {
        scopes.push({ kind: "block" });
      }
      index += 1;
      continue;
    }

    if (tok.kind === "punct" && tok.value === "}") {
      scopes.pop();
      pendingScope = undefined;
      index += 1;
      continue;
    }

    // Companion object keeps enclosing class scope name
    if (
      tok.kind === "ident" &&
      tok.value === "companion" &&
      tokens[index + 1]?.kind === "ident" &&
      tokens[index + 1]?.value === "object"
    ) {
      const next = tokens[index + 2];
      if (next?.kind === "ident") {
        pendingScope = { kind: "type", name: undefined };
        index += 3;
      } else {
        pendingScope = { kind: "type", name: undefined };
        index += 2;
      }
      continue;
    }

    // Enum declaration: Swift `enum AppRoute: String { ... }`, TS `enum AppRoutes { ... }`,
    // Kotlin `enum class Destinations(val route: String) { ... }`, Dart `enum AppRoute { ... }`
    if (tok.kind === "ident" && tok.value === "enum") {
      let cursor = index + 1;
      if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "class") {
        cursor += 1;
      }
      const nameTok = tokens[cursor];
      if (nameTok?.kind === "ident") {
        const headerBrace = findNextAtSameParen(tokens, cursor + 1, "{");
        let isStringEnum = false;
        if (headerBrace > cursor) {
          for (let h = cursor + 1; h < headerBrace; h += 1) {
            if (tokens[h].kind === "ident" && tokens[h].value === "String") {
              isStringEnum = true;
              break;
            }
          }
        }
        pendingScope = { kind: "enum", name: nameTok.value, isStringEnum };
        index = cursor + 1;
        continue;
      }
    }

    // Class / struct / object / interface declaration
    if (
      tok.kind === "ident" &&
      (tok.value === "class" ||
        tok.value === "struct" ||
        tok.value === "object" ||
        tok.value === "interface")
    ) {
      const nameTok = tokens[index + 1];
      if (nameTok?.kind === "ident") {
        const parentPrefix = currentTypePrefix();
        // Check Kotlin sealed subclass single-line syntax: `object Home : Screen("home")`
        const colonIdx = findHeaderTokenBeforeBraceOrStmt(tokens, index + 2, ":");
        if (colonIdx > 0 && parentPrefix.length > 0) {
          const superCallOpen = findHeaderTokenBeforeBraceOrStmt(tokens, colonIdx + 1, "(");
          if (superCallOpen > 0) {
            const superCallClose = findMatchingDelimiter(tokens, superCallOpen, "(", ")");
            if (superCallClose > superCallOpen) {
              const firstArg = firstTopLevelArgRange(tokens, superCallOpen + 1, superCallClose);
              if (firstArg) {
                const resolved = resolveExpressionString(
                  tokens,
                  firstArg.start,
                  firstArg.end,
                  currentLookup()
                );
                if (resolved !== undefined) {
                  recordBinding(parentPrefix, nameTok.value, resolved, ["route", "path"]);
                }
              }
            }
          }
        }

        // Only set pendingScope if a `{` follows on this declaration header
        const nextBrace = findHeaderTokenBeforeStmtEnd(tokens, index + 2, "{");
        if (nextBrace > 0) {
          pendingScope = { kind: "type", name: nameTok.value };
        }
        index += 2;
        continue;
      }
    }

    // Inside enum body
    const enumScope = currentEnumScope();
    if (enumScope && enumScope.name && parenDepth === 0) {
      const enumPrefix = currentTypePrefix();

      // Swift `case settings = "settings", profile = "profile"` or `case home` (String enum)
      if (tok.kind === "ident" && tok.value === "case") {
        let cursor = index + 1;
        while (cursor < tokens.length) {
          const caseName = tokens[cursor];
          if (!caseName || caseName.kind !== "ident") break;
          cursor += 1;
          if (tokens[cursor]?.kind === "symbol" && tokens[cursor]?.value === "=") {
            const exprStart = cursor + 1;
            const exprEnd = findExprEnd(tokens, exprStart, [",", ";", "}"]);
            const resolved = resolveExpressionString(tokens, exprStart, exprEnd, currentLookup());
            if (resolved !== undefined) {
              recordBinding(enumPrefix, caseName.value, resolved, ["rawValue"]);
            }
            cursor = exprEnd;
          } else if (enumScope.isStringEnum) {
            // Swift implicit String rawValue defaults to case name
            recordBinding(enumPrefix, caseName.value, caseName.value, ["rawValue"]);
          }
          if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === ",") {
            cursor += 1;
            continue;
          }
          break;
        }
        index = cursor;
        continue;
      }

      // TS enum member: `Home = "/home"`
      if (
        tok.kind === "ident" &&
        !DECLARATION_KEYWORDS.has(tok.value) &&
        !MODIFIER_KEYWORDS.has(tok.value) &&
        tokens[index + 1]?.kind === "symbol" &&
        tokens[index + 1]?.value === "="
      ) {
        const exprStart = index + 2;
        const exprEnd = findExprEnd(tokens, exprStart, [",", ";", "}"]);
        const resolved = resolveExpressionString(tokens, exprStart, exprEnd, currentLookup());
        if (resolved !== undefined) {
          recordBinding(enumPrefix, tok.value, resolved);
        }
        index = exprEnd;
        continue;
      }

      // Kotlin / Dart enum entry with string constructor arg: `HOME("home")` / `home('/home')`
      if (
        tok.kind === "ident" &&
        !DECLARATION_KEYWORDS.has(tok.value) &&
        !MODIFIER_KEYWORDS.has(tok.value) &&
        tok.value !== "fun" &&
        tok.value !== "const" &&
        tokens[index + 1]?.kind === "punct" &&
        tokens[index + 1]?.value === "("
      ) {
        const closeParen = findMatchingDelimiter(tokens, index + 1, "(", ")");
        if (closeParen > index + 1) {
          const firstArg = firstTopLevelArgRange(tokens, index + 2, closeParen);
          if (firstArg) {
            const resolved = resolveExpressionString(
              tokens,
              firstArg.start,
              firstArg.end,
              currentLookup()
            );
            if (resolved !== undefined) {
              recordBinding(enumPrefix, tok.value, resolved, ["route", "path"]);
            }
          }
          index = closeParen + 1;
          continue;
        }
      }
    }

    // Variable / constant declarations: const / final / val / let / var
    if (tok.kind === "ident" && DECLARATION_KEYWORDS.has(tok.value) && parenDepth === 0) {
      const decl = parseConstantDeclaration(tokens, index);
      if (decl) {
        const prefix = currentTypePrefix();
        const rhsStart = decl.equalsIndex + 1;
        const rhsTok = tokens[rhsStart];

        if (rhsTok?.kind === "punct" && rhsTok.value === "{") {
          const closeBrace = findMatchingDelimiter(tokens, rhsStart, "{", "}");
          if (closeBrace > rhsStart) {
            extractObjectLiteralConstants(
              tokens,
              rhsStart + 1,
              closeBrace,
              [...prefix, decl.name],
              qualified,
              bare,
              currentLookup()
            );
            index = closeBrace + 1;
            continue;
          }
        } else {
          const exprEnd = findConstantRhsEnd(tokens, rhsStart);
          const resolved = resolveExpressionString(tokens, rhsStart, exprEnd, currentLookup());
          if (resolved !== undefined) {
            recordBinding(prefix, decl.name, resolved);
          }
          index = exprEnd;
          continue;
        }
      }
    }

    index += 1;
  }

  return { ...bare, ...qualified };
}

/**
 * Collect string constants across an entire project so cross-file route constants
 * resolve seamlessly.
 */
export function collectProjectStringConstants(
  files: Array<{ filePath: string; content: string }>
): Record<string, string> {
  const qualified: Record<string, string> = {};
  const bare: Record<string, string> = {};

  for (const file of files) {
    const ext = path.extname(file.filePath);
    const tokens = tokenizeSource(file.content, ext);
    const constants = extractStringConstants(tokens);
    for (const [key, value] of Object.entries(constants)) {
      if (!isSafeRecordKey(key)) continue;
      if (key.includes(".")) {
        if (!hasOwn(qualified, key)) qualified[key] = value;
      } else {
        if (!hasOwn(bare, key)) bare[key] = value;
      }
    }
  }

  return { ...bare, ...qualified };
}

/**
 * Syntax-aware, comment-safe source-flow extractor for screens, routes, transitions,
 * visible UI texts, and i18n references.
 */
export function extractAstFlow(
  filePath: string,
  content: string,
  globalSymbols?: SymbolTable
): AstFlowExtraction {
  const ext = path.extname(filePath);
  const tokens = tokenizeSource(content, ext);
  const localConstants = extractStringConstants(tokens);
  const symbols = mergeSymbols(globalSymbols, localConstants);

  const screens: AstScreenEntry[] = [];
  const routes: AstRouteEntry[] = [];
  const transitions: AstTransitionEntry[] = [];
  const visibleTexts: AstVisibleTextEntry[] = [];
  const i18nReferences: AstI18nReference[] = [];
  const screenSpans: ScreenSpan[] = [];

  extractScreens(tokens, filePath, symbols, screens, routes, screenSpans);
  screenSpans.sort((left, right) => left.line - right.line);

  extractRoutes(tokens, filePath, symbols, routes);
  extractTransitions(tokens, filePath, symbols, screenSpans, transitions);
  extractVisibleTexts(tokens, content, filePath, visibleTexts);
  extractI18nRefs(tokens, i18nReferences);

  return {
    screens: dedupeHighestConfidence(screens, (s) => `${s.file}:${s.name}:${s.line}`),
    routes: dedupeHighestConfidence(
      routes,
      (r) => `${r.file}:${r.line}:${r.route}:${r.target ?? ""}`
    ),
    transitions: dedupeHighestConfidence(
      transitions,
      (t) => `${t.file}:${t.line}:${t.from ?? ""}:${t.to}:${t.trigger}`
    ),
    visibleTexts: dedupeByKey(visibleTexts, (v) => `${v.file}:${v.line}:${v.text}`),
    i18nReferences: dedupeByKey(i18nReferences, (r) => `${r.line}:${r.key}`),
    constants: localConstants
  };
}

// ---------------------------------------------------------------------------
// Screen Extraction
// ---------------------------------------------------------------------------

function extractScreens(
  tokens: SourceToken[],
  file: string,
  symbols: Record<string, string>,
  screens: AstScreenEntry[],
  routes: AstRouteEntry[],
  spans: ScreenSpan[]
): void {
  const pushScreen = (
    name: string,
    line: number,
    confidence: number,
    startToken: number,
    bodyOpenBrace?: number
  ): void => {
    screens.push({ name, file, line, confidence });
    const endToken =
      bodyOpenBrace !== undefined && tokens[bodyOpenBrace]?.value === "{"
        ? findMatchingDelimiter(tokens, bodyOpenBrace, "{", "}")
        : undefined;
    spans.push({
      name,
      line,
      startToken,
      endToken: endToken && endToken > startToken ? endToken : undefined
    });
  };

  const visitedDeclIndices = new Set<number>();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    // Flutter auto_route @RoutePage(...) class ProfileScreen ...
    if (
      tok.kind === "symbol" &&
      tok.value === "@" &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 1]?.value === "RoutePage"
    ) {
      let cursor = i + 2;
      let routeNameArg: string | undefined;
      if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "(") {
        const closeParen = findMatchingDelimiter(tokens, cursor, "(", ")");
        if (closeParen > cursor) {
          const namedArgs = extractNamedArguments(tokens, cursor + 1, closeParen);
          const nameRange = namedArgs.get("name");
          if (nameRange) {
            routeNameArg = resolveExpressionString(tokens, nameRange.start, nameRange.end, symbols);
          }
          cursor = closeParen + 1;
        }
      }
      // Skip additional annotations before class
      while (tokens[cursor]?.kind === "symbol" && tokens[cursor]?.value === "@") {
        cursor += 2;
        if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "(") {
          const closeParen = findMatchingDelimiter(tokens, cursor, "(", ")");
          if (closeParen > cursor) cursor = closeParen + 1;
        }
      }
      if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "class") {
        const className = tokens[cursor + 1];
        if (className?.kind === "ident" && isPascalCase(className.value)) {
          visitedDeclIndices.add(cursor);
          const braceIdx = findHeaderTokenBeforeStmtEnd(tokens, cursor + 2, "{");
          pushScreen(className.value, tok.line, 0.88, cursor, braceIdx > 0 ? braceIdx : undefined);
          const routePath =
            routeNameArg ?? `/${slugify(className.value.replace(/(?:Screen|Page|View)$/, ""))}`;
          routes.push({
            route: routePath,
            target: className.value,
            file,
            line: tok.line,
            confidence: 0.82
          });
        }
      }
      continue;
    }

    // Android @Composable fun ...Screen(...)
    if (
      tok.kind === "symbol" &&
      tok.value === "@" &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 1]?.value === "Composable"
    ) {
      let cursor = i + 2;
      if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "(") {
        const closeParen = findMatchingDelimiter(tokens, cursor, "(", ")");
        if (closeParen > cursor) cursor = closeParen + 1;
      }
      // Skip other annotations & modifiers before `fun`
      let guard = 0;
      while (cursor < tokens.length && guard < 24) {
        guard += 1;
        if (tokens[cursor]?.kind === "symbol" && tokens[cursor]?.value === "@") {
          cursor += 2;
          if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "(") {
            const closeParen = findMatchingDelimiter(tokens, cursor, "(", ")");
            if (closeParen > cursor) cursor = closeParen + 1;
          }
          continue;
        }
        if (tokens[cursor]?.kind === "ident" && MODIFIER_KEYWORDS.has(tokens[cursor].value)) {
          cursor += 1;
          continue;
        }
        break;
      }
      if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "fun") {
        const fnName = tokens[cursor + 1];
        if (
          fnName?.kind === "ident" &&
          isPascalCase(fnName.value) &&
          /(?:Screen|Page|View|Dialog|Sheet)$/.test(fnName.value)
        ) {
          visitedDeclIndices.add(cursor);
          const braceIdx = findFunctionBodyBrace(tokens, cursor + 2);
          pushScreen(fnName.value, tok.line, 0.85, cursor, braceIdx);
        }
      }
      continue;
    }

    // Class declarations (Flutter Widgets, Android Activity/Fragment, iOS UIViewController)
    if (tok.kind === "ident" && tok.value === "class" && !visitedDeclIndices.has(i)) {
      const nameTok = tokens[i + 1];
      if (!nameTok || nameTok.kind !== "ident" || !isPascalCase(nameTok.value)) continue;
      const braceIdx = findHeaderTokenBeforeStmtEnd(tokens, i + 2, "{");
      const headerEnd = braceIdx > 0 ? braceIdx : Math.min(tokens.length, i + 20);
      const bases = collectSuperTypes(tokens, i + 2, headerEnd);

      if (bases.some((base) => FLUTTER_WIDGET_BASES.has(base))) {
        pushScreen(nameTok.value, tok.line, 0.8, i, braceIdx > 0 ? braceIdx : undefined);
      } else if (bases.some((base) => UIKIT_CONTROLLER_BASES.has(base))) {
        pushScreen(nameTok.value, tok.line, 0.82, i, braceIdx > 0 ? braceIdx : undefined);
      } else if (
        bases.some((base) => ANDROID_SCREEN_BASES.has(base) || /(?:Activity|Fragment)$/.test(base))
      ) {
        pushScreen(nameTok.value, tok.line, 0.82, i, braceIdx > 0 ? braceIdx : undefined);
      } else if (/(?:Screen|Activity|Fragment|View)$/.test(nameTok.value)) {
        pushScreen(nameTok.value, tok.line, 0.78, i, braceIdx > 0 ? braceIdx : undefined);
      }
      continue;
    }

    // Swift `struct ProfileView: View { ... }`
    if (tok.kind === "ident" && tok.value === "struct") {
      const nameTok = tokens[i + 1];
      if (!nameTok || nameTok.kind !== "ident" || !isPascalCase(nameTok.value)) continue;
      const braceIdx = findHeaderTokenBeforeStmtEnd(tokens, i + 2, "{");
      const headerEnd = braceIdx > 0 ? braceIdx : Math.min(tokens.length, i + 20);
      const bases = collectSuperTypes(tokens, i + 2, headerEnd);
      if (bases.includes("View")) {
        pushScreen(nameTok.value, tok.line, 0.8, i, braceIdx > 0 ? braceIdx : undefined);
      }
      continue;
    }

    // Kotlin/Swift `fun NameScreen(...)` without @Composable
    if (tok.kind === "ident" && tok.value === "fun" && !visitedDeclIndices.has(i)) {
      const nameTok = tokens[i + 1];
      if (
        nameTok?.kind === "ident" &&
        isPascalCase(nameTok.value) &&
        /(?:Screen|Activity|Fragment|View)$/.test(nameTok.value)
      ) {
        const braceIdx = findFunctionBodyBrace(tokens, i + 2);
        pushScreen(nameTok.value, tok.line, 0.78, i, braceIdx);
      }
      continue;
    }

    // JS/TS `function LoginScreen(...)`
    if (tok.kind === "ident" && tok.value === "function") {
      const nameTok = tokens[i + 1];
      if (
        nameTok?.kind === "ident" &&
        isPascalCase(nameTok.value) &&
        /(?:Screen|Page|View)$/.test(nameTok.value)
      ) {
        const braceIdx = findFunctionBodyBrace(tokens, i + 2);
        pushScreen(nameTok.value, tok.line, 0.78, i, braceIdx);
      }
      continue;
    }

    // JS/TS `const LoginScreen = (...) => ...` or `const LoginScreen: FC = ...`
    if (tok.kind === "ident" && (tok.value === "const" || tok.value === "let")) {
      const nameTok = tokens[i + 1];
      if (
        nameTok?.kind === "ident" &&
        isPascalCase(nameTok.value) &&
        /(?:Screen|Page|View)$/.test(nameTok.value)
      ) {
        const nextSym = tokens[i + 2];
        if (
          (nextSym?.kind === "symbol" && nextSym.value === "=") ||
          (nextSym?.kind === "punct" && nextSym.value === ":")
        ) {
          const arrowIdx = findTokenWithin(tokens, i + 2, 24, "symbol", "=>");
          let bodyBrace: number | undefined;
          if (arrowIdx > 0 && tokens[arrowIdx + 1]?.value === "{") {
            bodyBrace = arrowIdx + 1;
          }
          pushScreen(nameTok.value, tok.line, 0.75, i, bodyBrace);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Route Extraction
// ---------------------------------------------------------------------------

function extractRoutes(
  tokens: SourceToken[],
  file: string,
  symbols: Record<string, string>,
  routes: AstRouteEntry[]
): void {
  const visitedFlutterCalls = new Set<number>();

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    // 1. Nested Flutter GoRoute / ShellRoute / StatefulShellRoute
    if (
      tok.kind === "ident" &&
      (tok.value === "GoRoute" || tok.value === "ShellRoute") &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "(" &&
      !visitedFlutterCalls.has(i)
    ) {
      parseFlutterRouteCall(tokens, i, undefined, file, symbols, routes, visitedFlutterCalls);
      continue;
    }

    if (
      tok.kind === "ident" &&
      tok.value === "StatefulShellRoute" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "." &&
      (tokens[i + 2]?.value === "indexedStack" || tokens[i + 2]?.value === "stack") &&
      tokens[i + 3]?.kind === "punct" &&
      tokens[i + 3]?.value === "(" &&
      !visitedFlutterCalls.has(i)
    ) {
      parseFlutterRouteCall(tokens, i, undefined, file, symbols, routes, visitedFlutterCalls);
      continue;
    }

    // 2. React Navigation v7 static config: createNativeStackNavigator({ screens: { ... } })
    if (tok.kind === "ident" && RN_STATIC_NAVIGATOR_FACTORIES.has(tok.value)) {
      let openParen = i + 1;
      // Optional generic type parameters <...>
      if (tokens[openParen]?.kind === "symbol" && tokens[openParen]?.value === "<") {
        const closeGeneric = findMatchingAngle(tokens, openParen);
        if (closeGeneric > openParen) openParen = closeGeneric + 1;
      }
      if (tokens[openParen]?.kind === "punct" && tokens[openParen]?.value === "(") {
        const closeParen = findMatchingDelimiter(tokens, openParen, "(", ")");
        if (closeParen > openParen) {
          parseReactNavigationStaticConfig(
            tokens,
            openParen + 1,
            closeParen,
            file,
            symbols,
            routes
          );
        }
      }
      continue;
    }

    // 3. React Navigation JSX: <Stack.Screen name={ROUTES.profile} component={ProfileScreen} />
    if (tok.kind === "symbol" && tok.value === "<") {
      const jsxScreen = parseJsxScreenTag(tokens, i, file, symbols);
      if (jsxScreen) {
        routes.push(jsxScreen);
      }
      continue;
    }

    // 4. Android Jetpack Compose: composable(Destinations.HOME) { HomeScreen() }
    if (tok.kind === "ident" && tok.value === "composable") {
      const parsed = parseComposeComposableRoute(tokens, i, file, symbols);
      if (parsed) {
        routes.push(parsed);
      }
      continue;
    }

    // 5. iOS SwiftUI: .navigationDestination(for: AccountRoute.self) { ... }
    if (
      tok.kind === "punct" &&
      tok.value === "." &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 1]?.value === "navigationDestination" &&
      tokens[i + 2]?.kind === "punct" &&
      tokens[i + 2]?.value === "("
    ) {
      parseSwiftNavigationDestinationRoutes(tokens, i + 1, file, symbols, routes);
      continue;
    }

    // 6. Key-value route maps: '/login': (context) => LoginScreen()  or  Routes.profile: (ctx) => ProfileScreen()
    if (tok.kind === "punct" && tok.value === ":") {
      const keyResult = extractMapKeyBeforeColon(tokens, i, symbols);
      if (keyResult) {
        const target = extractMapRouteTargetAfterColon(tokens, i + 1);
        if (target && isLikelyRouteTarget(keyResult.route, target, file)) {
          routes.push({
            route: keyResult.route,
            target,
            file,
            line: keyResult.line,
            confidence: 0.72
          });
        }
      }
    }
  }
}

function parseFlutterRouteCall(
  tokens: SourceToken[],
  callStartIndex: number,
  parentPath: string | undefined,
  file: string,
  symbols: Record<string, string>,
  routes: AstRouteEntry[],
  visited: Set<number>
): void {
  if (visited.has(callStartIndex)) return;
  visited.add(callStartIndex);

  const head = tokens[callStartIndex];
  const isStatefulShell = head.value === "StatefulShellRoute";
  const isShell = head.value === "ShellRoute" || isStatefulShell;
  const openParen = isStatefulShell ? callStartIndex + 3 : callStartIndex + 1;
  if (tokens[openParen]?.kind !== "punct" || tokens[openParen]?.value !== "(") return;

  const closeParen = findMatchingDelimiter(tokens, openParen, "(", ")");
  if (closeParen <= openParen) return;

  const namedArgs = extractNamedArguments(tokens, openParen + 1, closeParen);

  const builderRange = namedArgs.get("pageBuilder") ?? namedArgs.get("builder");
  const childRange = namedArgs.get("child");
  const builderWidget =
    (builderRange
      ? extractFlutterBuilderTarget(tokens, builderRange.start, builderRange.end)
      : undefined) ??
    (childRange
      ? extractFlutterWidgetConstructor(tokens, childRange.start, childRange.end)
      : undefined);

  let nextParentPath = parentPath;

  if (isShell) {
    if (builderWidget) {
      routes.push({
        route: "(shell)",
        target: builderWidget,
        file,
        line: head.line,
        confidence: 0.72
      });
    }
  } else {
    const pathRange = namedArgs.get("path");
    const nameRange = namedArgs.get("name");
    const rawPath = pathRange
      ? resolveExpressionString(tokens, pathRange.start, pathRange.end, symbols)
      : undefined;
    const routeName = nameRange
      ? resolveExpressionString(tokens, nameRange.start, nameRange.end, symbols)
      : undefined;

    if (rawPath) {
      const fullPath = joinRoutePaths(parentPath, rawPath);
      nextParentPath = fullPath;
      routes.push({
        route: fullPath,
        target: builderWidget ?? routeName,
        file,
        line: head.line,
        confidence: 0.86
      });
    }
  }

  // Recurse into child `routes: [ ... ]`
  const routesRange = namedArgs.get("routes");
  if (routesRange) {
    walkFlutterNestedRouteList(
      tokens,
      routesRange.start,
      routesRange.end,
      nextParentPath,
      file,
      symbols,
      routes,
      visited
    );
  }

  // Recurse into StatefulShellRoute `branches: [ StatefulShellBranch(routes: [ ... ]) ]`
  const branchesRange = namedArgs.get("branches");
  if (branchesRange) {
    walkFlutterNestedRouteList(
      tokens,
      branchesRange.start,
      branchesRange.end,
      nextParentPath,
      file,
      symbols,
      routes,
      visited
    );
  }
}

function walkFlutterNestedRouteList(
  tokens: SourceToken[],
  start: number,
  end: number,
  parentPath: string | undefined,
  file: string,
  symbols: Record<string, string>,
  routes: AstRouteEntry[],
  visited: Set<number>
): void {
  let i = start;
  while (i < end) {
    const tok = tokens[i];
    if (
      tok.kind === "ident" &&
      (tok.value === "GoRoute" || tok.value === "ShellRoute") &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      parseFlutterRouteCall(tokens, i, parentPath, file, symbols, routes, visited);
      const closeParen = findMatchingDelimiter(tokens, i + 1, "(", ")");
      i = closeParen > i + 1 ? closeParen + 1 : i + 1;
      continue;
    }
    if (
      tok.kind === "ident" &&
      tok.value === "StatefulShellRoute" &&
      tokens[i + 1]?.value === "." &&
      (tokens[i + 2]?.value === "indexedStack" || tokens[i + 2]?.value === "stack") &&
      tokens[i + 3]?.value === "("
    ) {
      parseFlutterRouteCall(tokens, i, parentPath, file, symbols, routes, visited);
      const closeParen = findMatchingDelimiter(tokens, i + 3, "(", ")");
      i = closeParen > i + 3 ? closeParen + 1 : i + 1;
      continue;
    }
    i += 1;
  }
}

function extractFlutterBuilderTarget(
  tokens: SourceToken[],
  start: number,
  end: number
): string | undefined {
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (
      (tok.kind === "symbol" && tok.value === "=>") ||
      (tok.kind === "ident" && tok.value === "return")
    ) {
      const widget = extractFlutterWidgetConstructor(tokens, i + 1, end);
      if (widget) return widget;
    }
  }
  return undefined;
}

function extractFlutterWidgetConstructor(
  tokens: SourceToken[],
  start: number,
  end: number
): string | undefined {
  let cursor = start;
  if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "const") {
    cursor += 1;
  }
  if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "new") {
    cursor += 1;
  }
  const nameTok = tokens[cursor];
  if (!nameTok || nameTok.kind !== "ident" || !isPascalCase(nameTok.value)) return undefined;

  let afterName = cursor + 1;
  // Optional generic type parameters: Foo<Bar>(...)
  if (tokens[afterName]?.kind === "symbol" && tokens[afterName]?.value === "<") {
    const closeAngle = findMatchingAngle(tokens, afterName);
    if (closeAngle > afterName && closeAngle < end) afterName = closeAngle + 1;
  }
  if (tokens[afterName]?.kind !== "punct" || tokens[afterName]?.value !== "(") return undefined;

  // Unwrap MaterialPage(child: TargetScreen()) / MaterialPageRoute(builder: ... => TargetScreen())
  if (FLUTTER_PAGE_WRAPPERS.has(nameTok.value)) {
    const closeParen = findMatchingDelimiter(tokens, afterName, "(", ")");
    if (closeParen > afterName) {
      const args = extractNamedArguments(tokens, afterName + 1, closeParen);
      const childArg = args.get("child");
      if (childArg) {
        const inner = extractFlutterWidgetConstructor(tokens, childArg.start, childArg.end);
        if (inner) return inner;
      }
      const builderArg = args.get("builder");
      if (builderArg) {
        const inner = extractFlutterBuilderTarget(tokens, builderArg.start, builderArg.end);
        if (inner) return inner;
      }
    }
  }

  return nameTok.value;
}

function joinRoutePaths(parentPath: string | undefined, childPath: string): string {
  const cleanChild = childPath.trim();
  if (!parentPath) return cleanChild;
  if (cleanChild.startsWith("/")) return cleanChild;
  const base = parentPath.endsWith("/") ? parentPath.slice(0, -1) : parentPath;
  if (!cleanChild) return base || "/";
  return `${base}/${cleanChild}`;
}

function parseReactNavigationStaticConfig(
  tokens: SourceToken[],
  start: number,
  end: number,
  file: string,
  symbols: Record<string, string>,
  routes: AstRouteEntry[]
): void {
  // Find first top-level `{ ... }` config object
  let configOpen = -1;
  for (let i = start; i < end; i += 1) {
    if (tokens[i].kind === "punct" && tokens[i].value === "{") {
      configOpen = i;
      break;
    }
  }
  if (configOpen < 0) return;
  const configClose = findMatchingDelimiter(tokens, configOpen, "{", "}");
  if (configClose <= configOpen) return;

  const configEntries = parseObjectEntries(tokens, configOpen + 1, configClose);
  const screensEntry = configEntries.find(
    (entry) => entry.keyToken.kind === "ident" && entry.keyToken.value === "screens"
  );
  if (!screensEntry) return;
  if (tokens[screensEntry.valueStart]?.value !== "{") return;

  const screensClose = findMatchingDelimiter(tokens, screensEntry.valueStart, "{", "}");
  if (screensClose <= screensEntry.valueStart) return;

  const screenEntries = parseObjectEntries(tokens, screensEntry.valueStart + 1, screensClose);
  for (const entry of screenEntries) {
    const routeName = resolveObjectEntryKey(tokens, entry, symbols);
    if (!routeName) continue;

    let target: string | undefined;
    const valTok = tokens[entry.valueStart];
    if (valTok?.kind === "ident" && isPascalCase(valTok.value)) {
      target = valTok.value;
    } else if (valTok?.kind === "punct" && valTok.value === "{") {
      const innerClose = findMatchingDelimiter(tokens, entry.valueStart, "{", "}");
      if (innerClose > entry.valueStart) {
        const innerEntries = parseObjectEntries(tokens, entry.valueStart + 1, innerClose);
        const screenProp = innerEntries.find(
          (item) => item.keyToken.kind === "ident" && item.keyToken.value === "screen"
        );
        if (screenProp) {
          const screenVal = tokens[screenProp.valueStart];
          if (screenVal?.kind === "ident" && isPascalCase(screenVal.value)) {
            target = screenVal.value;
          }
        }
        if (!target) {
          const getCompProp = innerEntries.find(
            (item) => item.keyToken.kind === "ident" && item.keyToken.value === "getComponent"
          );
          if (getCompProp) {
            target = findReturnedComponent(tokens, getCompProp.valueStart, getCompProp.valueEnd);
          }
        }
      }
    }

    routes.push({
      route: routeName,
      target,
      file,
      line: entry.keyToken.line,
      confidence: 0.86
    });
  }
}

function parseJsxScreenTag(
  tokens: SourceToken[],
  ltIndex: number,
  file: string,
  symbols: Record<string, string>
): AstRouteEntry | undefined {
  // Match `<[Foo.]Stack.Screen ... />`
  const nameParts: SourceToken[] = [];
  let cursor = ltIndex + 1;
  while (cursor < tokens.length) {
    const tok = tokens[cursor];
    if (tok.kind === "ident") {
      nameParts.push(tok);
      cursor += 1;
      if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === ".") {
        cursor += 1;
        continue;
      }
      break;
    }
    break;
  }

  if (nameParts.length < 2) return undefined;
  const lastPart = nameParts[nameParts.length - 1].value;
  const prevPart = nameParts[nameParts.length - 2].value;
  if (lastPart !== "Screen") return undefined;
  if (!RN_NAVIGATOR_PREFIXES.has(prevPart) && !/(?:Stack|Tab|Drawer|Navigator)$/i.test(prevPart)) {
    return undefined;
  }

  // Scan JSX attributes until `>` or `/>`
  let routeName: string | undefined;
  let componentName: string | undefined;
  const tagLine = tokens[ltIndex].line;

  while (cursor < tokens.length) {
    const tok = tokens[cursor];
    if (tok.kind === "symbol" && tok.value === ">") {
      break;
    }
    if (
      tok.kind === "symbol" &&
      tok.value === "/" &&
      tokens[cursor + 1]?.kind === "symbol" &&
      tokens[cursor + 1]?.value === ">"
    ) {
      break;
    }
    if (
      tok.kind === "ident" &&
      tokens[cursor + 1]?.kind === "symbol" &&
      tokens[cursor + 1]?.value === "="
    ) {
      const attrName = tok.value;
      const valIdx = cursor + 2;
      const valTok = tokens[valIdx];
      if (!valTok) break;

      if (valTok.kind === "string" || valTok.kind === "template") {
        const str = resolveStringToken(valTok, symbols);
        if (attrName === "name" && str) routeName = str;
        cursor = valIdx + 1;
        continue;
      }
      if (valTok.kind === "punct" && valTok.value === "{") {
        const closeBrace = findMatchingDelimiter(tokens, valIdx, "{", "}");
        if (closeBrace > valIdx) {
          if (attrName === "name") {
            routeName = resolveExpressionString(tokens, valIdx + 1, closeBrace, symbols);
          } else if (attrName === "component") {
            const inner = tokens[valIdx + 1];
            if (inner?.kind === "ident" && isPascalCase(inner.value)) {
              componentName = inner.value;
            }
          } else if (attrName === "getComponent" && !componentName) {
            componentName = findReturnedComponent(tokens, valIdx + 1, closeBrace);
          }
          cursor = closeBrace + 1;
          continue;
        }
      }
    }
    cursor += 1;
  }

  if (!routeName) return undefined;
  return {
    route: routeName,
    target: componentName,
    file,
    line: tagLine,
    confidence: 0.84
  };
}

function parseComposeComposableRoute(
  tokens: SourceToken[],
  callIndex: number,
  file: string,
  symbols: Record<string, string>
): AstRouteEntry | undefined {
  let cursor = callIndex + 1;
  let genericRoute: string | undefined;

  // Type-safe Compose Navigation: `composable<OrderRoute> { OrderScreen() }`
  if (tokens[cursor]?.kind === "symbol" && tokens[cursor]?.value === "<") {
    const closeAngle = findMatchingAngle(tokens, cursor);
    if (closeAngle > cursor) {
      const inner = tokens.slice(cursor + 1, closeAngle).filter((t) => t.kind === "ident");
      if (inner.length > 0) {
        genericRoute = inner.map((t) => t.value).join(".");
      }
      cursor = closeAngle + 1;
    }
  }

  let routeValue: string | undefined;
  if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "(") {
    const closeParen = findMatchingDelimiter(tokens, cursor, "(", ")");
    if (closeParen <= cursor) return undefined;

    const args = splitTopLevelArgs(tokens, cursor + 1, closeParen);
    for (const arg of args) {
      // Check named `route = ...`
      if (
        tokens[arg.start]?.kind === "ident" &&
        tokens[arg.start]?.value === "route" &&
        tokens[arg.start + 1]?.kind === "symbol" &&
        tokens[arg.start + 1]?.value === "="
      ) {
        routeValue = resolveExpressionString(tokens, arg.start + 2, arg.end, symbols);
        break;
      }
    }
    if (!routeValue && args.length > 0) {
      routeValue = resolveExpressionString(tokens, args[0].start, args[0].end, symbols);
    }
    cursor = closeParen + 1;
  }

  const finalRoute = routeValue ?? genericRoute;
  if (!finalRoute) return undefined;

  // Trailing lambda `{ TargetScreen(...) }`
  let target: string | undefined;
  if (tokens[cursor]?.kind === "punct" && tokens[cursor]?.value === "{") {
    const closeBrace = findMatchingDelimiter(tokens, cursor, "{", "}");
    if (closeBrace > cursor) {
      target = findFirstScreenCallInBlock(tokens, cursor + 1, closeBrace, [
        "Screen",
        "Page",
        "View",
        "Content"
      ]);
    }
  }

  return {
    route: finalRoute,
    target,
    file,
    line: tokens[callIndex].line,
    confidence: 0.84
  };
}

function parseSwiftNavigationDestinationRoutes(
  tokens: SourceToken[],
  identIndex: number,
  file: string,
  symbols: Record<string, string>,
  routes: AstRouteEntry[]
): void {
  const openParen = identIndex + 1;
  if (tokens[openParen]?.value !== "(") return;
  const closeParen = findMatchingDelimiter(tokens, openParen, "(", ")");
  if (closeParen <= openParen) return;

  // Look for `for: TypeName.self`
  const named = extractNamedArguments(tokens, openParen + 1, closeParen);
  const forRange = named.get("for");
  if (!forRange) return;

  const typeParts: string[] = [];
  for (let k = forRange.start; k < forRange.end; k += 1) {
    if (tokens[k].kind === "ident") {
      if (tokens[k].value === "self" && k > forRange.start && tokens[k - 1].value === ".") {
        break;
      }
      typeParts.push(tokens[k].value);
    }
  }
  const routeType = typeParts.join(".");
  if (!routeType) return;

  // Trailing closure `{ ... }`
  const openBrace = closeParen + 1;
  if (tokens[openBrace]?.value !== "{") return;
  const closeBrace = findMatchingDelimiter(tokens, openBrace, "{", "}");
  if (closeBrace <= openBrace) return;

  // Check for switch case enum routes: `case .settings: SettingsView()`
  let foundSwitchCase = false;
  for (let k = openBrace + 1; k < closeBrace; k += 1) {
    if (tokens[k].kind === "ident" && tokens[k].value === "case") {
      const colon = findTokenWithin(tokens, k + 1, 10, "punct", ":");
      if (colon > k && colon < closeBrace) {
        const caseExpr = resolveSwiftRouteExpr(tokens, k + 1, colon, routeType, symbols);
        const target = findFirstScreenCallInBlock(
          tokens,
          colon + 1,
          Math.min(closeBrace, colon + 24),
          ["View", "Screen"]
        );
        if (caseExpr && target) {
          foundSwitchCase = true;
          routes.push({
            route: caseExpr,
            target,
            file,
            line: tokens[k].line,
            confidence: 0.82
          });
        }
      }
    }
  }

  if (!foundSwitchCase) {
    const target = findFirstScreenCallInBlock(tokens, openBrace + 1, closeBrace, [
      "View",
      "Screen"
    ]);
    if (target) {
      routes.push({
        route: routeType,
        target,
        file,
        line: tokens[identIndex].line,
        confidence: 0.8
      });
    }
  }
}

function extractMapKeyBeforeColon(
  tokens: SourceToken[],
  colonIndex: number,
  symbols: Record<string, string>
): { route: string; line: number } | undefined {
  if (colonIndex <= 0) return undefined;
  const prev = tokens[colonIndex - 1];

  // String literal key: `'/login': ...`
  if (prev.kind === "string" || prev.kind === "template") {
    const resolved = resolveStringToken(prev, symbols);
    if (!resolved) return undefined;
    const beforeKey = tokens[colonIndex - 2];
    if (
      beforeKey &&
      !(
        beforeKey.kind === "punct" &&
        (beforeKey.value === "{" || beforeKey.value === "," || beforeKey.value === ";")
      )
    ) {
      return undefined;
    }
    return { route: resolved, line: prev.line };
  }

  // Qualified constant key: `Routes.profile: (context) => ProfileScreen()`
  if (prev.kind === "ident") {
    let start = colonIndex - 1;
    while (
      start >= 2 &&
      tokens[start - 1]?.kind === "punct" &&
      tokens[start - 1]?.value === "." &&
      tokens[start - 2]?.kind === "ident"
    ) {
      start -= 2;
    }
    const beforeKey = tokens[start - 1];
    if (
      beforeKey &&
      !(
        beforeKey.kind === "punct" &&
        (beforeKey.value === "{" || beforeKey.value === "," || beforeKey.value === ";")
      )
    ) {
      return undefined;
    }
    if (start < colonIndex - 1) {
      // Qualified identifier like Routes.profile
      const resolved = resolveExpressionString(tokens, start, colonIndex, symbols);
      if (resolved) return { route: resolved, line: tokens[start].line };
    } else if (isPascalCase(prev.value)) {
      // Object route mapping like `Home: HomeScreen`
      return { route: prev.value, line: prev.line };
    }
  }

  return undefined;
}

function extractMapRouteTargetAfterColon(
  tokens: SourceToken[],
  startIndex: number
): string | undefined {
  let cursor = startIndex;
  const first = tokens[cursor];
  if (!first) return undefined;

  // Direct screen identifier: `Home: HomeScreen`
  if (
    first.kind === "ident" &&
    isPascalCase(first.value) &&
    /(?:Screen|Page|View)$/.test(first.value)
  ) {
    const after = tokens[cursor + 1];
    if (!after || (after.kind === "punct" && (after.value === "," || after.value === "}"))) {
      return first.value;
    }
  }

  // Lambda builder: `(context) => [const] LoginScreen(`
  if (first.kind === "punct" && first.value === "(") {
    const closeParen = findMatchingDelimiter(tokens, cursor, "(", ")");
    if (closeParen > cursor && tokens[closeParen + 1]?.value === "=>") {
      cursor = closeParen + 2;
    } else {
      return undefined;
    }
  }

  if (tokens[cursor]?.kind === "ident" && tokens[cursor]?.value === "const") {
    cursor += 1;
  }
  const targetTok = tokens[cursor];
  if (
    targetTok?.kind === "ident" &&
    isPascalCase(targetTok.value) &&
    tokens[cursor + 1]?.kind === "punct" &&
    tokens[cursor + 1]?.value === "("
  ) {
    return targetTok.value;
  }

  return undefined;
}

// ---------------------------------------------------------------------------
// Transition Extraction
// ---------------------------------------------------------------------------

function extractTransitions(
  tokens: SourceToken[],
  file: string,
  symbols: Record<string, string>,
  screenSpans: ScreenSpan[],
  transitions: AstTransitionEntry[]
): void {
  const pushTransition = (
    to: string,
    trigger: string,
    tokenIndex: number,
    confidence: number
  ): void => {
    const line = tokens[tokenIndex].line;
    const from = findEnclosingScreen(screenSpans, tokenIndex, line, file);
    transitions.push({ from, to, trigger, file, line, confidence });
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    // 1. Member method calls: `<receiver>[?|.!].<method>(...)`
    if (tok.kind === "ident") {
      const member = matchMemberCall(tokens, i);
      if (member) {
        const { receiver, method, openParen, closeParen } = member;

        // Flutter Navigator.pushNamed / pushReplacementNamed / restorablePushNamed / pushNamedAndRemoveUntil
        if (
          receiver === "Navigator" &&
          (method === "pushNamed" ||
            method === "restorablePushNamed" ||
            method === "pushReplacementNamed" ||
            method === "pushNamedAndRemoveUntil")
        ) {
          const args = splitTopLevelArgs(tokens, openParen + 1, closeParen);
          if (args.length >= 2) {
            const target = resolveExpressionString(tokens, args[1].start, args[1].end, symbols);
            if (target) pushTransition(target, "navigator.pushNamed", i, 0.78);
          }
          continue;
        }

        // Flutter Navigator.push / pushReplacement / pushAndRemoveUntil
        if (
          receiver === "Navigator" &&
          (method === "push" || method === "pushReplacement" || method === "pushAndRemoveUntil")
        ) {
          const target = extractFlutterPageRouteTarget(tokens, openParen + 1, closeParen);
          if (target) pushTransition(target, "navigator.push", i, 0.8);
          continue;
        }

        // Flutter go_router: context.go / push / replace / goNamed / pushNamed
        if (
          receiver === "context" &&
          (method === "go" ||
            method === "push" ||
            method === "replace" ||
            method === "goNamed" ||
            method === "pushNamed")
        ) {
          const args = splitTopLevelArgs(tokens, openParen + 1, closeParen);
          if (args.length >= 1) {
            const target = resolveExpressionString(tokens, args[0].start, args[0].end, symbols);
            if (target) pushTransition(target, "go_router", i, 0.8);
          }
          continue;
        }

        // React Navigation: navigation.navigate / push / replace / jumpTo
        if (
          receiver === "navigation" &&
          (method === "navigate" ||
            method === "push" ||
            method === "replace" ||
            method === "jumpTo")
        ) {
          const args = splitTopLevelArgs(tokens, openParen + 1, closeParen);
          if (args.length >= 1) {
            const target = resolveExpressionString(tokens, args[0].start, args[0].end, symbols);
            if (target) pushTransition(target, "react-navigation", i, 0.8);
          }
          continue;
        }

        // React Navigation: navigation.reset({ index: 0, routes: [{ name: ... }] })
        if (receiver === "navigation" && method === "reset") {
          const resetTargets = extractNavigationResetTargets(
            tokens,
            openParen + 1,
            closeParen,
            symbols
          );
          for (const target of resetTargets) {
            pushTransition(target, "react-navigation.reset", i, 0.78);
          }
          continue;
        }

        // Expo Router: router.push / replace / navigate
        if (
          receiver === "router" &&
          (method === "push" || method === "replace" || method === "navigate")
        ) {
          const args = splitTopLevelArgs(tokens, openParen + 1, closeParen);
          if (args.length >= 1) {
            const first = args[0];
            let target = resolveExpressionString(tokens, first.start, first.end, symbols);
            if (!target && tokens[first.start]?.value === "{") {
              const objClose = findMatchingDelimiter(tokens, first.start, "{", "}");
              if (objClose > first.start) {
                const entries = parseObjectEntries(tokens, first.start + 1, objClose);
                const pathnameEntry = entries.find(
                  (entry) => entry.keyToken.kind === "ident" && entry.keyToken.value === "pathname"
                );
                if (pathnameEntry) {
                  target = resolveExpressionString(
                    tokens,
                    pathnameEntry.valueStart,
                    pathnameEntry.valueEnd,
                    symbols
                  );
                }
              }
            }
            if (target) pushTransition(target, "expo-router", i, 0.82);
          }
          continue;
        }

        // Android Jetpack Compose: navController.navigate(...)
        if (
          (receiver === "navController" || receiver === "navHostController") &&
          method === "navigate"
        ) {
          const args = splitTopLevelArgs(tokens, openParen + 1, closeParen);
          if (args.length >= 1) {
            const target = resolveExpressionString(tokens, args[0].start, args[0].end, symbols);
            if (target) pushTransition(target, "compose.navigate", i, 0.82);
          }
          continue;
        }

        // iOS UIKit: navigationController?.pushViewController(DetailViewController(), animated: true)
        if (receiver === "navigationController" && method === "pushViewController") {
          const args = splitTopLevelArgs(tokens, openParen + 1, closeParen);
          if (args.length >= 1) {
            const target = resolveUiKitControllerTarget(tokens, args[0].start, args[0].end);
            if (target) pushTransition(target, "uikit.pushViewController", i, 0.78);
          }
          continue;
        }
      }
    }

    // 2. Flutter GoRouter.of(context).go(...) / push(...)
    if (
      tok.kind === "ident" &&
      tok.value === "GoRouter" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.value === "of" &&
      tokens[i + 3]?.value === "("
    ) {
      const ofClose = findMatchingDelimiter(tokens, i + 3, "(", ")");
      if (
        ofClose > i + 3 &&
        tokens[ofClose + 1]?.value === "." &&
        tokens[ofClose + 2]?.kind === "ident" &&
        ["go", "push", "replace", "goNamed", "pushNamed"].includes(tokens[ofClose + 2].value) &&
        tokens[ofClose + 3]?.value === "("
      ) {
        const callClose = findMatchingDelimiter(tokens, ofClose + 3, "(", ")");
        if (callClose > ofClose + 3) {
          const args = splitTopLevelArgs(tokens, ofClose + 4, callClose);
          if (args.length >= 1) {
            const target = resolveExpressionString(tokens, args[0].start, args[0].end, symbols);
            if (target) pushTransition(target, "go_router", i, 0.8);
          }
        }
      }
      continue;
    }

    // 3. Android startActivity(Intent(this, HomeActivity::class.java))
    if (
      tok.kind === "ident" &&
      tok.value === "startActivity" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      const closeParen = findMatchingDelimiter(tokens, i + 1, "(", ")");
      if (closeParen > i + 1) {
        for (let k = i + 2; k < closeParen; k += 1) {
          const candidate = tokens[k];
          if (
            candidate.kind === "ident" &&
            isPascalCase(candidate.value) &&
            candidate.value.endsWith("Activity") &&
            ((tokens[k + 1]?.kind === "symbol" &&
              tokens[k + 1]?.value === "::" &&
              tokens[k + 2]?.value === "class") ||
              (tokens[k + 1]?.kind === "punct" &&
                tokens[k + 1]?.value === "." &&
                tokens[k + 2]?.value === "class"))
          ) {
            pushTransition(candidate.value, "android.startActivity", i, 0.8);
            break;
          }
        }
      }
      continue;
    }

    // 4. SwiftUI NavigationLink(...)
    if (
      tok.kind === "ident" &&
      tok.value === "NavigationLink" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      const closeParen = findMatchingDelimiter(tokens, i + 1, "(", ")");
      if (closeParen > i + 1) {
        const named = extractNamedArguments(tokens, i + 2, closeParen);
        const destRange = named.get("destination");
        const valueRange = named.get("value");

        if (destRange) {
          const destTarget = findFirstPascalCall(tokens, destRange.start, destRange.end);
          if (destTarget) {
            pushTransition(destTarget, "swiftui.NavigationLink", i, 0.8);
            continue;
          }
        }

        if (valueRange) {
          const resolved = resolveSwiftRouteExpr(
            tokens,
            valueRange.start,
            valueRange.end,
            undefined,
            symbols
          );
          if (resolved) {
            pushTransition(resolved, "swiftui.NavigationLink", i, 0.78);
            continue;
          }
        }

        // Trailing closure: `NavigationLink("Title") { DetailView() }`
        if (tokens[closeParen + 1]?.kind === "punct" && tokens[closeParen + 1]?.value === "{") {
          const closeBrace = findMatchingDelimiter(tokens, closeParen + 1, "{", "}");
          if (closeBrace > closeParen + 1) {
            const target = findFirstPascalCall(tokens, closeParen + 2, closeBrace);
            if (target) {
              pushTransition(target, "swiftui.NavigationLink", i, 0.8);
            }
          }
        }
      }
      continue;
    }

    // 5. SwiftUI .navigationDestination(...) { ... }
    if (
      tok.kind === "punct" &&
      tok.value === "." &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 1]?.value === "navigationDestination" &&
      tokens[i + 2]?.kind === "punct" &&
      tokens[i + 2]?.value === "("
    ) {
      const closeParen = findMatchingDelimiter(tokens, i + 2, "(", ")");
      if (closeParen > i + 2 && tokens[closeParen + 1]?.value === "{") {
        const closeBrace = findMatchingDelimiter(tokens, closeParen + 1, "{", "}");
        if (closeBrace > closeParen + 1) {
          const targets = findAllScreenCallsInBlock(tokens, closeParen + 2, closeBrace, [
            "View",
            "Screen"
          ]);
          for (const target of targets) {
            pushTransition(target, "swiftui.navigationDestination", i + 1, 0.78);
          }
        }
      }
      continue;
    }

    // 6. SwiftUI .sheet(...) { HelpSheet() } / .fullScreenCover(...) { ... }
    if (
      tok.kind === "punct" &&
      tok.value === "." &&
      tokens[i + 1]?.kind === "ident" &&
      (tokens[i + 1]?.value === "sheet" || tokens[i + 1]?.value === "fullScreenCover") &&
      tokens[i + 2]?.kind === "punct" &&
      tokens[i + 2]?.value === "("
    ) {
      const closeParen = findMatchingDelimiter(tokens, i + 2, "(", ")");
      if (closeParen > i + 2 && tokens[closeParen + 1]?.value === "{") {
        const closeBrace = findMatchingDelimiter(tokens, closeParen + 1, "{", "}");
        if (closeBrace > closeParen + 1) {
          const target = findFirstScreenCallInBlock(tokens, closeParen + 2, closeBrace, [
            "View",
            "Screen",
            "Sheet"
          ]);
          if (target) {
            pushTransition(target, "swiftui.sheet", i + 1, 0.76);
          }
        }
      }
      continue;
    }

    // 7. iOS UIKit: present(ModalViewController(), animated: true)
    if (
      tok.kind === "ident" &&
      tok.value === "present" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      const closeParen = findMatchingDelimiter(tokens, i + 1, "(", ")");
      if (closeParen > i + 1) {
        const args = splitTopLevelArgs(tokens, i + 2, closeParen);
        if (args.length >= 1) {
          const target = resolveUiKitControllerTarget(tokens, args[0].start, args[0].end, true);
          if (target) pushTransition(target, "uikit.present", i, 0.76);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Comment-Safe Visible Text Extraction
// ---------------------------------------------------------------------------

function extractVisibleTexts(
  tokens: SourceToken[],
  content: string,
  file: string,
  visibleTexts: AstVisibleTextEntry[]
): void {
  const pushText = (raw: string | undefined, line: number): void => {
    const trimmed = raw?.trim();
    if (!trimmed || trimmed.length < 2 || trimmed.length > 120 || /[{};]/.test(trimmed)) return;
    visibleTexts.push({ text: trimmed, file, line });
  };

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    // 1. Call-based UI text: Text("..."), Button("..."), NavigationLink("..."), ElevatedButton("...")
    if (
      tok.kind === "ident" &&
      (tok.value === "Text" ||
        tok.value === "Button" ||
        tok.value === "NavigationLink" ||
        tok.value === "ElevatedButton") &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      const closeParen = findMatchingDelimiter(tokens, i + 1, "(", ")");
      if (closeParen > i + 1) {
        const args = splitTopLevelArgs(tokens, i + 2, closeParen);
        if (args.length > 0) {
          const first = args[0];
          const firstTok = tokens[first.start];
          if (first.end === first.start + 1 && isStaticStringToken(firstTok)) {
            pushText(firstTok.value, tok.line);
          } else if (
            tok.value === "Text" &&
            firstTok?.kind === "ident" &&
            firstTok.value === "text" &&
            (tokens[first.start + 1]?.value === "=" || tokens[first.start + 1]?.value === ":") &&
            isStaticStringToken(tokens[first.start + 2])
          ) {
            pushText(tokens[first.start + 2].value, tok.line);
          }
        }
      }
      continue;
    }

    // 2. Named properties & JSX attributes: labelText:, hintText:, title=, placeholder=, accessibilityLabel=, contentDescription=
    if (tok.kind === "ident" && VISIBLE_TEXT_PROPS.has(tok.value)) {
      const sep = tokens[i + 1];
      if (
        (sep?.kind === "punct" && sep.value === ":") ||
        (sep?.kind === "symbol" && sep.value === "=")
      ) {
        const val = tokens[i + 2];
        if (isStaticStringToken(val)) {
          pushText(val.value, tok.line);
        } else if (
          val?.kind === "punct" &&
          val.value === "{" &&
          isStaticStringToken(tokens[i + 3]) &&
          tokens[i + 4]?.value === "}"
        ) {
          pushText(tokens[i + 3].value, tok.line);
        }
      }
      continue;
    }

    // 3. JSX <Text ...>Visible Label</Text> (strictly from non-comment tokens!)
    if (
      tok.kind === "symbol" &&
      tok.value === "<" &&
      tokens[i + 1]?.kind === "ident" &&
      tokens[i + 1]?.value === "Text"
    ) {
      // Find closing `>` of opening `<Text ...>` tag
      let cursor = i + 2;
      let openTagEnd = -1;
      let selfClosing = false;
      while (cursor < tokens.length) {
        if (tokens[cursor].kind === "punct" && tokens[cursor].value === "{") {
          const closeBrace = findMatchingDelimiter(tokens, cursor, "{", "}");
          if (closeBrace > cursor) {
            cursor = closeBrace + 1;
            continue;
          }
        }
        if (
          tokens[cursor].kind === "symbol" &&
          tokens[cursor].value === "/" &&
          tokens[cursor + 1]?.kind === "symbol" &&
          tokens[cursor + 1]?.value === ">"
        ) {
          selfClosing = true;
          break;
        }
        if (tokens[cursor].kind === "symbol" && tokens[cursor].value === ">") {
          openTagEnd = cursor;
          break;
        }
        cursor += 1;
      }

      if (!selfClosing && openTagEnd > 0) {
        // Find matching `</Text>`
        let closeLt = -1;
        let hasComplexChild = false;
        for (let k = openTagEnd + 1; k < tokens.length; k += 1) {
          if (
            tokens[k].kind === "symbol" &&
            tokens[k].value === "<" &&
            tokens[k + 1]?.kind === "symbol" &&
            tokens[k + 1]?.value === "/" &&
            tokens[k + 2]?.kind === "ident" &&
            tokens[k + 2]?.value === "Text" &&
            tokens[k + 3]?.kind === "symbol" &&
            tokens[k + 3]?.value === ">"
          ) {
            closeLt = k;
            break;
          }
          if (
            (tokens[k].kind === "symbol" && (tokens[k].value === "<" || tokens[k].value === ">")) ||
            (tokens[k].kind === "punct" && (tokens[k].value === "{" || tokens[k].value === "}"))
          ) {
            hasComplexChild = true;
            break;
          }
        }
        if (closeLt > openTagEnd && !hasComplexChild) {
          const rawSlice = content.slice(tokens[openTagEnd].end, tokens[closeLt].start);
          const collapsed = rawSlice.replace(/\s+/g, " ").trim();
          pushText(collapsed, tok.line);
        }
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Comment-Safe i18n Reference Extraction
// ---------------------------------------------------------------------------

function extractI18nRefs(tokens: SourceToken[], output: AstI18nReference[]): void {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    // Android R.string.key
    if (
      tok.kind === "ident" &&
      tok.value === "R" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.value === "string" &&
      tokens[i + 3]?.value === "." &&
      tokens[i + 4]?.kind === "ident"
    ) {
      output.push({ key: tokens[i + 4].value, line: tok.line });
      continue;
    }

    // Flutter l10n.key / S.current.key
    if (
      tok.kind === "ident" &&
      tok.value === "l10n" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.kind === "ident"
    ) {
      output.push({ key: tokens[i + 2].value, line: tok.line });
      continue;
    }
    if (
      tok.kind === "ident" &&
      tok.value === "S" &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.value === "current" &&
      tokens[i + 3]?.value === "." &&
      tokens[i + 4]?.kind === "ident"
    ) {
      output.push({ key: tokens[i + 4].value, line: tok.line });
      continue;
    }

    // Flutter AppLocalizations.of(context)!.key / S.of(context).key
    if (
      tok.kind === "ident" &&
      (tok.value === "AppLocalizations" || tok.value === "S") &&
      tokens[i + 1]?.value === "." &&
      tokens[i + 2]?.value === "of" &&
      tokens[i + 3]?.value === "("
    ) {
      const closeParen = findMatchingDelimiter(tokens, i + 3, "(", ")");
      if (closeParen > i + 3) {
        let cursor = closeParen + 1;
        if (
          tokens[cursor]?.kind === "symbol" &&
          (tokens[cursor]?.value === "!" || tokens[cursor]?.value === "?")
        ) {
          cursor += 1;
        }
        if (tokens[cursor]?.value === "." && tokens[cursor + 1]?.kind === "ident") {
          output.push({ key: tokens[cursor + 1].value, line: tok.line });
        }
      }
      continue;
    }

    // React Native / JS: t('key') or i18n.t('key')
    if (
      tok.kind === "ident" &&
      tok.value === "t" &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      const prev = tokens[i - 1];
      const allowedPrev =
        !prev ||
        prev.value !== "." ||
        (tokens[i - 2]?.kind === "ident" && tokens[i - 2]?.value === "i18n");
      if (allowedPrev && isStaticStringToken(tokens[i + 2])) {
        output.push({ key: tokens[i + 2].value, line: tok.line });
      }
      continue;
    }

    // iOS NSLocalizedString("key", ...)
    if (
      tok.kind === "ident" &&
      tok.value === "NSLocalizedString" &&
      tokens[i + 1]?.value === "(" &&
      isStaticStringToken(tokens[i + 2])
    ) {
      output.push({ key: tokens[i + 2].value, line: tok.line });
      continue;
    }

    // iOS String(localized: "key")
    if (
      tok.kind === "ident" &&
      tok.value === "String" &&
      tokens[i + 1]?.value === "(" &&
      tokens[i + 2]?.kind === "ident" &&
      tokens[i + 2]?.value === "localized" &&
      tokens[i + 3]?.value === ":" &&
      isStaticStringToken(tokens[i + 4])
    ) {
      output.push({ key: tokens[i + 4].value, line: tok.line });
    }
  }
}

// ---------------------------------------------------------------------------
// Lexer Helpers
// ---------------------------------------------------------------------------

function normalizeExt(ext: string): string {
  const trimmed = ext.trim().toLowerCase();
  if (!trimmed) return "";
  return trimmed.startsWith(".") ? trimmed : `.${trimmed}`;
}

function isDigit(ch: string): boolean {
  return ch >= "0" && ch <= "9";
}

function isIdentStart(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122) || code === 95 || code === 36) {
    return true;
  }
  return code >= 128 && /\p{L}/u.test(ch);
}

function isIdentPart(ch: string): boolean {
  if (!ch) return false;
  const code = ch.charCodeAt(0);
  if (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    (code >= 48 && code <= 57) ||
    code === 95 ||
    code === 36
  ) {
    return true;
  }
  return code >= 128 && /[\p{L}\p{N}]/u.test(ch);
}

function canStartJsRegex(tokens: SourceToken[]): boolean {
  const prev = tokens[tokens.length - 1];
  if (!prev) return true;
  if (prev.kind === "ident") return REGEX_PREV_KEYWORDS.has(prev.value);
  if (prev.kind === "number" || prev.kind === "string" || prev.kind === "template") return false;
  if (prev.kind === "punct") {
    return prev.value !== ")" && prev.value !== "]" && prev.value !== "}" && prev.value !== ".";
  }
  // Never treat JSX closing tag `</...>` or `>` as regex start
  if (prev.value === "<" || prev.value === ">") return false;
  return true;
}

function scanJsRegexLiteral(content: string, start: number): number {
  let i = start + 1;
  let inClass = false;
  while (i < content.length) {
    const ch = content[i];
    if (ch === "\n" || ch === "\r") return -1;
    if (ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      i += 1;
      continue;
    }
    if (ch === "]") {
      inClass = false;
      i += 1;
      continue;
    }
    if (ch === "/" && !inClass) {
      i += 1;
      while (i < content.length && /[a-z]/i.test(content[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return -1;
}

function scanSingleLineString(
  content: string,
  start: number,
  quote: string,
  raw: boolean
): { value: string; nextIndex: number } | undefined {
  let i = start + 1;
  let out = "";
  while (i < content.length) {
    const ch = content[i];
    if (ch === "\n" || ch === "\r") {
      return undefined;
    }
    if (!raw && ch === "\\") {
      const next = content[i + 1];
      if (next === undefined || next === "\n") return undefined;
      out += unescapeChar(next);
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value: out, nextIndex: i + 1 };
    }
    out += ch;
    i += 1;
  }
  return undefined;
}

function scanTripleQuoted(
  content: string,
  start: number,
  quote: string,
  raw: boolean,
  startLine: number
): { value: string; nextIndex: number; nextLine: number } {
  let i = start + 3;
  let line = startLine;
  let out = "";
  while (i < content.length) {
    const ch = content[i];
    if (!raw && ch === "\\") {
      const next = content[i + 1];
      if (next !== undefined) {
        if (next === "\n") line += 1;
        out += unescapeChar(next);
        i += 2;
        continue;
      }
    }
    if (ch === quote && content[i + 1] === quote && content[i + 2] === quote) {
      return { value: out, nextIndex: i + 3, nextLine: line };
    }
    if (ch === "\n") line += 1;
    out += ch;
    i += 1;
  }
  return { value: out, nextIndex: i, nextLine: line };
}

function scanTemplateString(
  content: string,
  start: number,
  startLine: number
): { value: string; nextIndex: number; nextLine: number } {
  let i = start + 1;
  let line = startLine;
  let out = "";
  while (i < content.length) {
    const ch = content[i];
    if (ch === "\\") {
      const next = content[i + 1];
      if (next !== undefined) {
        if (next === "\n") line += 1;
        out += unescapeChar(next);
        i += 2;
        continue;
      }
    }
    if (ch === "`") {
      return { value: out, nextIndex: i + 1, nextLine: line };
    }
    if (ch === "$" && content[i + 1] === "{") {
      out += "${";
      i += 2;
      let braceDepth = 1;
      while (i < content.length && braceDepth > 0) {
        const inner = content[i];
        if (inner === "\n") line += 1;
        if (inner === "\\") {
          out += content.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (inner === "{") braceDepth += 1;
        else if (inner === "}") braceDepth -= 1;
        out += inner;
        i += 1;
      }
      continue;
    }
    if (ch === "\n") line += 1;
    out += ch;
    i += 1;
  }
  return { value: out, nextIndex: i, nextLine: line };
}

function unescapeChar(ch: string): string {
  switch (ch) {
    case "n":
      return "\n";
    case "r":
      return "\r";
    case "t":
      return "\t";
    case "\\":
      return "\\";
    case "'":
      return "'";
    case '"':
      return '"';
    case "`":
      return "`";
    case "$":
      return "$";
    default:
      return ch;
  }
}

// ---------------------------------------------------------------------------
// Symbol & Constant Parsing Helpers
// ---------------------------------------------------------------------------

function parseConstantDeclaration(
  tokens: SourceToken[],
  keywordIndex: number
): { name: string; equalsIndex: number } | undefined {
  let cursor = keywordIndex + 1;
  // Skip extra modifiers like `const val` in Kotlin or `final const`
  while (
    cursor < tokens.length &&
    tokens[cursor].kind === "ident" &&
    (DECLARATION_KEYWORDS.has(tokens[cursor].value) || MODIFIER_KEYWORDS.has(tokens[cursor].value))
  ) {
    cursor += 1;
  }

  const first = tokens[cursor];
  if (!first || first.kind !== "ident") return undefined;

  // Case 1: `const LOGIN_ROUTE = ...` or `val HOME: String = ...`
  let nameToken = first;
  let scan = cursor + 1;

  // Optional Dart/Java explicit type before variable name: `const String profile = ...` or `final Map<String, Widget> routes = ...`
  if (tokens[scan]?.kind === "symbol" && tokens[scan]?.value === "<") {
    const closeAngle = findMatchingAngle(tokens, scan);
    if (closeAngle > scan) scan = closeAngle + 1;
  }
  if (tokens[scan]?.kind === "symbol" && tokens[scan]?.value === "?") {
    scan += 1;
  }
  if (tokens[scan]?.kind === "ident") {
    nameToken = tokens[scan];
    scan += 1;
  }

  // Optional TypeScript/Kotlin/Swift `: Type` annotation
  if (tokens[scan]?.kind === "punct" && tokens[scan]?.value === ":") {
    scan += 1;
    while (scan < tokens.length) {
      const t = tokens[scan];
      if (t.kind === "symbol" && t.value === "=") break;
      if (t.kind === "punct" && (t.value === ";" || t.value === "{" || t.value === "}")) {
        return undefined;
      }
      if (t.kind === "symbol" && t.value === "<") {
        const closeAngle = findMatchingAngle(tokens, scan);
        if (closeAngle > scan) {
          scan = closeAngle + 1;
          continue;
        }
      }
      scan += 1;
    }
  }

  if (tokens[scan]?.kind === "symbol" && tokens[scan]?.value === "=") {
    return { name: nameToken.value, equalsIndex: scan };
  }
  return undefined;
}

function findConstantRhsEnd(tokens: SourceToken[], start: number): number {
  let i = start;
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const startLine = tokens[start]?.line ?? 0;

  while (i < tokens.length) {
    const tok = tokens[i];
    if (tok.kind === "punct") {
      if (tok.value === "(") paren += 1;
      else if (tok.value === ")") {
        if (paren === 0) break;
        paren -= 1;
      } else if (tok.value === "[") bracket += 1;
      else if (tok.value === "]") {
        if (bracket === 0) break;
        bracket -= 1;
      } else if (tok.value === "{") brace += 1;
      else if (tok.value === "}") {
        if (brace === 0) break;
        brace -= 1;
      } else if (
        (tok.value === ";" || tok.value === ",") &&
        paren === 0 &&
        bracket === 0 &&
        brace === 0
      ) {
        break;
      }
    }

    if (paren === 0 && bracket === 0 && brace === 0) {
      // Stop before `as const` in TS
      if (tok.kind === "ident" && tok.value === "as") break;
      // Stop on new line when previous token was not a binary operator
      if (
        i > start &&
        tok.line > startLine &&
        tokens[i - 1].value !== "+" &&
        tokens[i - 1].value !== "."
      ) {
        break;
      }
    }
    i += 1;
  }
  return i;
}

function extractObjectLiteralConstants(
  tokens: SourceToken[],
  start: number,
  end: number,
  prefix: string[],
  qualified: Record<string, string>,
  bare: Record<string, string>,
  lookup: Record<string, string>
): void {
  const entries = parseObjectEntries(tokens, start, end);
  for (const entry of entries) {
    let keyName: string | undefined;
    if (entry.keyToken.kind === "ident") keyName = entry.keyToken.value;
    else if (entry.keyToken.kind === "string") keyName = entry.keyToken.value;
    if (!keyName || !isSafeRecordKey(keyName)) continue;

    const valTok = tokens[entry.valueStart];
    if (valTok?.kind === "punct" && valTok.value === "{") {
      const innerClose = findMatchingDelimiter(tokens, entry.valueStart, "{", "}");
      if (innerClose > entry.valueStart) {
        extractObjectLiteralConstants(
          tokens,
          entry.valueStart + 1,
          innerClose,
          [...prefix, keyName],
          qualified,
          bare,
          lookup
        );
      }
      continue;
    }

    // Strip trailing `as const` inside object value
    let valEnd = entry.valueEnd;
    for (let k = entry.valueStart; k < valEnd; k += 1) {
      if (tokens[k].kind === "ident" && tokens[k].value === "as") {
        valEnd = k;
        break;
      }
    }

    const resolved = resolveExpressionString(tokens, entry.valueStart, valEnd, {
      ...lookup,
      ...bare,
      ...qualified
    });
    if (resolved !== undefined) {
      const fullKey = [...prefix, keyName].join(".");
      if (isSafeRecordKey(fullKey) && !hasOwn(qualified, fullKey)) {
        qualified[fullKey] = resolved;
      }
      if (!hasOwn(bare, keyName)) {
        bare[keyName] = resolved;
      }
    }
  }
}

function resolveExpressionString(
  tokens: SourceToken[],
  start: number,
  end: number,
  symbols: Record<string, string>
): string | undefined {
  let s = start;
  let e = end;

  // Trim wrapping parentheses
  while (
    e - s >= 2 &&
    tokens[s]?.value === "(" &&
    findMatchingDelimiter(tokens, s, "(", ")") === e - 1
  ) {
    s += 1;
    e -= 1;
  }

  // Strip trailing TypeScript `as const` / `as string`
  for (let i = s; i < e; i += 1) {
    if (tokens[i].kind === "ident" && tokens[i].value === "as") {
      e = i;
      break;
    }
  }

  if (s >= e) return undefined;

  // Check for top-level `+` concatenation
  const plusPositions: number[] = [];
  let depth = 0;
  for (let i = s; i < e; i += 1) {
    const v = tokens[i].value;
    if (v === "(" || v === "[" || v === "{") depth += 1;
    else if (v === ")" || v === "]" || v === "}") depth = Math.max(0, depth - 1);
    else if (depth === 0 && tokens[i].kind === "symbol" && v === "+") {
      plusPositions.push(i);
    }
  }
  if (plusPositions.length > 0) {
    const parts: string[] = [];
    let partStart = s;
    for (const plusIdx of [...plusPositions, e]) {
      const part = resolveExpressionString(tokens, partStart, plusIdx, symbols);
      if (part === undefined) return undefined;
      parts.push(part);
      partStart = plusIdx + 1;
    }
    return parts.join("");
  }

  // Single string or template literal
  if (e - s === 1) {
    const tok = tokens[s];
    if (tok.kind === "string" || tok.kind === "template") {
      return resolveStringToken(tok, symbols);
    }
    if (tok.kind === "ident" && hasOwn(symbols, tok.value)) {
      return symbols[tok.value];
    }
    return undefined;
  }

  // Swift leading-dot shorthand: `.settings`
  if (e - s === 2 && tokens[s].value === "." && tokens[s + 1].kind === "ident") {
    const key = tokens[s + 1].value;
    return hasOwn(symbols, key) ? symbols[key] : undefined;
  }

  // Dotted member chain: `Routes.profile`, `ROUTES.checkout`, `Destinations.HOME`, `AppRoute.settings.rawValue`
  const chain: string[] = [];
  for (let i = s; i < e; i += 1) {
    const tok = tokens[i];
    if (tok.kind === "ident") {
      chain.push(tok.value);
    } else if (
      (tok.kind === "punct" && tok.value === ".") ||
      (tok.kind === "symbol" && (tok.value === "?" || tok.value === "!"))
    ) {
      continue;
    } else {
      return undefined;
    }
  }
  if (chain.length === 0) return undefined;

  const fullPath = chain.join(".");
  if (hasOwn(symbols, fullPath)) return symbols[fullPath];

  // Try stripping trailing `.route`, `.path`, `.rawValue`, `.name`
  if (chain.length >= 2 && SYMBOL_ACCESSOR_SUFFIXES.has(chain[chain.length - 1])) {
    const trimmed = chain.slice(0, -1).join(".");
    if (hasOwn(symbols, trimmed)) return symbols[trimmed];
  }

  return undefined;
}

function resolveSwiftRouteExpr(
  tokens: SourceToken[],
  start: number,
  end: number,
  enclosingEnum: string | undefined,
  symbols: Record<string, string>
): string | undefined {
  // Handle `.settings` with known enclosing enum type first
  if (
    enclosingEnum &&
    end - start >= 2 &&
    tokens[start]?.value === "." &&
    tokens[start + 1]?.kind === "ident"
  ) {
    const qualifiedKey = `${enclosingEnum}.${tokens[start + 1].value}`;
    if (hasOwn(symbols, qualifiedKey)) return symbols[qualifiedKey];
  }

  const resolved = resolveExpressionString(tokens, start, end, symbols);
  if (resolved) return resolved;

  // Fallback for non-String enum value like `NavigationLink(value: AppRoute.settings)`
  if (tokens[start]?.value === "." && tokens[start + 1]?.kind === "ident") {
    return enclosingEnum ? `${enclosingEnum}.${tokens[start + 1].value}` : tokens[start + 1].value;
  }
  const chain: string[] = [];
  for (let i = start; i < end; i += 1) {
    if (tokens[i].kind === "ident") chain.push(tokens[i].value);
    else if (tokens[i].value === ".") continue;
    else return undefined;
  }
  return chain.length > 0 ? chain.join(".") : undefined;
}

function resolveStringToken(
  token: SourceToken,
  symbols: Record<string, string>
): string | undefined {
  if (token.kind === "string") return token.value;
  if (token.kind === "template") {
    if (!token.value.includes("${")) return token.value;
    let allResolved = true;
    const expanded = token.value.replace(/\$\{([^}]+)\}/g, (_match, expr: string) => {
      const key = expr.trim();
      if (hasOwn(symbols, key)) return symbols[key];
      allResolved = false;
      return "";
    });
    return allResolved ? expanded : undefined;
  }
  return undefined;
}

function isStaticStringToken(
  token: SourceToken | undefined
): token is SourceToken & { kind: "string" | "template" } {
  if (!token) return false;
  if (token.kind === "string") return true;
  if (token.kind === "template" && !token.value.includes("${")) return true;
  return false;
}

function mergeSymbols(
  globalSymbols: SymbolTable | undefined,
  localConstants: Record<string, string>
): Record<string, string> {
  const merged: Record<string, string> = {};
  if (globalSymbols) {
    if (globalSymbols instanceof Map) {
      for (const [k, v] of globalSymbols.entries()) {
        if (isSafeRecordKey(k)) merged[k] = v;
      }
    } else {
      for (const [k, v] of Object.entries(globalSymbols)) {
        if (isSafeRecordKey(k)) merged[k] = v;
      }
    }
  }
  for (const [k, v] of Object.entries(localConstants)) {
    if (isSafeRecordKey(k)) merged[k] = v;
  }
  return merged;
}

// ---------------------------------------------------------------------------
// General AST / Token Stream Helpers
// ---------------------------------------------------------------------------

interface TokenRange {
  start: number;
  end: number;
}

interface ObjectEntry {
  keyToken: SourceToken;
  computedRange?: TokenRange;
  valueStart: number;
  valueEnd: number;
}

function findMatchingDelimiter(
  tokens: SourceToken[],
  openIndex: number,
  openChar: string,
  closeChar: string
): number {
  if (tokens[openIndex]?.value !== openChar) return -1;
  let depth = 0;
  for (let i = openIndex; i < tokens.length; i += 1) {
    const val = tokens[i].value;
    if (val === openChar) depth += 1;
    else if (val === closeChar) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function findMatchingAngle(tokens: SourceToken[], openIndex: number): number {
  if (tokens[openIndex]?.value !== "<") return -1;
  let depth = 0;
  const limit = Math.min(tokens.length, openIndex + 60);
  for (let i = openIndex; i < limit; i += 1) {
    const val = tokens[i].value;
    if (val === "<") depth += 1;
    else if (val === ">") {
      depth -= 1;
      if (depth === 0) return i;
    } else if (val === ";" || val === "{" || val === "}") {
      return -1;
    }
  }
  return -1;
}

function splitTopLevelArgs(tokens: SourceToken[], start: number, end: number): TokenRange[] {
  const args: TokenRange[] = [];
  let argStart = start;
  let paren = 0;
  let bracket = 0;
  let brace = 0;

  for (let i = start; i < end; i += 1) {
    const val = tokens[i].value;
    if (val === "(") paren += 1;
    else if (val === ")") paren = Math.max(0, paren - 1);
    else if (val === "[") bracket += 1;
    else if (val === "]") bracket = Math.max(0, bracket - 1);
    else if (val === "{") brace += 1;
    else if (val === "}") brace = Math.max(0, brace - 1);
    else if (val === "," && paren === 0 && bracket === 0 && brace === 0) {
      if (i > argStart) args.push({ start: argStart, end: i });
      argStart = i + 1;
    }
  }
  if (end > argStart) args.push({ start: argStart, end });
  return args;
}

function firstTopLevelArgRange(
  tokens: SourceToken[],
  start: number,
  end: number
): TokenRange | undefined {
  const args = splitTopLevelArgs(tokens, start, end);
  return args[0];
}

function extractNamedArguments(
  tokens: SourceToken[],
  start: number,
  end: number
): Map<string, TokenRange> {
  const map = new Map<string, TokenRange>();
  const args = splitTopLevelArgs(tokens, start, end);
  for (const arg of args) {
    if (
      arg.end - arg.start >= 3 &&
      tokens[arg.start].kind === "ident" &&
      tokens[arg.start + 1].kind === "punct" &&
      tokens[arg.start + 1].value === ":"
    ) {
      map.set(tokens[arg.start].value, { start: arg.start + 2, end: arg.end });
    }
  }
  return map;
}

function parseObjectEntries(tokens: SourceToken[], start: number, end: number): ObjectEntry[] {
  const entries: ObjectEntry[] = [];
  const items = splitTopLevelArgs(tokens, start, end);
  for (const item of items) {
    if (item.start >= item.end) continue;
    const first = tokens[item.start];

    // Computed key: `[ROUTES.checkout]: CheckoutScreen`
    if (first.kind === "punct" && first.value === "[") {
      const closeBracket = findMatchingDelimiter(tokens, item.start, "[", "]");
      if (
        closeBracket > item.start &&
        closeBracket + 1 < item.end &&
        tokens[closeBracket + 1].kind === "punct" &&
        tokens[closeBracket + 1].value === ":"
      ) {
        entries.push({
          keyToken: first,
          computedRange: { start: item.start + 1, end: closeBracket },
          valueStart: closeBracket + 2,
          valueEnd: item.end
        });
      }
      continue;
    }

    // Standard `key: value`
    if (
      (first.kind === "ident" || first.kind === "string") &&
      item.start + 2 < item.end &&
      tokens[item.start + 1].kind === "punct" &&
      tokens[item.start + 1].value === ":"
    ) {
      entries.push({
        keyToken: first,
        valueStart: item.start + 2,
        valueEnd: item.end
      });
    }
  }
  return entries;
}

function resolveObjectEntryKey(
  tokens: SourceToken[],
  entry: ObjectEntry,
  symbols: Record<string, string>
): string | undefined {
  if (entry.computedRange) {
    return resolveExpressionString(
      tokens,
      entry.computedRange.start,
      entry.computedRange.end,
      symbols
    );
  }
  if (entry.keyToken.kind === "ident" || entry.keyToken.kind === "string") {
    return entry.keyToken.value;
  }
  return undefined;
}

function findReturnedComponent(
  tokens: SourceToken[],
  start: number,
  end: number
): string | undefined {
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (
      (tok.kind === "symbol" && tok.value === "=>") ||
      (tok.kind === "ident" && tok.value === "return")
    ) {
      const next = tokens[i + 1];
      if (next?.kind === "ident" && isPascalCase(next.value)) {
        return next.value;
      }
    }
  }
  return undefined;
}

function matchMemberCall(
  tokens: SourceToken[],
  receiverIndex: number
): { receiver: string; method: string; openParen: number; closeParen: number } | undefined {
  const receiver = tokens[receiverIndex].value;
  let cursor = receiverIndex + 1;
  if (
    tokens[cursor]?.kind === "symbol" &&
    (tokens[cursor]?.value === "?" || tokens[cursor]?.value === "!")
  ) {
    cursor += 1;
  }
  if (tokens[cursor]?.kind !== "punct" || tokens[cursor]?.value !== ".") return undefined;
  const methodTok = tokens[cursor + 1];
  if (!methodTok || methodTok.kind !== "ident") return undefined;

  let openParen = cursor + 2;
  if (tokens[openParen]?.kind === "symbol" && tokens[openParen]?.value === "<") {
    const closeAngle = findMatchingAngle(tokens, openParen);
    if (closeAngle > openParen) openParen = closeAngle + 1;
  }
  if (tokens[openParen]?.kind !== "punct" || tokens[openParen]?.value !== "(") return undefined;
  const closeParen = findMatchingDelimiter(tokens, openParen, "(", ")");
  if (closeParen <= openParen) return undefined;

  return { receiver, method: methodTok.value, openParen, closeParen };
}

function extractFlutterPageRouteTarget(
  tokens: SourceToken[],
  start: number,
  end: number
): string | undefined {
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (
      tok.kind === "ident" &&
      (tok.value === "MaterialPageRoute" ||
        tok.value === "CupertinoPageRoute" ||
        tok.value === "PageRouteBuilder")
    ) {
      let openParen = i + 1;
      if (tokens[openParen]?.value === "<") {
        const closeAngle = findMatchingAngle(tokens, openParen);
        if (closeAngle > openParen) openParen = closeAngle + 1;
      }
      if (tokens[openParen]?.value === "(") {
        const closeParen = findMatchingDelimiter(tokens, openParen, "(", ")");
        if (closeParen > openParen) {
          const named = extractNamedArguments(tokens, openParen + 1, closeParen);
          const builder = named.get("builder") ?? named.get("pageBuilder");
          if (builder) {
            return extractFlutterBuilderTarget(tokens, builder.start, builder.end);
          }
        }
      }
    }
  }
  return undefined;
}

function extractNavigationResetTargets(
  tokens: SourceToken[],
  start: number,
  end: number,
  symbols: Record<string, string>
): string[] {
  const results: string[] = [];
  for (let i = start; i < end; i += 1) {
    if (
      tokens[i].kind === "ident" &&
      tokens[i].value === "routes" &&
      tokens[i + 1]?.value === ":" &&
      tokens[i + 2]?.value === "["
    ) {
      const closeBracket = findMatchingDelimiter(tokens, i + 2, "[", "]");
      if (closeBracket <= i + 2) continue;
      for (let k = i + 3; k < closeBracket; k += 1) {
        if (tokens[k].value === "{") {
          const closeObj = findMatchingDelimiter(tokens, k, "{", "}");
          if (closeObj > k) {
            const entries = parseObjectEntries(tokens, k + 1, closeObj);
            const nameEntry = entries.find(
              (entry) => entry.keyToken.kind === "ident" && entry.keyToken.value === "name"
            );
            if (nameEntry) {
              const target = resolveExpressionString(
                tokens,
                nameEntry.valueStart,
                nameEntry.valueEnd,
                symbols
              );
              if (target) results.push(target);
            }
            k = closeObj;
          }
        }
      }
    }
  }
  return results;
}

function resolveUiKitControllerTarget(
  tokens: SourceToken[],
  start: number,
  end: number,
  requireControllerSuffix = false
): string | undefined {
  const first = tokens[start];
  if (!first || first.kind !== "ident") return undefined;
  if (
    isPascalCase(first.value) &&
    tokens[start + 1]?.value === "(" &&
    (!requireControllerSuffix || /(?:ViewController|Controller)$/.test(first.value))
  ) {
    return first.value;
  }
  // Look backward in nearby tokens for `let vc = DetailViewController()`
  if (end === start + 1 && !isPascalCase(first.value)) {
    const varName = first.value;
    for (let k = start - 1; k >= Math.max(0, start - 60); k -= 1) {
      if (
        tokens[k].kind === "ident" &&
        tokens[k].value === varName &&
        tokens[k + 1]?.value === "=" &&
        tokens[k + 2]?.kind === "ident" &&
        isPascalCase(tokens[k + 2].value) &&
        tokens[k + 3]?.value === "(" &&
        (!requireControllerSuffix || /(?:ViewController|Controller)$/.test(tokens[k + 2].value))
      ) {
        return tokens[k + 2].value;
      }
    }
  }
  return undefined;
}

function findFirstPascalCall(
  tokens: SourceToken[],
  start: number,
  end: number
): string | undefined {
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (
      tok.kind === "ident" &&
      isPascalCase(tok.value) &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      return tok.value;
    }
  }
  return undefined;
}

function findFirstScreenCallInBlock(
  tokens: SourceToken[],
  start: number,
  end: number,
  suffixes: string[]
): string | undefined {
  const regex = new RegExp(`(?:${suffixes.join("|")})$`);
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (
      tok.kind === "ident" &&
      isPascalCase(tok.value) &&
      regex.test(tok.value) &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      return tok.value;
    }
  }
  return undefined;
}

function findAllScreenCallsInBlock(
  tokens: SourceToken[],
  start: number,
  end: number,
  suffixes: string[]
): string[] {
  const regex = new RegExp(`(?:${suffixes.join("|")})$`);
  const found: string[] = [];
  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (
      tok.kind === "ident" &&
      isPascalCase(tok.value) &&
      regex.test(tok.value) &&
      tokens[i + 1]?.kind === "punct" &&
      tokens[i + 1]?.value === "("
    ) {
      found.push(tok.value);
    }
  }
  return found;
}

function collectSuperTypes(tokens: SourceToken[], start: number, end: number): string[] {
  const supers: string[] = [];
  let inSuperClause = false;
  let paren = 0;

  for (let i = start; i < end; i += 1) {
    const tok = tokens[i];
    if (tok.value === "(") {
      paren += 1;
      continue;
    }
    if (tok.value === ")") {
      paren = Math.max(0, paren - 1);
      continue;
    }
    if (paren > 0) continue;

    if (
      (tok.kind === "ident" &&
        (tok.value === "extends" || tok.value === "implements" || tok.value === "with")) ||
      (tok.kind === "punct" && tok.value === ":")
    ) {
      inSuperClause = true;
      continue;
    }
    if (inSuperClause && tok.kind === "ident" && isPascalCase(tok.value)) {
      supers.push(tok.value);
    }
  }
  return supers;
}

function findFunctionBodyBrace(tokens: SourceToken[], start: number): number | undefined {
  let cursor = start;
  if (tokens[cursor]?.value === "<") {
    const closeAngle = findMatchingAngle(tokens, cursor);
    if (closeAngle > cursor) cursor = closeAngle + 1;
  }
  if (tokens[cursor]?.value === "(") {
    const closeParen = findMatchingDelimiter(tokens, cursor, "(", ")");
    if (closeParen > cursor) cursor = closeParen + 1;
  }
  const limit = Math.min(tokens.length, cursor + 30);
  for (let i = cursor; i < limit; i += 1) {
    if (tokens[i].value === "{") return i;
    if (tokens[i].value === ";") return undefined;
  }
  return undefined;
}

function findNextAtSameParen(tokens: SourceToken[], start: number, target: string): number {
  let paren = 0;
  const limit = Math.min(tokens.length, start + 60);
  for (let i = start; i < limit; i += 1) {
    const val = tokens[i].value;
    if (val === "(") paren += 1;
    else if (val === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && val === target) return i;
    else if (paren === 0 && val === ";") return -1;
  }
  return -1;
}

function findHeaderTokenBeforeBraceOrStmt(
  tokens: SourceToken[],
  start: number,
  target: string
): number {
  const limit = Math.min(tokens.length, start + 24);
  for (let i = start; i < limit; i += 1) {
    const val = tokens[i].value;
    if (val === target) return i;
    if (val === "{" || val === "}" || val === ";") return -1;
  }
  return -1;
}

function findHeaderTokenBeforeStmtEnd(
  tokens: SourceToken[],
  start: number,
  target: string
): number {
  let paren = 0;
  const limit = Math.min(tokens.length, start + 48);
  for (let i = start; i < limit; i += 1) {
    const val = tokens[i].value;
    if (val === "(") paren += 1;
    else if (val === ")") paren = Math.max(0, paren - 1);
    else if (paren === 0 && val === target) return i;
    else if (paren === 0 && (val === ";" || val === "}")) return -1;
  }
  return -1;
}

function findExprEnd(tokens: SourceToken[], start: number, stopChars: string[]): number {
  let paren = 0;
  let bracket = 0;
  let brace = 0;
  const stopSet = new Set(stopChars);
  let i = start;
  const startLine = tokens[start]?.line ?? 0;

  while (i < tokens.length) {
    const val = tokens[i].value;
    if (val === "(") paren += 1;
    else if (val === ")") {
      if (paren === 0) break;
      paren -= 1;
    } else if (val === "[") bracket += 1;
    else if (val === "]") {
      if (bracket === 0) break;
      bracket -= 1;
    } else if (val === "{") brace += 1;
    else if (val === "}") {
      if (brace === 0) break;
      brace -= 1;
    } else if (paren === 0 && bracket === 0 && brace === 0) {
      if (stopSet.has(val)) break;
      if (
        i > start &&
        tokens[i].line > startLine &&
        tokens[i - 1].value !== "+" &&
        tokens[i - 1].value !== "."
      ) {
        break;
      }
    }
    i += 1;
  }
  return i;
}

function findTokenWithin(
  tokens: SourceToken[],
  start: number,
  maxDistance: number,
  kind: SourceTokenKind,
  value: string
): number {
  const limit = Math.min(tokens.length, start + maxDistance);
  for (let i = start; i < limit; i += 1) {
    if (tokens[i].kind === kind && tokens[i].value === value) return i;
  }
  return -1;
}

function findEnclosingScreen(
  spans: ScreenSpan[],
  tokenIndex: number,
  line: number,
  file: string
): string {
  // Prefer exact enclosing brace span
  let bestSpan: ScreenSpan | undefined;
  for (const span of spans) {
    if (
      span.endToken !== undefined &&
      tokenIndex >= span.startToken &&
      tokenIndex <= span.endToken
    ) {
      bestSpan = span;
    }
  }
  if (bestSpan) return bestSpan.name;

  // Fallback to nearest preceding screen declaration in the file
  let candidate: string | undefined;
  for (const span of spans) {
    if (span.line <= line) candidate = span.name;
    else break;
  }
  if (candidate) return candidate;

  const base = path.posix.basename(file, path.posix.extname(file));
  return base || file;
}

function isLikelyRouteTarget(route: string, target: string, file: string): boolean {
  if (ROUTE_TARGET_EXCLUSIONS.has(target)) return false;
  if (/(Screen|Page|View|Route|Activity|Fragment)$/.test(target)) return true;
  if (route.startsWith("/") && /(?:router|route|navigation|nav)/i.test(file)) return true;
  return false;
}

function isPascalCase(value: string): boolean {
  return /^[A-Z][A-Za-z0-9_]*$/.test(value);
}

function slugify(value: string): string {
  return (
    value
      .toLocaleLowerCase("en-US")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 80) || "flow"
  );
}

function hasOwn(obj: Record<string, string>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

function isSafeRecordKey(key: string): boolean {
  return key !== "__proto__" && key !== "constructor" && key !== "prototype";
}

function dedupeByKey<T>(items: T[], keyOf: (item: T) => string): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const key = keyOf(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function dedupeHighestConfidence<T extends { confidence: number }>(
  items: T[],
  keyOf: (item: T) => string
): T[] {
  const best = new Map<string, T>();
  for (const item of items) {
    const key = keyOf(item);
    const existing = best.get(key);
    if (!existing || item.confidence > existing.confidence) {
      best.set(key, item);
    }
  }
  return [...best.values()];
}
