// Optional post-processing hook.
//
// A post-processor is a Node module, usually supplied in a Lambda layer, that
// receives each generated image before it is returned and may replace its
// body, content type, and/or add response headers. It is configured with:
//
//   postProcessor        module specifier: a package name resolvable from the
//                        layer (/opt/nodejs/node_modules) or an absolute path
//   postProcessorConfig  optional JSON passed to the module's `init` function
//   postProcessorOnError `fail` (default) to return a 500 when the
//                        post-processor fails, or `passthrough` to return the
//                        unprocessed image instead
//
// The module must export a `postProcess` function (named or default) and may
// export an `init` function, called once per execution environment with the
// parsed configuration before the first image is processed. It may be a
// CommonJS module or an ES module.

import createDebug from "debug";
import { pathToFileURL } from "url";
import { LambdaEvent } from "./contracts";

const debug = createDebug("serverless-iiif:post-processor");

export type ProcessorSpec = {
  id: string;
  info: boolean;
  region: string;
  size: string;
  rotation: string;
  quality: string;
  format: string;
};

export type PostProcessorInput = {
  body: Buffer;
  contentType: string;
  canonicalLink?: string;
  profileLink?: string;
  request: {
    uri: string;
    path: string;
    headers: Readonly<Record<string, string | undefined>>;
  };
  iiifParams: ProcessorSpec;
  event: LambdaEvent;
};

export type PostProcessorOutput = {
  body?: Buffer | Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
};

export type PostProcessorConfig = Record<string, unknown>;

// What a post-processor module exports.
export interface PostProcessorModule {
  init?: (config: PostProcessorConfig) => void | Promise<void>;
  // Return undefined to leave the image unchanged.
  postProcess: (
    input: PostProcessorInput,
  ) => PostProcessorOutput | void | Promise<PostProcessorOutput | void>;
}

export type OnErrorPolicy = "fail" | "passthrough";

export type PostProcessedImage = {
  body: Buffer;
  contentType: string;
  headers: Record<string, string>;
};

let loaded: Promise<PostProcessorModule> | undefined;
let loadedSpecifier: string | undefined;

export const isEnabled = (): boolean => !!process.env.postProcessor?.trim();

export const onErrorPolicy = (): OnErrorPolicy =>
  process.env.postProcessorOnError === "passthrough" ? "passthrough" : "fail";

const parseConfig = (): PostProcessorConfig => {
  const raw = process.env.postProcessorConfig?.trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`postProcessorConfig is not valid JSON: ${err.message}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("postProcessorConfig must be a JSON object");
  }
  return parsed as PostProcessorConfig;
};

const resolveExports = (mod: any): PostProcessorModule => {
  // Accept CommonJS (`module.exports = { postProcess }`), ESM named exports,
  // and a default export that is either the function or an object holding it.
  const candidates = [mod, mod?.default, mod?.default?.default];
  for (const candidate of candidates) {
    if (typeof candidate?.postProcess === "function") return candidate;
  }
  if (typeof mod?.default === "function") return { postProcess: mod.default };
  if (typeof mod === "function") return { postProcess: mod };
  throw new Error("post-processor module does not export a postProcess function");
};

// A real dynamic import(). Both TypeScript (with CommonJS output) and esbuild
// rewrite a literal `import()` into `require()`, which can't load an ES module
// on runtimes that don't support require(esm), so it is built at run time.
const nativeImport = new Function(
  "specifier",
  "return import(specifier)",
) as (specifier: string) => Promise<unknown>;

// Errors from require() that mean the module is an ES module that must be
// loaded with import() instead.
const NeedsImport = new Set(["ERR_REQUIRE_ESM", "ERR_REQUIRE_ASYNC_MODULE"]);

const importModule = async (specifier: string): Promise<unknown> => {
  try {
    // A runtime require keeps the bundler from trying to resolve the module at
    // build time; it is found at run time via NODE_PATH (which includes
    // /opt/nodejs/node_modules) or by absolute path.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return require(specifier);
  } catch (err) {
    if (!NeedsImport.has(err?.code)) throw err;
    // ES module resolution ignores NODE_PATH, so resolve the file the way
    // require does and import it by URL.
    const file = require.resolve(specifier);
    debug("Loading %s as an ES module (%s)", specifier, file);
    return await nativeImport(pathToFileURL(file).href);
  }
};

const load = async (specifier: string): Promise<PostProcessorModule> => {
  debug("Loading post-processor %s", specifier);
  const mod = resolveExports(await importModule(specifier));
  if (typeof mod.init === "function") await mod.init(parseConfig());
  return mod;
};

// Loads (once per execution environment) and returns the configured module.
// A failed load is not cached, so a transient failure can recover.
export const getPostProcessor = (): Promise<PostProcessorModule> => {
  const specifier = process.env.postProcessor?.trim() as string;
  if (!loaded || loadedSpecifier !== specifier) {
    loadedSpecifier = specifier;
    loaded = load(specifier);
    loaded.catch(() => {
      if (loadedSpecifier === specifier) loaded = undefined;
    });
  }
  return loaded;
};

// For tests.
export const resetPostProcessor = () => {
  loaded = undefined;
  loadedSpecifier = undefined;
};

const toBuffer = (body: unknown): Buffer => {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  throw new Error("post-processor returned a body that is not a Buffer or Uint8Array");
};

const validateHeaders = (headers: unknown): Record<string, string> => {
  if (headers === undefined) return {};
  if (!headers || typeof headers !== "object" || Array.isArray(headers)) {
    throw new Error("post-processor returned headers that are not an object");
  }
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== "string") {
      throw new Error(`post-processor returned a non-string value for header ${name}`);
    }
    result[name] = value;
  }
  return result;
};

// Runs the post-processor on a generated image. Throws if the post-processor
// fails or returns something invalid; the caller applies the error policy.
export const postProcess = async (
  input: PostProcessorInput,
): Promise<PostProcessedImage> => {
  const mod = await getPostProcessor();
  const output = await mod.postProcess(input);
  if (output === undefined || output === null) {
    return { body: input.body, contentType: input.contentType, headers: {} };
  }
  if (typeof output !== "object") {
    throw new Error("post-processor returned something other than an object");
  }
  const contentType = output.contentType ?? input.contentType;
  if (typeof contentType !== "string" || contentType === "") {
    throw new Error("post-processor returned an invalid contentType");
  }
  return {
    body: output.body === undefined ? input.body : toBuffer(output.body),
    contentType,
    headers: validateHeaders(output.headers),
  };
};
