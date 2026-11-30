import { type ReadOptions, readJson } from './body.ts';
import { HttpError } from './errors.ts';

/**
 * The Standard Schema v1 interface (https://standardschema.dev). Any conforming validator works
 * here without this package depending on it.
 */
export interface StandardSchema<Input = unknown, Output = Input> {
  readonly '~standard': {
    readonly version: 1;
    readonly vendor: string;
    readonly validate: (value: unknown) => StandardResult<Output> | Promise<StandardResult<Output>>;
    readonly types?: { readonly input: Input; readonly output: Output } | undefined;
  };
}

export type StandardResult<Output> =
  | { readonly value: Output; readonly issues?: undefined }
  | { readonly issues: ReadonlyArray<StandardIssue> };

export interface StandardIssue {
  readonly message: string;
  readonly path?: ReadonlyArray<PropertyKey | { readonly key: PropertyKey }> | undefined;
}

export type InferOutput<S extends StandardSchema> = NonNullable<S['~standard']['types']>['output'];

export interface ValidationIssue {
  /** Dotted path to the offending value; empty for the root. */
  path: string;
  message: string;
}

/** The most issues reported for one value; a schema can raise one per element of its input. */
const MAX_ISSUES = 100;

const clipped = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}...` : text;

function issuePath(issue: StandardIssue): string {
  if (!issue.path) return '';
  return issue.path
    .slice(0, 32)
    .map((part) => String(typeof part === 'object' && part !== null ? part.key : part))
    .join('.');
}

/**
 * Validates a value. On failure it throws a 422 whose problem document lists each issue under
 * `errors`.
 */
export async function validate<S extends StandardSchema>(
  schema: S,
  value: unknown,
): Promise<InferOutput<S>> {
  const result = await schema['~standard'].validate(value);
  if (result.issues) {
    const errors: ValidationIssue[] = result.issues.slice(0, MAX_ISSUES).map((issue) => ({
      path: clipped(issuePath(issue), 200),
      message: clipped(String(issue.message), 500),
    }));
    const more = result.issues.length - errors.length;
    throw new HttpError(422, {
      detail: 'Input failed validation',
      extensions: more > 0 ? { errors, moreErrors: more } : { errors },
    });
  }
  return result.value as InferOutput<S>;
}

/** Reads a size-limited JSON body and validates it. */
export async function parseJson<S extends StandardSchema>(
  request: Request,
  schema: S,
  options?: ReadOptions,
): Promise<InferOutput<S>> {
  return validate(schema, await readJson(request, options));
}

/** Converts search parameters to an object; a repeated key becomes an array of its values. */
export function queryObject(params: URLSearchParams): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = Object.create(null);
  for (const [key, value] of params) {
    const existing = out[key];
    if (existing === undefined) out[key] = value;
    else if (typeof existing === 'string') out[key] = [existing, value];
    else existing.push(value);
  }
  return out;
}

/** Validates a URL's query string. */
export async function parseQuery<S extends StandardSchema>(
  source: URL | URLSearchParams,
  schema: S,
): Promise<InferOutput<S>> {
  return validate(schema, queryObject(source instanceof URL ? source.searchParams : source));
}
