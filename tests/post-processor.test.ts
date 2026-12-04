import fs from "fs";
import os from "os";
import path from "path";
import { LambdaEvent } from "../src/contracts";
import {
  DefaultHooksPath,
  getHooks,
  getPostProcessor,
  hookFiles,
  hooksPath,
  isEnabled,
  postProcess,
  PostProcessorError,
  PostProcessorInput,
  resetPostProcessor,
} from "../src/post-processor";

const input = (): PostProcessorInput => ({
  body: Buffer.from("IMAGE"),
  contentType: "image/jpeg",
  canonicalLink: "https://iiif.example.edu/iiif/3/id/full/max/0/default.jpg",
  profileLink: "https://iiif.io/api/image/3/level2.json",
  request: {
    uri: "https://iiif.example.edu/iiif/3/id/full/max/0/default.jpg",
    path: "/iiif/3/id/full/max/0/default.jpg",
    headers: {},
  },
  iiifParams: {
    id: "id",
    info: false,
    region: "full",
    size: "max",
    rotation: "0",
    quality: "default",
    format: "jpg",
  },
  event: {
    rawPath: "/iiif/3/id/full/max/0/default.jpg",
    queryStringParameters: { sign: "true" },
  } as unknown as LambdaEvent,
});

let hooksDir: string;

// Writes a hook file (an object is written as JSON, a string as-is).
const writeHook = (name: string, contents: unknown) => {
  const file = path.join(hooksDir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    typeof contents === "string" ? contents : JSON.stringify(contents),
  );
  return file;
};

// Each call registers a virtual module under a unique name, standing in for a
// package installed in a layer's nodejs/node_modules directory.
let moduleCount = 0;
const virtualModule = (factory: () => unknown): string => {
  const name = `virtual-post-processor-${++moduleCount}`;
  jest.doMock(name, factory, { virtual: true });
  return name;
};

// Installs a hook for a virtual module and returns the hook file's name.
const useModule = (
  factory: () => unknown,
  { name = "10-hook.json", ...fields }: Record<string, unknown> = {},
): string => {
  writeHook(name as string, { module: virtualModule(factory), ...fields });
  return name as string;
};

