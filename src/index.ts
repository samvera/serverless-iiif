// Must come first: unpacks AdditionalEnvironment before anything reads process.env.
import "./environment";
import { LambdaEvent, LambdaResponse, LambdaContext } from "./contracts";
import {
  GeometryFunction,
  Processor,
  StreamResolver,
  ContentResult,
  ProcessorResult,
} from "iiif-processor";
import createDebug from "debug";
import {
  addCorsHeaders,
  eventPath,
  parseDensity,
  getUri,
  inspect,
  isBrowserAutoFetch,
} from "./helpers";
import { resolverFactory } from "./resolvers";
import { streamifyResponse } from "./streamify";
import * as postProcessor from "./post-processor";
import sharp from "sharp";

const debug = createDebug("serverless-iiif:lambda");
const debugVerbose = createDebug("serverless-iiif-v:lambda");

// Small route helpers reduce complexity of the main handler
const isOptions = (event: LambdaEvent): boolean =>
  event.requestContext?.http?.method === "OPTIONS";
const isRoot = (event: LambdaEvent): boolean =>
  event?.requestContext?.http?.path === "/";
const isPing = (event: LambdaEvent): boolean =>
  /^\/iiif\/\d+\/?$/.test(event?.requestContext?.http?.path || "");

const handleOptions = () => ({ statusCode: 204, body: "" });
const handlePing = () => ({
  statusCode: 200,
  headers: { "Content-Type": "text/plain" },
  isBase64Encoded: false,
  body: "OK",
});
const handleNotFound = () => ({
  statusCode: 404,
  headers: { "Content-Type": "text/plain" },
  isBase64Encoded: false,
  body: "Not Found",
});

const handleRequestFunc = streamifyResponse(
  async (event: LambdaEvent, context: LambdaContext) => {
    debugVerbose(`Event: ${inspect(event)}`);
    debug(`http path: ${event?.requestContext?.http?.path}`);
    context.callbackWaitsForEmptyEventLoop = false;

    if (isPing(event)) return handlePing();

    let response: LambdaResponse;
    if (isOptions(event)) {
      response = handleOptions();
    } else if (isRoot(event)) {
      response = handleServiceDiscoveryRequestFunc();
    } else if (isBrowserAutoFetch(event?.requestContext?.http?.path)) {
      response = handleNotFound();
    } else {
      response = await handleImageRequest(event, context);
    }
    return addCorsHeaders(event, response);
  },
);

const handleServiceDiscoveryRequestFunc = () => {
  return {
    statusCode: 200,
    headers: {
      "Content-Type": "application/json",
    },
    isBase64Encoded: false,
    body: JSON.stringify({
      links: [
        {
          href: "/iiif/2/{:id}",
          name: "IIIF Image API v2 endpoint",
        },
        {
          href: "/iiif/3/{:id}",
          name: "IIIF Image API v3 endpoint",
        },
      ],
      versions: { ...sharp.versions },
    }),
  };
};

const buildProcessor = (
  uri: string,
  streamResolver: StreamResolver,
  geometryFunction: GeometryFunction,
  density?: number,
  sharpOptions: Record<string, any> = {},
) => {
  const debugBorder = process.env.debugBorder === "true";
  const pageThreshold =
    parseInt(process.env.pageThreshold as string) || undefined;
  return new Processor(uri, streamResolver, {
    geometryFunction,
    density,
    debugBorder,
    pageThreshold,
    sharpOptions,
  });
};

const executeWithJp2Retry = async (
  uri: string,
  streamResolver: StreamResolver,
  geometryFunction: GeometryFunction,
  density?: number,
  sharpOptions: Record<string, any> = {},
): Promise<{
  body: ProcessorResult;
  spec: postProcessor.ProcessorSpec;
}> => {
  let processor = buildProcessor(
    uri,
    streamResolver,
    geometryFunction,
    density,
    sharpOptions,
  );
  const spec = {
    id: processor.id,
    info: !!processor.info,
    region: processor.region,
    size: processor.size,
    rotation: processor.rotation,
    quality: processor.quality,
    format: processor.format,
  };
  try {
    return {
      body: await processor.execute(),
      spec,
    };
  } catch (err: any) {
    if (
      /Invalid tile part index/.test(err.message) &&
      !sharpOptions.jp2?.oneshot
    ) {
      console.warn(
        "Encountered JP2 tile part index error. Trying oneshot load.",
      );
      processor = buildProcessor(
        uri,
        streamResolver,
        geometryFunction,
        density,
        {
          ...sharpOptions,
          jp2: { ...sharpOptions.jp2, oneshot: true },
        },
      );
      return {
        body: await processor.execute(),
        spec,
      };
    }
    throw err;
  }
};

