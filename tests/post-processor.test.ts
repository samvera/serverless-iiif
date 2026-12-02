import path from "path";
import { LambdaEvent } from "../src/contracts";
import {
  getPostProcessor,
  isEnabled,
  onErrorPolicy,
  postProcess,
  resetPostProcessor,
  PostProcessorInput,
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

// Each test registers its own virtual module under a unique name, standing in
// for a package installed in a layer's nodejs/node_modules directory.
let moduleCount = 0;
const useModule = (factory: () => unknown): string => {
  const name = `virtual-post-processor-${++moduleCount}`;
  jest.doMock(name, factory, { virtual: true });
  process.env.postProcessor = name;
  return name;
};

describe("post-processor", () => {
  beforeEach(() => {
    resetPostProcessor();
  });

  afterEach(() => {
    delete process.env.postProcessor;
    delete process.env.postProcessorConfig;
    delete process.env.postProcessorOnError;
  });

  describe("configuration", () => {
    it("is disabled unless a module is configured", () => {
      expect(isEnabled()).toBe(false);
      process.env.postProcessor = "   ";
      expect(isEnabled()).toBe(false);
      process.env.postProcessor = "my-processor";
      expect(isEnabled()).toBe(true);
    });

    it("defaults to failing on error", () => {
      expect(onErrorPolicy()).toBe("fail");
      process.env.postProcessorOnError = "nonsense";
      expect(onErrorPolicy()).toBe("fail");
      process.env.postProcessorOnError = "passthrough";
      expect(onErrorPolicy()).toBe("passthrough");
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
      const mod = await getPostProcessor();
      expect(typeof mod.postProcess).toBe("function");
    });

    it("rejects a module without a postProcess function", async () => {
      useModule(() => ({ somethingElse: true }));
      await expect(getPostProcessor()).rejects.toThrow(
        "does not export a postProcess function",
      );
    });

    it("rejects a module that cannot be found", async () => {
      process.env.postProcessor = "definitely-not-installed-post-processor";
      await expect(getPostProcessor()).rejects.toThrow(/Cannot find module/);
    });

    it("loads a module by absolute path", async () => {
      const file = path.join(__dirname, "fixtures/post-processors/commonjs.js");
      process.env.postProcessor = file;
      process.env.postProcessorConfig = '{"tag":"file"}';
      const result = await postProcess(input());
      expect(result.body.toString()).toBe("IMAGE [from file]");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      expect(require(file).config).toEqual({ tag: "file" });
    });

    it("calls init once with the parsed config", async () => {
      const init = jest.fn();
      useModule(() => ({ init, postProcess: () => undefined }));
      process.env.postProcessorConfig = '{"keyArn":"arn:aws:kms:x","n":1}';
      await postProcess(input());
      await postProcess(input());
      expect(init).toHaveBeenCalledTimes(1);
      expect(init).toHaveBeenCalledWith({ keyArn: "arn:aws:kms:x", n: 1 });
    });

    it("passes an empty config when none is set", async () => {
      const init = jest.fn();
      useModule(() => ({ init, postProcess: () => undefined }));
      await getPostProcessor();
      expect(init).toHaveBeenCalledWith({});
    });

    it.each([
      ["invalid JSON", "{not json", /not valid JSON/],
      ["an array", "[1,2]", /must be a JSON object/],
      ["a scalar", '"text"', /must be a JSON object/],
    ])("rejects config that is %s", async (_label, config, error) => {
      useModule(() => ({ init: jest.fn(), postProcess: () => undefined }));
      process.env.postProcessorConfig = config;
      await expect(getPostProcessor()).rejects.toThrow(error);
    });

    it("retries after a failed init instead of caching the failure", async () => {
      const init = jest
        .fn()
        .mockRejectedValueOnce(new Error("secret unavailable"))
        .mockResolvedValueOnce(undefined);
      useModule(() => ({ init, postProcess: () => undefined }));
      await expect(getPostProcessor()).rejects.toThrow("secret unavailable");
      await expect(getPostProcessor()).resolves.toBeDefined();
      expect(init).toHaveBeenCalledTimes(2);
    });

    it("reloads when the configured module changes", async () => {
      useModule(() => ({ postProcess: () => ({ contentType: "image/a" }) }));
      expect((await postProcess(input())).contentType).toBe("image/a");
      useModule(() => ({ postProcess: () => ({ contentType: "image/b" }) }));
      expect((await postProcess(input())).contentType).toBe("image/b");
    });
  });

  describe("postProcess", () => {
    it("passes the input to the module", async () => {
      const fn = jest.fn().mockReturnValue(undefined);
      useModule(() => ({ postProcess: fn }));
      const given = input();
      await postProcess(given);
      expect(fn).toHaveBeenCalledWith(given);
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

    it("propagates errors thrown by the module", async () => {
      useModule(() => ({
        postProcess: async () => {
          throw new Error("signing failed");
        },
      }));
      await expect(postProcess(input())).rejects.toThrow("signing failed");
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
  });
});
