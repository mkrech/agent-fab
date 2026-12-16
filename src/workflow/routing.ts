// Routing directives from agent responses (Fabro output_schema="routing").
// It looks for the last balanced JSON object with at least one known field.

export type Outcome = "succeeded" | "failed" | "partially_succeeded" | "skipped";

export const OUTCOMES: readonly Outcome[] = ["succeeded", "failed", "partially_succeeded", "skipped"];

export interface RoutingDirective {
  outcome?: Outcome;
  preferred_next_label?: string;
  failure_reason?: string;
  suggested_next_ids?: string[];
  context_updates?: Record<string, unknown>;
}

const ROUTING_FIELDS = ["outcome", "preferred_next_label", "failure_reason", "suggested_next_ids", "context_updates"];

/**
 * All balanced {...} sections (strings are respected), in order of their end. A JSON string cannot
 * contain a line break, so one inside a "string" means the quote was prose or tool output (`{
 * expected near "foo`): the objects opened so far are dropped and the scan goes on after it,
 * instead of reading the rest of the text, the directive included, as one string.
 */
export function findJsonObjects(text: string): string[] {
  const found: string[] = [];
  const stack: number[] = [];
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (ch === "\n" || ch === "\r") {
        inString = false;
        escaped = false;
        stack.length = 0;
      } else if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"' && stack.length > 0) {
      inString = true;
    } else if (ch === "{") {
      stack.push(i);
    } else if (ch === "}" && stack.length > 0) {
      const start = stack.pop()!;
      found.push(text.slice(start, i + 1));
    }
  }
  return found;
}

export interface DirectiveResult {
  directive?: RoutingDirective;
  /** Error if an object with routing fields was found but is mistyped */
  error?: string;
  /** Without a directive: why the object that was meant as one is no valid JSON */
  invalid?: string;
}

/** Where an object with a routing field as its first key begins */
const DIRECTIVE_START = new RegExp(`\\{\\s*"(?:${ROUTING_FIELDS.join("|")})"\\s*:`, "g");

/**
 * The object at the end of the text whose last closing brackets are missing, completed: models
 * forget one after a nested object, and do so again when asked to correct it. Only for a text that
 * ends with a closing bracket; one that ends elsewhere was cut off, and what it lacks is unknown.
 */
function completedObject(text: string): string | undefined {
  const end = text.replace(/[\s`]+$/, "");
  if (!/[}\]]$/.test(end)) return undefined;
  for (const { index } of end.matchAll(DIRECTIVE_START)) {
    const open: string[] = [];
    let inString = false;
    let balanced = false;
    for (let i = index; i < end.length && !balanced; i++) {
      const ch = end[i]!;
      if (inString) {
        if (ch === "\\") i++;
        else if (ch === '"') inString = false;
      } else if (ch === '"') inString = true;
      else if (ch === "{") open.push("}");
      else if (ch === "[") open.push("]");
      else if (ch === open.at(-1)) {
        open.pop();
        balanced = open.length === 0;
      }
    }
    if (balanced || inString) continue;
    const completed = end.slice(index) + open.reverse().join("");
    try {
      JSON.parse(completed);
      return completed;
    } catch {
      // not only its end is missing
    }
  }
  return undefined;
}

/** What JSON.parse says about the last object that begins like a directive */
function whyInvalid(text: string): string | undefined {
  const start = [...text.matchAll(DIRECTIVE_START)].at(-1)?.index;
  if (start === undefined) return undefined;
  try {
    JSON.parse(text.slice(start).replace(/[\s`]+$/, ""));
    return undefined;
  } catch (error) {
    return (error as Error).message;
  }
}

export function validateDirective(obj: Record<string, unknown>): string | undefined {
  if (obj.outcome !== undefined && !OUTCOMES.includes(obj.outcome as Outcome)) {
    return `outcome must be one of ${OUTCOMES.join(", ")}`;
  }
  for (const key of ["preferred_next_label", "failure_reason"]) {
    if (obj[key] !== undefined && typeof obj[key] !== "string") return `${key} must be a string`;
  }
  if (obj.suggested_next_ids !== undefined) {
    if (!Array.isArray(obj.suggested_next_ids) || obj.suggested_next_ids.some((x) => typeof x !== "string")) {
      return "suggested_next_ids must be an array of strings";
    }
  }
  if (obj.context_updates !== undefined) {
    const cu = obj.context_updates;
    if (typeof cu !== "object" || cu === null || Array.isArray(cu)) return "context_updates must be an object";
  }
  return undefined;
}

export function extractDirective(text: string): DirectiveResult {
  const candidates = findJsonObjects(text);
  const completed = completedObject(text);
  if (completed) candidates.push(completed);
  for (let k = candidates.length - 1; k >= 0; k--) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidates[k]!);
    } catch {
      continue;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
    const obj = parsed as Record<string, unknown>;
    if (!ROUTING_FIELDS.some((f) => f in obj)) continue;
    const error = validateDirective(obj);
    if (error) return { error };
    const directive: RoutingDirective = {};
    for (const f of ROUTING_FIELDS) {
      if (obj[f] !== undefined) (directive as Record<string, unknown>)[f] = obj[f];
    }
    return { directive };
  }
  const invalid = whyInvalid(text);
  return invalid ? { invalid } : {};
}