describe("post-processor", () => {
  beforeEach(() => {
    hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-"));
    process.env.hooksPath = hooksDir;
    resetPostProcessor();
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.hooksPath;
    delete process.env.TEST_HOOK_SECRET;
    fs.rmSync(hooksDir, { recursive: true, force: true });
  });

  describe("discovery", () => {
    it("uses /opt/serverless-iiif/hooks unless hooksPath is set", () => {
      expect(hooksPath()).toBe(hooksDir);
      delete process.env.hooksPath;
      expect(hooksPath()).toBe(DefaultHooksPath);
      expect(DefaultHooksPath).toBe("/opt/serverless-iiif/hooks");
    });

    it("is disabled when the hooks directory is missing or empty", () => {
      process.env.hooksPath = path.join(hooksDir, "missing");
      expect(isEnabled()).toBe(false);
      process.env.hooksPath = hooksDir;
      expect(isEnabled()).toBe(false);
    });

    it("finds JSON files at any depth, in lexical order of their paths", () => {
      for (const name of [
        "20-b.json",
        "100-a.json",
        "sub/05-c.json",
        "Z.json",
        "a.json",
        "README.md",
        "sub/notes.txt",
      ]) {
        writeHook(name, {});
      }
      expect(hookFiles()).toEqual([
        "100-a.json",
        "20-b.json",
        "Z.json",
        "a.json",
        "sub/05-c.json",
      ]);
      expect(isEnabled()).toBe(true);
    });

    it("follows symbolic links", () => {
      const elsewhere = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-link-"));
      try {
        fs.writeFileSync(path.join(elsewhere, "10-linked.json"), "{}");
        fs.symlinkSync(elsewhere, path.join(hooksDir, "linked"));
        expect(hookFiles()).toEqual(["linked/10-linked.json"]);
      } finally {
        fs.rmSync(elsewhere, { recursive: true, force: true });
      }
    });

    it("reads the directory once", () => {
      writeHook("10-a.json", {});
      expect(hookFiles()).toEqual(["10-a.json"]);
      writeHook("20-b.json", {});
      expect(hookFiles()).toEqual(["10-a.json"]);
      resetPostProcessor();
      expect(hookFiles()).toEqual(["10-a.json", "20-b.json"]);
    });
  });

  describe("hook files", () => {
    it("default to an empty config and the fail policy", () => {
      writeHook("10-a.json", { module: " my-processor " });
      expect(getHooks()).toEqual([
        {
          name: "10-a.json",
          file: path.join(hooksDir, "10-a.json"),
          module: "my-processor",
          config: {},
          onError: "fail",
        },
      ]);
    });

    it("are logged in order when first read", () => {
      writeHook("20-b.json", { module: "b" });
      writeHook("10-a.json", { module: "a" });
      getHooks();
      getHooks();
      expect(console.info).toHaveBeenCalledTimes(1);
      expect(console.info).toHaveBeenCalledWith(
        `Post-processing hooks (${hooksDir}): 10-a.json (a), 20-b.json (b)`,
      );
    });

    it("replace ${env:NAME} in config strings", () => {
      process.env.TEST_HOOK_SECRET = "s3cr3t";
      writeHook("10-a.json", {
        module: "m",
        config: {
          secret: "arn:${env:TEST_HOOK_SECRET}/key",
          nested: { list: ["${env:TEST_HOOK_SECRET}", 1, true] },
          literal: "${other}",
        },
      });
      expect(getHooks()[0].config).toEqual({
        secret: "arn:s3cr3t/key",
        nested: { list: ["s3cr3t", 1, true] },
        literal: "${other}",
      });
    });

    it.each([
      ["invalid JSON", "{not json", /could not be read/],
      ["an array", "[1,2]", /must contain a JSON object/],
      ["missing a module", { config: {} }, /must have a "module" string/],
      ["a blank module", { module: " " }, /must have a "module" string/],
      ["a non-object config", { module: "m", config: [1] }, /"config" that is not an object/],
      ["an unknown onError", { module: "m", onError: "ignore" }, /"onError" that is not/],
      [
        "an unset variable",
        { module: "m", config: { a: "${env:TEST_HOOK_UNSET}" } },
        /unset environment variable TEST_HOOK_UNSET/,
      ],
    ])("are rejected when they have %s", (_label, contents, error) => {
      const file = writeHook("10-bad.json", contents);
      expect(() => getHooks()).toThrow(error);
      expect(() => getHooks()).toThrow(file);
    });
  });

  describe("loading", () => {
    it.each([
      ["a CommonJS object", () => ({ postProcess: () => undefined })],
      ["an ESM named export", () => ({ __esModule: true, postProcess: () => undefined })],
      ["a default function", () => ({ __esModule: true, default: () => undefined })],
      [
        "a default object",
        () => ({ __esModule: true, default: { postProcess: () => undefined } }),
      ],
      ["a bare function", () => () => undefined],
    ])("accepts %s", async (_label, factory) => {
      useModule(factory);
      const mod = await getPostProcessor(getHooks()[0]);
      expect(typeof mod.postProcess).toBe("function");
    });

    it("rejects a module without a postProcess function", async () => {
      useModule(() => ({ somethingElse: true }));
      await expect(getPostProcessor(getHooks()[0])).rejects.toThrow(
        "does not export a postProcess function",
      );
    });

    it("rejects a module that cannot be found", async () => {
      writeHook("10-a.json", { module: "definitely-not-installed-post-processor" });
      await expect(getPostProcessor(getHooks()[0])).rejects.toThrow(
        /Cannot find module/,
      );
    });

    it("loads a module by absolute path", async () => {
      const file = path.join(__dirname, "fixtures/post-processors/commonjs.js");
      writeHook("10-a.json", { module: file, config: { tag: "file" } });
      const result = await postProcess(input());
      expect(result.body.toString()).toBe("IMAGE [from file]");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      expect(require(file).config).toEqual({ tag: "file" });
    });

    it("loads a module by a path relative to the hook file", async () => {
      fs.mkdirSync(path.join(hooksDir, "lib"));
      fs.writeFileSync(
        path.join(hooksDir, "lib", "relative.js"),
        `exports.postProcess = ({ body }) => ({ body: Buffer.concat([body, Buffer.from(" [relative]")]) });`,
      );
      writeHook("sub/10-a.json", { module: "../lib/relative.js" });
      const result = await postProcess(input());
      expect(result.body.toString()).toBe("IMAGE [relative]");
    });

    it("calls init once with the hook's config", async () => {
      const init = jest.fn();
      useModule(() => ({ init, postProcess: () => undefined }), {
        config: { keyArn: "arn:aws:kms:x", n: 1 },
      });
      await postProcess(input());
      await postProcess(input());
      expect(init).toHaveBeenCalledTimes(1);
      expect(init).toHaveBeenCalledWith({ keyArn: "arn:aws:kms:x", n: 1 });
    });

    it("retries after a failed init instead of caching the failure", async () => {
      const init = jest
        .fn()
        .mockRejectedValueOnce(new Error("secret unavailable"))
        .mockResolvedValueOnce(undefined);
      useModule(() => ({ init, postProcess: () => undefined }));
      const [hook] = getHooks();
      await expect(getPostProcessor(hook)).rejects.toThrow("secret unavailable");
      await expect(getPostProcessor(hook)).resolves.toBeDefined();
      expect(init).toHaveBeenCalledTimes(2);
    });

    it("re-reads hooks when the hooks directory changes", async () => {
      useModule(() => ({ postProcess: () => ({ contentType: "image/a" }) }));
      expect((await postProcess(input())).contentType).toBe("image/a");

      const other = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-other-"));
      try {
        fs.writeFileSync(
          path.join(other, "10-b.json"),
          JSON.stringify({
            module: virtualModule(() => ({ postProcess: () => ({ contentType: "image/b" }) })),
          }),
        );
        process.env.hooksPath = other;
        expect((await postProcess(input())).contentType).toBe("image/b");
      } finally {
        fs.rmSync(other, { recursive: true, force: true });
      }
    });
  });

  describe("postProcess", () => {
    it("passes the input to the module, with its own copy of the event", async () => {
      const fn = jest.fn().mockReturnValue(undefined);
      useModule(() => ({ postProcess: fn }));
      const given = input();
      await postProcess(given);
      expect(fn).toHaveBeenCalledWith(given);
      expect(fn.mock.calls[0][0].event).not.toBe(given.event);
    });

    it("leaves the image unchanged when the module returns nothing", async () => {
      useModule(() => ({ postProcess: async () => undefined }));
      expect(await postProcess(input())).toEqual({
        body: Buffer.from("IMAGE"),
        contentType: "image/jpeg",
        headers: {},
      });
    });

    it("applies a replacement body, content type, and headers", async () => {
      useModule(() => ({
        postProcess: async () => ({
          body: new Uint8Array([1, 2, 3]),
          contentType: "image/png",
          headers: { "X-Signed": "yes" },
        }),
      }));
      const result = await postProcess(input());
      expect(Buffer.isBuffer(result.body)).toBe(true);
      expect([...result.body]).toEqual([1, 2, 3]);
      expect(result.contentType).toBe("image/png");
      expect(result.headers).toEqual({ "X-Signed": "yes" });
    });

    it("keeps fields the module does not return", async () => {
      useModule(() => ({ postProcess: () => ({ headers: { "X-A": "1" } }) }));
      const result = await postProcess(input());
      expect(result.body.toString()).toBe("IMAGE");
      expect(result.contentType).toBe("image/jpeg");
    });

    it("throws a PostProcessorError naming the hook that failed", async () => {
      useModule(
        () => ({
          postProcess: async () => {
            throw new Error("signing failed");
          },
        }),
        { name: "20-sign.json" },
      );
      const error = await postProcess(input()).catch((err) => err);
      expect(error).toBeInstanceOf(PostProcessorError);
      expect(error.hook.name).toBe("20-sign.json");
      expect(error.message).toMatch(/hook 20-sign\.json .* failed: Error: signing failed/);
    });

    it.each([
      ["a non-object result", () => "body", /other than an object/],
      ["a string body", () => ({ body: "text" }), /not a Buffer or Uint8Array/],
      ["an empty content type", () => ({ contentType: "" }), /invalid contentType/],
      ["array headers", () => ({ headers: ["a"] }), /headers that are not an object/],
      [
        "a non-string header value",
        () => ({ headers: { "X-Count": 3 } }),
        /non-string value for header X-Count/,
      ],
    ])("rejects %s", async (_label, fn, error) => {
      useModule(() => ({ postProcess: fn }));
      await expect(postProcess(input())).rejects.toThrow(error);
    });

    it("throws for an invalid hook file", async () => {
      useModule(() => ({ postProcess: () => undefined }), { onError: "passthrough" });
      writeHook("20-bad.json", "{not json");
      await expect(postProcess(input())).rejects.toThrow(/20-bad\.json could not be read/);
    });
  });

  describe("chaining", () => {
    const appender = (tag: string) => () => ({
      postProcess: ({ body, contentType }) => ({
        body: Buffer.concat([body, Buffer.from(`+${tag}`)]),
        headers: { "X-Last": tag, [`X-${tag}`]: contentType },
      }),
    });

    it("runs hooks in order, each on the previous one's output", async () => {
      useModule(appender("b"), { name: "20-b.json" });
      useModule(
        () => ({ postProcess: () => ({ contentType: "image/png", headers: { "X-Last": "a" } }) }),
        { name: "10-a.json" },
      );
      useModule(appender("c"), { name: "sub/30-c.json" });

      const result = await postProcess(input());
      expect(result.body.toString()).toBe("IMAGE+b+c");
      expect(result.contentType).toBe("image/png");
      expect(result.headers).toEqual({
        "X-Last": "c",
        "X-b": "image/png",
        "X-c": "image/png",
      });
    });

    it("gives each hook its own copy of the event", async () => {
      const seen: unknown[] = [];
      useModule(
        () => ({
          postProcess: ({ event }) => {
            event.queryStringParameters.sign = "changed";
          },
        }),
        { name: "10-a.json" },
      );
      useModule(
        () => ({
          postProcess: ({ event }) => {
            seen.push(event.queryStringParameters.sign);
          },
        }),
        { name: "20-b.json" },
      );
      await postProcess(input());
      expect(seen).toEqual(["true"]);
    });

    it("skips a failed passthrough hook and continues", async () => {
      useModule(appender("a"), { name: "10-a.json" });
      useModule(
        () => ({
          postProcess: () => {
            throw new Error("watermark failed");
          },
        }),
        { name: "20-b.json", onError: "passthrough" },
      );
      useModule(appender("c"), { name: "30-c.json" });

      const result = await postProcess(input());
      expect(result.body.toString()).toBe("IMAGE+a+c");
      expect(console.warn).toHaveBeenCalledWith(
        "Post-processing hook 20-b.json failed; skipping it:",
        expect.any(Error),
      );
    });

    it("skips a passthrough hook whose module fails to load", async () => {
      writeHook("10-a.json", { module: "not-installed-hook", onError: "passthrough" });
      useModule(appender("b"), { name: "20-b.json" });
      const result = await postProcess(input());
      expect(result.body.toString()).toBe("IMAGE+b");
    });

    it("stops at a failed hook with the fail policy", async () => {
      const after = jest.fn();
      useModule(
        () => ({
          postProcess: () => {
            throw new Error("signing failed");
          },
        }),
        { name: "10-a.json" },
      );
      useModule(() => ({ postProcess: after }), { name: "20-b.json" });
      await expect(postProcess(input())).rejects.toThrow(PostProcessorError);
      expect(after).not.toHaveBeenCalled();
    });

    it("calls each hook's init once with its own config", async () => {
      const initA = jest.fn();
      const initB = jest.fn();
      useModule(() => ({ init: initA, postProcess: () => undefined }), {
        name: "10-a.json",
        config: { which: "a" },
      });
      useModule(() => ({ init: initB, postProcess: () => undefined }), {
        name: "20-b.json",
        config: { which: "b" },
      });
      await postProcess(input());
      await postProcess(input());
      expect(initA.mock.calls).toEqual([[{ which: "a" }]]);
      expect(initB.mock.calls).toEqual([[{ which: "b" }]]);
    });
  });
});
