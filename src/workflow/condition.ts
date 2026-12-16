// Condition expressions for edges, grammar as in Fabro:
//   Expr      ::= OrExpr
//   OrExpr    ::= AndExpr ('||' AndExpr)*
//   AndExpr   ::= UnaryExpr ('&&' UnaryExpr)*
//   UnaryExpr ::= '!' UnaryExpr | Clause
//   Clause    ::= Key Op Value | Key          (Key alone = truthiness check)
//   Op        ::= = != > < >= <= contains matches

export type Op = "=" | "!=" | ">" | "<" | ">=" | "<=" | "contains" | "matches";

export type ConditionAst =
  | { kind: "or"; items: ConditionAst[] }
  | { kind: "and"; items: ConditionAst[] }
  | { kind: "not"; item: ConditionAst }
  | { kind: "truthy"; key: string }
  | { kind: "compare"; key: string; op: Op; value: string };

export interface ConditionScope {
  outcome?: string;
  preferred_label?: string;
  context: Record<string, unknown>;
}

export class ConditionError extends Error {
  constructor(message: string, expression: string) {
    super(`${message} in condition "${expression}"`);
    this.name = "ConditionError";
  }
}

const KEY_RE = /^[A-Za-z_][A-Za-z0-9_.\-]*/;
const SYMBOL_OPS: Op[] = ["!=", ">=", "<=", "=", ">", "<"];

export function parseCondition(expression: string): ConditionAst {
  const src = expression;
  let i = 0;

  const skipWs = () => {
    while (i < src.length && /\s/.test(src[i]!)) i++;
  };
  const startsWith = (s: string) => src.startsWith(s, i);
  const fail = (msg: string): never => {
    throw new ConditionError(`${msg} at position ${i + 1}`, expression);
  };

  const parseValue = (): string => {
    skipWs();
    if (src[i] === '"') {
      i++;
      let out = "";
      while (i < src.length && src[i] !== '"') {
        if (src[i] === "\\" && i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        out += src[i];
        i++;
      }
      if (i >= src.length) fail("Unclosed string");
      i++;
      return out;
    }
    let out = "";
    while (i < src.length && !/\s/.test(src[i]!) && !startsWith("&&") && !startsWith("||")) {
      out += src[i];
      i++;
    }
    if (!out) fail("Value expected");
    return out;
  };

  const parseClause = (): ConditionAst => {
    skipWs();
    const m = KEY_RE.exec(src.slice(i));
    if (!m) return fail("Key expected");
    const key = m[0];
    i += key.length;
    skipWs();
    for (const op of SYMBOL_OPS) {
      if (startsWith(op)) {
        i += op.length;
        return { kind: "compare", key, op, value: parseValue() };
      }
    }
    for (const op of ["contains", "matches"] as const) {
      if (startsWith(op) && (i + op.length >= src.length || /\s/.test(src[i + op.length]!))) {
        i += op.length;
        return { kind: "compare", key, op, value: parseValue() };
      }
    }
    return { kind: "truthy", key };
  };

  const parseUnary = (): ConditionAst => {
    skipWs();
    if (src[i] === "!" && src[i + 1] !== "=") {
      i++;
      return { kind: "not", item: parseUnary() };
    }
    return parseClause();
  };

  const parseAnd = (): ConditionAst => {
    const items = [parseUnary()];
    skipWs();
    while (startsWith("&&")) {
      i += 2;
      items.push(parseUnary());
      skipWs();
    }
    return items.length === 1 ? items[0]! : { kind: "and", items };
  };

  const parseOr = (): ConditionAst => {
    const items = [parseAnd()];
    skipWs();
    while (startsWith("||")) {
      i += 2;
      items.push(parseAnd());
      skipWs();
    }
    return items.length === 1 ? items[0]! : { kind: "or", items };
  };

  skipWs();
  if (i >= src.length) fail("Empty condition");
  const ast = parseOr();
  skipWs();
  if (i < src.length) fail(`Unexpected '${src.slice(i)}'`);
  return ast;
}

function stringify(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return JSON.stringify(value);
}

export function resolveKey(key: string, scope: ConditionScope): unknown {
  if (key === "outcome") return scope.outcome ?? "";
  if (key === "preferred_label") return scope.preferred_label ?? "";
  if (key.startsWith("context.")) {
    if (key in scope.context) return scope.context[key];
    return scope.context[key.slice("context.".length)];
  }
  return scope.context[key];
}

export function isTruthy(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  const s = stringify(value);
  return s !== "" && s !== "false" && s !== "0";
}

function compare(op: Op, actual: unknown, expected: string): boolean {
  const a = stringify(actual);
  switch (op) {
    case "=":
    case "!=": {
      const na = Number(a);
      const ne = Number(expected);
      const equal = a !== "" && expected !== "" && !Number.isNaN(na) && !Number.isNaN(ne) ? na === ne : a === expected;
      return op === "=" ? equal : !equal;
    }
    case ">":
    case "<":
    case ">=":
    case "<=": {
      const na = Number(a);
      const ne = Number(expected);
      if (a === "" || Number.isNaN(na) || Number.isNaN(ne)) return false;
      if (op === ">") return na > ne;
      if (op === "<") return na < ne;
      if (op === ">=") return na >= ne;
      return na <= ne;
    }
    case "contains":
      if (Array.isArray(actual)) return actual.some((item) => stringify(item) === expected);
      return a.includes(expected);
    case "matches":
      try {
        return new RegExp(expected).test(a);
      } catch {
        return false;
      }
  }
}

export function evaluateCondition(ast: ConditionAst, scope: ConditionScope): boolean {
  switch (ast.kind) {
    case "or":
      return ast.items.some((item) => evaluateCondition(item, scope));
    case "and":
      return ast.items.every((item) => evaluateCondition(item, scope));
    case "not":
      return !evaluateCondition(ast.item, scope);
    case "truthy":
      return isTruthy(resolveKey(ast.key, scope));
    case "compare":
      return compare(ast.op, resolveKey(ast.key, scope), ast.value);
  }
}

const LABEL_KEY = /^((?:context\.)?internal\.label\.)(.+)$/;

/** Nodes whose last label a condition asks for (internal.label.NODE) */
export function labelNodes(ast: ConditionAst): string[] {
  if (ast.kind === "or" || ast.kind === "and") return ast.items.flatMap(labelNodes);
  if (ast.kind === "not") return labelNodes(ast.item);
  const node = LABEL_KEY.exec(ast.key)?.[2];
  return node === undefined ? [] : [node];
}

/** The condition with the nodes in internal.label.NODE renamed, for a workflow copied into another one */
export function renameLabelNodes(ast: ConditionAst, rename: (id: string) => string): ConditionAst {
  if (ast.kind === "or" || ast.kind === "and") return { ...ast, items: ast.items.map((item) => renameLabelNodes(item, rename)) };
  if (ast.kind === "not") return { ...ast, item: renameLabelNodes(ast.item, rename) };
  return { ...ast, key: ast.key.replace(LABEL_KEY, (_, prefix: string, id: string) => prefix + rename(id)) };
}
