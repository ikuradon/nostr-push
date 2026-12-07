/**
 * Minimal JSON Schema (2020-12 subset) validator. No code generation, so it runs under a
 * strict CSP and in Service Workers. Supported keywords: type, enum, const, properties,
 * required, additionalProperties, items, minItems, maxItems, minLength, maxLength,
 * pattern, minimum, maximum, anyOf, oneOf, $ref (local `#/$defs/...`).
 */

export interface JsonSchema {
  $id?: string;
  $schema?: string;
  $ref?: string;
  $defs?: Record<string, JsonSchema>;
  title?: string;
  description?: string;
  type?: JsonType | JsonType[];
  enum?: readonly unknown[];
  const?: unknown;
  properties?: Record<string, JsonSchema>;
  required?: readonly string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  minItems?: number;
  maxItems?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  minimum?: number;
  maximum?: number;
  anyOf?: JsonSchema[];
  oneOf?: JsonSchema[];
}

export type JsonType = "object" | "array" | "string" | "integer" | "number" | "boolean" | "null";

export interface ValidationError {
  path: string;
  message: string;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: ValidationError[] };

const typeOf = (v: unknown): JsonType => {
  if (v === null) {
    return "null";
  }
  if (Array.isArray(v)) {
    return "array";
  }
  if (typeof v === "number") {
    return Number.isInteger(v) ? "integer" : "number";
  }
  return typeof v as JsonType;
};

const typeMatches = (actual: JsonType, expected: JsonType): boolean =>
  actual === expected || (expected === "number" && actual === "integer");

const resolveRef = (root: JsonSchema, ref: string): JsonSchema => {
  const m = /^#\/\$defs\/(.+)$/.exec(ref);
  const target = m ? root.$defs?.[m[1] as string] : undefined;
  if (!target) {
    throw new Error(`unresolvable $ref ${ref}`);
  }
  return target;
};

const deepEqual = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);

const patternCache = new Map<string, RegExp>();
const re = (p: string): RegExp => {
  let r = patternCache.get(p);
  if (!r) {
    r = new RegExp(p, "u");
    patternCache.set(p, r);
  }
  return r;
};

const check = (
  root: JsonSchema,
  schema: JsonSchema,
  value: unknown,
  path: string,
  errors: ValidationError[],
): void => {
  if (schema.$ref) {
    check(root, resolveRef(root, schema.$ref), value, path, errors);
    return;
  }
  const t = typeOf(value);
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type : [schema.type];
    if (!types.some((x) => typeMatches(t, x))) {
      errors.push({ path, message: `expected ${types.join("|")}, got ${t}` });
      return;
    }
  }
  if (schema.const !== undefined && !deepEqual(schema.const, value)) {
    errors.push({ path, message: `expected ${JSON.stringify(schema.const)}` });
  }
  if (schema.enum && !schema.enum.some((e) => deepEqual(e, value))) {
    errors.push({ path, message: `not one of ${JSON.stringify(schema.enum)}` });
  }
  if (t === "string") {
    const s = value as string;
    const len = [...s].length;
    if (schema.minLength !== undefined && len < schema.minLength) {
      errors.push({ path, message: `shorter than ${schema.minLength}` });
    }
    if (schema.maxLength !== undefined && len > schema.maxLength) {
      errors.push({ path, message: `longer than ${schema.maxLength}` });
    }
    if (schema.pattern !== undefined && !re(schema.pattern).test(s)) {
      errors.push({ path, message: `does not match ${schema.pattern}` });
    }
  }
  if (t === "integer" || t === "number") {
    const n = value as number;
    if (schema.minimum !== undefined && n < schema.minimum) {
      errors.push({ path, message: `below ${schema.minimum}` });
    }
    if (schema.maximum !== undefined && n > schema.maximum) {
      errors.push({ path, message: `above ${schema.maximum}` });
    }
  }
  if (t === "array") {
    const a = value as unknown[];
    if (schema.minItems !== undefined && a.length < schema.minItems) {
      errors.push({ path, message: `fewer than ${schema.minItems} items` });
    }
    if (schema.maxItems !== undefined && a.length > schema.maxItems) {
      errors.push({ path, message: `more than ${schema.maxItems} items` });
    }
    if (schema.items) {
      const items = schema.items;
      a.forEach((x, i) => {
        check(root, items, x, `${path}/${i}`, errors);
      });
    }
  }
  if (t === "object") {
    const o = value as Record<string, unknown>;
    for (const r of schema.required ?? []) {
      if (!Object.hasOwn(o, r)) {
        errors.push({ path: `${path}/${r}`, message: "required" });
      }
    }
    const props = schema.properties ?? {};
    for (const [k, v] of Object.entries(o)) {
      const ps = props[k];
      if (ps) {
        check(root, ps, v, `${path}/${k}`, errors);
      } else if (schema.additionalProperties === false) {
        errors.push({ path: `${path}/${k}`, message: "unexpected property" });
      } else if (typeof schema.additionalProperties === "object") {
        check(root, schema.additionalProperties, v, `${path}/${k}`, errors);
      }
    }
  }
  if (schema.anyOf) {
    const ok = schema.anyOf.some((s) => {
      const e: ValidationError[] = [];
      check(root, s, value, path, e);
      return e.length === 0;
    });
    if (!ok) {
      errors.push({ path, message: "matches none of anyOf" });
    }
  }
  if (schema.oneOf) {
    const n = schema.oneOf.filter((s) => {
      const e: ValidationError[] = [];
      check(root, s, value, path, e);
      return e.length === 0;
    }).length;
    if (n !== 1) {
      errors.push({ path, message: `matches ${n} of oneOf` });
    }
  }
};

export const validate = <T>(schema: JsonSchema, value: unknown): ValidationResult<T> => {
  const errors: ValidationError[] = [];
  check(schema, schema, value, "", errors);
  return errors.length === 0 ? { ok: true, value: value as T } : { ok: false, errors };
};

export const formatErrors = (errors: ValidationError[]): string =>
  errors
    .slice(0, 5)
    .map((e) => `${e.path || "/"}: ${e.message}`)
    .join("; ");
