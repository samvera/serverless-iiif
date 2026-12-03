import fs from "fs";
import os from "os";
import path from "path";
import * as IIIF from "iiif-processor";
import { handler } from "../src/index";
import * as helpers from "../src/helpers";
import { resetPostProcessor } from "../src/post-processor";
import callHandler from "./stream-handler";

const imagePath = "/iiif/3/image_id/full/max/0/default.jpg";
const imageUri = `https://iiif.example.edu${imagePath}`;
const canonicalLink =
  "https://iiif.example.edu/iiif/3/image_id/full/max/0/default.jpg";
const profileLink = "https://iiif.io/api/image/3/level2.json";

const imageResult = (): IIIF.ContentResult => ({
  type: "content",
  contentType: "image/jpeg",
  body: Buffer.from("[ORIGINAL]"),
  canonicalLink,
  profileLink,
});

const event = {
  headers: { host: "iiif.example.edu", "x-request-tag": "abc" },
  queryStringParameters: { sign: "true" },
  cookies: ["session=xyz"],
  requestContext: { http: { method: "GET", path: imagePath } },
};

const postProcessFn = jest.fn();
const initFn = jest.fn();
jest.mock(
  "test-layer-post-processor",
  () => ({ init: initFn, postProcess: postProcessFn }),
  { virtual: true },
);

let hooksDir: string;

// Installs the test post-processor through a hook file, as a layer would.
const installHook = (fields: Record<string, unknown> = {}) => {
  fs.writeFileSync(
    path.join(hooksDir, "10-test.json"),
    JSON.stringify({ module: "test-layer-post-processor", ...fields }),
  );
  resetPostProcessor();
};

