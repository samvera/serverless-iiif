// Optional post-processing hooks.
//
// A post-processor is a Node module, usually supplied in a Lambda layer, that
// receives each generated image before it is returned and may replace its
// body, content type, and/or add response headers.
//
// Post-processors are found through hook files: JSON files anywhere under the
// hooks directory (`/opt/serverless-iiif/hooks`, or the `hooksPath` env var),
// so a layer that ships one enables itself. Each looks like:
//
//   {
//     "module": "@example/my-processor",
//     "config": { "secret": "${env:AWS_LAMBDA_FUNCTION_NAME}/key" },
//     "onError": "fail"
//   }
//
//   module   a package name resolvable from the layers (via NODE_PATH, which
//            includes /opt/nodejs/node_modules), an absolute path, or a path
//            relative to the hook file (starting with ./ or ../)
//   config   optional object passed to the module's `init` function; any
//            `${env:NAME}` in its strings is replaced with that variable
//   onError  `fail` (default) to return a 500 when this post-processor fails,
//            or `passthrough` to skip it and continue with the image as it was
//
// Hooks run in the lexical order of their paths relative to the hooks
// directory, each receiving the previous one's output, so deployers order them
// by name (e.g. `10-watermark.json`, `20-sign.json`). Response headers from all
// of them are combined; a later hook's value for a header wins.
//
// A module must export a `postProcess` function (named or default) and may
// export an `init` function, called once per execution environment with the
// hook's config before its first image. It may be a CommonJS module or an ES
// module.

import createDebug from "debug";
import fs from "fs";
import path from "path";
import { pathToFileURL } from "url";
import { LambdaEvent } from "./contracts";

const debug = createDebug("serverless-iiif:post-processor");

export const DefaultHooksPath = "/opt/serverless-iiif/hooks";

// The IIIF parameters of the request.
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
  // A copy of the Lambda event, for decisions based on anything in the
  // request (query string parameters, cookies, request context, etc.).
  // Changes to it have no effect on the handler or on other hooks.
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

// A parsed hook file.
export type Hook = {
  name: string; // path relative to the hooks directory, e.g. "10-sign.json"
  file: string;
  module: string;
  config: PostProcessorConfig;
  onError: OnErrorPolicy;
};

export type PostProcessedImage = {
  body: Buffer;
  contentType: string;
  headers: Record<string, string>;
};

export const hooksPath = (): string =>
  process.env.hooksPath?.trim() || DefaultHooksPath;

// ---------------------------------------------------------------------------
// Discovery

// Hook file names under `dir`, as "/"-separated paths relative to it.
const findHookFiles = (dir: string, prefix = ""): string[] => {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(path.join(dir, prefix), { withFileTypes: true });
  } catch (err) {
    if (prefix === "" && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return [];
    }
    throw err;
  }
  return entries.flatMap((entry) => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    const stat = entry.isSymbolicLink()
      ? fs.statSync(path.join(dir, name))
      : entry;
    if (stat.isDirectory()) return findHookFiles(dir, name);
    return stat.isFile() && entry.name.endsWith(".json") ? [name] : [];
  });
};

// Code-point order, so the order never depends on the runtime's locale.
const lexical = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

let discovered: { dir: string; names: string[] } | undefined;

// The hook files in the hooks directory, in the order they run. Read once per
// execution environment (layer contents don't change), or again if the
// directory setting changes.
export const hookFiles = (): string[] => {
  const dir = hooksPath();
  if (discovered?.dir !== dir) {
    discovered = { dir, names: findHookFiles(dir).sort(lexical) };
    debug("Found %d hook file(s) in %s", discovered.names.length, dir);
  }
  return discovered.names;
};

export const isEnabled = (): boolean => hookFiles().length > 0;

// ---------------------------------------------------------------------------
// Parsing

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// Replaces ${env:NAME} in every string within the config.
const interpolate = (value: unknown, where: string): unknown => {
  if (typeof value === "string") {
    return value.replace(/\$\{env:([^}]+)\}/g, (_match, name: string) => {
      const replacement = process.env[name];
      if (replacement === undefined) {
        throw new Error(`${where} refers to unset environment variable ${name}`);
      }
      return replacement;
    });
  }
  if (Array.isArray(value)) return value.map((item) => interpolate(item, where));
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, interpolate(item, where)]),
    );
  }
  return value;
};