const handleImageRequest = async (
  event: LambdaEvent,
  _context: LambdaContext,
): Promise<LambdaResponse> => {
  const density = parseDensity(process.env.density as string);
  const preflight = process.env.preflight === "true";
  const { streamResolver, geometryFunction } = resolverFactory(
    event,
    preflight,
  );
  try {
    const uri = getUri(event);
    const { body, spec } = await executeWithJp2Retry(
      uri,
      streamResolver,
      geometryFunction,
      density,
    );

    const response = makeResponse(body);
    if (shouldPostProcess(event, body)) {
      return await applyPostProcessor(event, uri, body, spec, response);
    }
    return response;
  } catch (err) {
    return {
      statusCode: err.statusCode || 500,
      headers: { "Content-Type": "text/plain" },
      body: err.message || String(err),
    };
  }
};

// Only generated images are post-processed; info.json documents, redirects,
// and errors are returned as-is.
const shouldPostProcess = (
  event: LambdaEvent,
  result: ProcessorResult,
): result is ContentResult =>
  postProcessor.isEnabled() &&
  result.type === "content" &&
  !/\/info\.json$/.test(eventPath(event));

// Headers a post-processor may not set: the content type comes from its
// `contentType` field, and framing headers are managed by Lambda.
const ProtectedHeaders = new Set([
  "content-type",
  "content-length",
  "transfer-encoding",
  "connection",
]);

const applyPostProcessor = async (
  event: LambdaEvent,
  uri: string,
  result: ContentResult,
  iiifParams: postProcessor.ProcessorSpec,
  response: LambdaResponse,
): Promise<LambdaResponse> => {
  try {
    const processed = await postProcessor.postProcess({
      body: Buffer.isBuffer(result.body)
        ? result.body
        : Buffer.from(result.body),
      contentType: result.contentType,
      canonicalLink: result.canonicalLink,
      profileLink: result.profileLink,
      request: {
        uri,
        path: eventPath(event),
        headers: Object.freeze({ ...(event.headers || {}) }),
      },
      iiifParams,
      event,
    });
    const extraHeaders = Object.fromEntries(
      Object.entries(processed.headers).filter(
        ([name]) => !ProtectedHeaders.has(name.toLowerCase()),
      ),
    );
    return {
      ...response,
      headers: {
        ...response.headers,
        ...extraHeaders,
        "Content-Type": processed.contentType,
      },
      body: processed.body,
    };
  } catch (err) {
    // A hook with the `fail` policy failed, or a hook file is invalid. Hooks
    // with the `passthrough` policy are skipped by postProcess itself.
    console.error(err);
    return {
      statusCode: 500,
      headers: {
        "Content-Type": "text/plain",
        "Cache-Control": "no-store",
      },
      body: "Post-processing failed",
    };
  }
};

const linksHeader = (result: ContentResult): string | undefined => {
  const links = ["canonical", "profile"]
    .map((rel) => ({ rel, property: `${rel}Link` as const }))
    .filter(({ property }) => result[property])
    .map(({ rel, property }) => `<${result[property]}>; rel=${rel}`);
  return links.length > 0 ? links.join(",") : undefined;
};

const makeResponse = (result: ProcessorResult): LambdaResponse => {
  switch (result.type) {
    case "content":
      return {
        statusCode: 200,
        headers: {
          "Content-Type": result.contentType,
          Link: linksHeader(result),
          Vary: "Accept",
        },
        isBase64Encoded: false,
        body: result.body,
      };
    case "error":
      return {
        statusCode: result.statusCode,
        headers: {
          "Content-Type": "text/plain",
          Vary: "Accept",
        },
        body: result.message,
      };
    case "redirect":
      return {
        statusCode: 303,
        headers: {
          Location: result.location,
          Vary: "Accept",
        },
        body: "Redirecting...",
      };
  }
};

export const handler = handleRequestFunc;