describe("index.handler with a post-processor", () => {
  const context = {};

  beforeEach(() => {
    hooksDir = fs.mkdtempSync(path.join(os.tmpdir(), "hooks-"));
    process.env.hooksPath = hooksDir;
    installHook();
    postProcessFn.mockReset();
    initFn.mockReset();
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(helpers, "eventPath").mockImplementation(() => imagePath);
    jest.spyOn(helpers, "getUri").mockImplementation(() => imageUri);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.hooksPath;
    fs.rmSync(hooksDir, { recursive: true, force: true });
    resetPostProcessor();
  });

  const execute = (result: IIIF.ProcessorResult) =>
    jest.spyOn(IIIF.Processor.prototype, "execute").mockResolvedValue(result);

  it("returns the post-processed image", async () => {
    execute(imageResult());
    postProcessFn.mockResolvedValue({
      body: Buffer.from("[SIGNED]"),
      contentType: "image/png",
      headers: { "X-Signed": "yes" },
    });

    const result = await callHandler(handler, event, context);
    expect(result).toMatchObject({
      statusCode: 200,
      body: "[SIGNED]",
      headers: {
        "Content-Type": "image/png",
        "X-Signed": "yes",
        Link: `<${canonicalLink}>; rel=canonical,<${profileLink}>; rel=profile`,
        Vary: "Accept",
        "Access-Control-Allow-Origin": "*",
      },
    });
  });

  it("gives the post-processor the image and request", async () => {
    execute(imageResult());
    postProcessFn.mockResolvedValue(undefined);

    await callHandler(handler, event, context);
    expect(postProcessFn).toHaveBeenCalledTimes(1);
    const [input] = postProcessFn.mock.calls[0];
    expect(input).toEqual({
      body: Buffer.from("[ORIGINAL]"),
      contentType: "image/jpeg",
      canonicalLink,
      profileLink,
      request: {
        uri: imageUri,
        path: imagePath,
        headers: event.headers,
      },
      iiifParams: {
        id: "image_id",
        info: false,
        region: "full",
        size: "max",
        rotation: "0",
        quality: "default",
        format: "jpg",
      },
      event,
    });
    expect(Object.isFrozen(input.request.headers)).toBe(true);
  });

  it("gives the post-processor a copy of the event", async () => {
    execute(imageResult());
    postProcessFn.mockImplementation(async ({ event: copy }) => {
      // A post-processor mutating its copy must not affect the handler
      copy.headers.host = "changed.example";
      copy.queryStringParameters.sign = "false";
      copy.requestContext.http.path = "/changed";
      return copy.queryStringParameters.sign === "false"
        ? { headers: { "X-Saw-Query": "yes" } }
        : undefined;
    });

    const result = await callHandler(handler, event, context);
    const [input] = postProcessFn.mock.calls[0];
    expect(input.event).not.toBe(event);
    expect(event.headers.host).toBe("iiif.example.edu");
    expect(event.queryStringParameters.sign).toBe("true");
    expect(event.requestContext.http.path).toBe(imagePath);
    expect(result.headers["X-Saw-Query"]).toBe("yes");
  });

  it("can make decisions based on query parameters and cookies", async () => {
    execute(imageResult());
    postProcessFn.mockImplementation(async ({ event: copy }) =>
      copy.queryStringParameters?.sign === "true" &&
      copy.cookies?.includes("session=xyz")
        ? { body: Buffer.from("[SIGNED]") }
        : undefined,
    );

    expect((await callHandler(handler, event, context)).body).toBe("[SIGNED]");
    const unsigned = { ...event, queryStringParameters: { sign: "false" } };
    expect((await callHandler(handler, unsigned, context)).body).toBe(
      "[ORIGINAL]",
    );
  });

  it("converts a string body from the processor to a Buffer", async () => {
    execute({ ...imageResult(), body: "[STRING]" });
    postProcessFn.mockResolvedValue(undefined);

    const result = await callHandler(handler, event, context);
    expect(postProcessFn.mock.calls[0][0].body).toEqual(Buffer.from("[STRING]"));
    expect(result.body).toBe("[STRING]");
  });

  it("returns the original image when the post-processor returns nothing", async () => {
    execute(imageResult());
    postProcessFn.mockResolvedValue(undefined);

    const result = await callHandler(handler, event, context);
    expect(result).toMatchObject({
      statusCode: 200,
      body: "[ORIGINAL]",
      headers: { "Content-Type": "image/jpeg" },
    });
  });

  it("does not let the post-processor override protected or CORS headers", async () => {
    execute(imageResult());
    postProcessFn.mockResolvedValue({
      headers: {
        "content-type": "text/html",
        "Content-Length": "1",
        "Transfer-Encoding": "chunked",
        Connection: "close",
        "Access-Control-Allow-Origin": "https://evil.example",
        "Cache-Control": "max-age=60",
      },
    });

    const result = await callHandler(handler, event, context);
    expect(result.headers["Content-Type"]).toBe("image/jpeg");
    expect(result.headers["Access-Control-Allow-Origin"]).toBe("*");
    expect(result.headers["Cache-Control"]).toBe("max-age=60");
    const names = Object.keys(result.headers).map((h) => h.toLowerCase());
    expect(names).not.toContain("content-length");
    expect(names).not.toContain("transfer-encoding");
    expect(names).not.toContain("connection");
    expect(names.filter((h) => h === "content-type")).toHaveLength(1);
  });

  describe("does not post-process", () => {
    it("info.json documents", async () => {
      jest
        .spyOn(helpers, "eventPath")
        .mockImplementation(() => "/iiif/3/image_id/info.json");
      execute({
        type: "content",
        contentType: "application/ld+json",
        body: '{"id":"x"}',
      });

      const result = await callHandler(handler, event, context);
      expect(result.body).toBe('{"id":"x"}');
      expect(postProcessFn).not.toHaveBeenCalled();
    });

    it("error results", async () => {
      execute({ type: "error", statusCode: 400, message: "Bad region" });
      const result = await callHandler(handler, event, context);
      expect(result).toMatchObject({ statusCode: 400, body: "Bad region" });
      expect(postProcessFn).not.toHaveBeenCalled();
    });

    it("redirects", async () => {
      execute({ type: "redirect", location: "https://example.edu/info.json" });
      const result = await callHandler(handler, event, context);
      expect(result.statusCode).toBe(303);
      expect(postProcessFn).not.toHaveBeenCalled();
    });

    it("anything when no hooks are installed", async () => {
      fs.rmSync(path.join(hooksDir, "10-test.json"));
      resetPostProcessor();
      execute(imageResult());
      const result = await callHandler(handler, event, context);
      expect(result.body).toBe("[ORIGINAL]");
      expect(postProcessFn).not.toHaveBeenCalled();
      expect(initFn).not.toHaveBeenCalled();
    });
  });

  describe("when the post-processor fails", () => {
    beforeEach(() => {
      execute(imageResult());
      postProcessFn.mockRejectedValue(new Error("signing key unavailable"));
    });

    it("returns an uncacheable 500 by default, without leaking the error", async () => {
      const result = await callHandler(handler, event, context);
      expect(result).toMatchObject({
        statusCode: 500,
        body: "Post-processing failed",
        headers: { "Content-Type": "text/plain", "Cache-Control": "no-store" },
      });
      expect(result.body).not.toContain("signing key");
      expect(console.error).toHaveBeenCalled();
    });

    it("returns the original image with the passthrough policy", async () => {
      installHook({ onError: "passthrough" });
      const result = await callHandler(handler, event, context);
      expect(result).toMatchObject({
        statusCode: 200,
        body: "[ORIGINAL]",
        headers: { "Content-Type": "image/jpeg" },
      });
      expect(console.warn).toHaveBeenCalled();
    });

    it("returns an uncacheable 500 for an invalid hook file", async () => {
      fs.writeFileSync(path.join(hooksDir, "20-bad.json"), "{not json");
      resetPostProcessor();
      const result = await callHandler(handler, event, context);
      expect(result).toMatchObject({
        statusCode: 500,
        body: "Post-processing failed",
        headers: { "Cache-Control": "no-store" },
      });
    });

    it("applies the policy when init fails too", async () => {
      postProcessFn.mockResolvedValue(undefined);
      initFn.mockRejectedValue(new Error("no secret"));
      const failed = await callHandler(handler, event, context);
      expect(failed.statusCode).toBe(500);

      installHook({ onError: "passthrough" });
      const passed = await callHandler(handler, event, context);
      expect(passed).toMatchObject({ statusCode: 200, body: "[ORIGINAL]" });
    });
  });
});