export const parseHook = (dir: string, name: string): Hook => {
  const file = path.join(dir, name);
  const where = `Hook file ${file}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`${where} could not be read: ${err.message}`);
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`${where} must contain a JSON object`);
  }
  const { module, config = {}, onError = "fail" } = parsed;
  if (typeof module !== "string" || module.trim() === "") {
    throw new Error(`${where} must have a "module" string`);
  }
  if (!isPlainObject(config)) {
    throw new Error(`${where} has a "config" that is not an object`);
  }
  if (onError !== "fail" && onError !== "passthrough") {
    throw new Error(`${where} has an "onError" that is not "fail" or "passthrough"`);
  }
  return {
    name,
    file,
    module: module.trim(),
    config: interpolate(config, where) as PostProcessorConfig,
    onError,
  };
};

let parsedHooks: { dir: string; names: string[]; hooks: Hook[] } | undefined;

// The parsed hooks, in order. Throws if any hook file is invalid: without a
// valid file there is no error policy to apply, so it fails every request.
export const getHooks = (): Hook[] => {
  const names = hookFiles();
  const dir = hooksPath();
  if (parsedHooks?.dir !== dir || parsedHooks.names !== names) {
    const hooks = names.map((name) => parseHook(dir, name));
    parsedHooks = { dir, names, hooks };
    console.info(
      `Post-processing hooks (${dir}): ` +
        hooks.map((hook) => `${hook.name} (${hook.module})`).join(", "),
    );
  }
  return parsedHooks.hooks;
};

// ---------------------------------------------------------------------------
// Loading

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

// Paths starting with ./ or ../ are relative to the hook file.
const moduleSpecifier = (hook: Hook): string =>
  /^\.\.?\//.test(hook.module)
    ? path.resolve(path.dirname(hook.file), hook.module)
    : hook.module;

const loadModule = async (hook: Hook): Promise<PostProcessorModule> => {
  const specifier = moduleSpecifier(hook);
  debug("Loading post-processor %s for hook %s", specifier, hook.name);
  const mod = resolveExports(await importModule(specifier));
  if (typeof mod.init === "function") await mod.init(hook.config);
  return mod;
};

const loaded = new Map<string, Promise<PostProcessorModule>>();

// Loads (once per execution environment) and returns a hook's module. A
// failed load is not cached, so a transient failure can recover.
export const getPostProcessor = (hook: Hook): Promise<PostProcessorModule> => {
  let result = loaded.get(hook.file);
  if (!result) {
    result = loadModule(hook);
    loaded.set(hook.file, result);
    result.catch(() => {
      if (loaded.get(hook.file) === result) loaded.delete(hook.file);
    });
  }
  return result;
};

// For tests.
export const resetPostProcessor = () => {
  discovered = undefined;
  parsedHooks = undefined;
  loaded.clear();
};

// ---------------------------------------------------------------------------
// Running

const toBuffer = (body: unknown): Buffer => {
  if (Buffer.isBuffer(body)) return body;
  if (body instanceof Uint8Array) return Buffer.from(body);
  throw new Error("post-processor returned a body that is not a Buffer or Uint8Array");
};

const validateHeaders = (headers: unknown): Record<string, string> => {
  if (headers === undefined) return {};
  if (!isPlainObject(headers)) {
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

// Applies one post-processor's output to the image so far.
const applyOutput = (
  image: PostProcessedImage,
  output: unknown,
): PostProcessedImage => {
  if (output === undefined || output === null) return image;
  if (typeof output !== "object") {
    throw new Error("post-processor returned something other than an object");
  }
  const { body, contentType, headers } = output as PostProcessorOutput;
  const newType = contentType ?? image.contentType;
  if (typeof newType !== "string" || newType === "") {
    throw new Error("post-processor returned an invalid contentType");
  }
  return {
    body: body === undefined ? image.body : toBuffer(body),
    contentType: newType,
    headers: { ...image.headers, ...validateHeaders(headers) },
  };
};

// A failure in a hook whose policy is `fail`.
export class PostProcessorError extends Error {
  constructor(
    readonly hook: Hook,
    readonly error: unknown,
  ) {
    super(`Post-processing hook ${hook.name} (${hook.module}) failed: ${error}`);
  }
}

// Runs the image through each hook in order. A hook that fails with the
// `passthrough` policy is skipped; one with the `fail` policy throws a
// PostProcessorError. An invalid hook file throws as well.
export const postProcess = async (
  input: PostProcessorInput,
): Promise<PostProcessedImage> => {
  let image: PostProcessedImage = {
    body: input.body,
    contentType: input.contentType,
    headers: {},
  };
  for (const hook of getHooks()) {
    try {
      const mod = await getPostProcessor(hook);
      const output = await mod.postProcess({
        ...input,
        body: image.body,
        contentType: image.contentType,
        event: structuredClone(input.event),
      });
      image = applyOutput(image, output);
    } catch (err) {
      if (hook.onError !== "passthrough") throw new PostProcessorError(hook, err);
      console.warn(`Post-processing hook ${hook.name} failed; skipping it:`, err);
    }
  }
  return image;
};
