// Loads post-processors the way Lambda does: from a bundle built the way SAM
// builds the function (esbuild, CommonJS), in a separate Node process, through
// a hook file, with the layer's node_modules directory on NODE_PATH. Jest's module system can't do a
// real dynamic import(), so the ES module path can only be tested this way.

import { execFileSync } from "child_process";
import { buildSync } from "esbuild";
import fs from "fs";
import os from "os";
import path from "path";

let tmpDir: string;
let bundle: string;
let modules: string;

const writeModule = (name: string, files: Record<string, string>) => {
  const dir = path.join(modules, name);
  fs.mkdirSync(dir, { recursive: true });
  for (const [file, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, file), contents);
  }
};

const esmPackage = (name: string) =>
  JSON.stringify({ name, type: "module", main: "index.js" });

const runner = `
const pp = require(process.argv[2]);
pp.postProcess({
  body: Buffer.from("IMG"),
  contentType: "image/jpeg",
  request: { uri: "u", path: "p", headers: {} },
  iiifParams: {},
  event: {},
}).then(
  (out) => console.log(JSON.stringify({ body: out.body.toString(), headers: out.headers })),
  (err) => { console.log(JSON.stringify({ error: err.error?.code || err.message })); },
);
`;

// Returns what the bundled loader produced for the given module, or the error.
const load = (specifier: string, nodeFlags: string[] = []) => {
  const hooks = fs.mkdtempSync(path.join(tmpDir, "hooks-"));
  fs.writeFileSync(
    path.join(hooks, "10-hook.json"),
    JSON.stringify({ module: specifier, config: { tag: "cfg" } }),
  );
  const output = execFileSync(
    process.execPath,
    [...nodeFlags, path.join(tmpDir, "runner.js"), bundle],
    {
      env: {
        ...process.env,
        NODE_PATH: modules,
        hooksPath: hooks,
      },
      encoding: "utf8",
    },
  );
  return JSON.parse(output.trim().split("\n").pop() as string);
};

beforeAll(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pp-bundle-"));
  modules = path.join(tmpDir, "layer", "nodejs", "node_modules");
  bundle = path.join(tmpDir, "bundle.js");
  fs.writeFileSync(path.join(tmpDir, "runner.js"), runner);
  buildSync({
    entryPoints: [path.join(__dirname, "../src/post-processor.ts")],
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "es2022",
    outfile: bundle,
    logLevel: "silent",
  });

  const signer = `({ body }) => ({
    body: Buffer.concat([Buffer.from(KIND + ":"), body]),
    headers: { "X-Config": String(config.tag) },
  })`;

  writeModule("cjs-signer", {
    "index.js": `let config; const KIND = "cjs";
      exports.init = (c) => { config = c; };
      exports.postProcess = ${signer};`,
  });
  writeModule("esm-signer", {
    "package.json": esmPackage("esm-signer"),
    "index.js": `let config; const KIND = "esm";
      export const init = (c) => { config = c; };
      export const postProcess = ${signer};`,
  });
  writeModule("esm-default-signer", {
    "package.json": esmPackage("esm-default-signer"),
    "index.js": `let config; const KIND = "esm-default";
      export default { init: (c) => { config = c; }, postProcess: ${signer} };`,
  });
  writeModule("esm-tla-signer", {
    "package.json": esmPackage("esm-tla-signer"),
    "index.js": `let config; const KIND = await Promise.resolve("esm-tla");
      export const init = (c) => { config = c; };
      export const postProcess = ${signer};`,
  });
  writeModule("mjs-signer", {
    "index.mjs": `let config; const KIND = "mjs";
      export const init = (c) => { config = c; };
      export const postProcess = ${signer};`,
  });
});

afterAll(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

// The ERR_REQUIRE_ESM case: a runtime where require() can't load ES modules.
const withoutRequireEsm = ["--no-experimental-require-module"];

describe("bundled post-processor loader", () => {
  it("leaves the module require() for run time", () => {
    const source = fs.readFileSync(bundle, "utf8");
    expect(source).toContain("require(specifier)");
    expect(source).toContain('"return import(specifier)"');
  });

  it.each([
    ["a CommonJS module", "cjs-signer", "cjs"],
    ["an ES module", "esm-signer", "esm"],
    ["an ES module with a default export", "esm-default-signer", "esm-default"],
    ["an ES module with top-level await", "esm-tla-signer", "esm-tla"],
  ])("loads %s by name from NODE_PATH", (_label, name, kind) => {
    const expected = { body: `${kind}:IMG`, headers: { "X-Config": "cfg" } };
    expect(load(name)).toEqual(expected);
    expect(load(name, withoutRequireEsm)).toEqual(expected);
  });

  it("loads an .mjs file by absolute path", () => {
    const file = path.join(modules, "mjs-signer", "index.mjs");
    const expected = { body: "mjs:IMG", headers: { "X-Config": "cfg" } };
    expect(load(file)).toEqual(expected);
    expect(load(file, withoutRequireEsm)).toEqual(expected);
  });

  it("still reports a module that is not installed", () => {
    expect(load("not-installed-signer")).toEqual({
      error: "MODULE_NOT_FOUND",
    });
  });
});
