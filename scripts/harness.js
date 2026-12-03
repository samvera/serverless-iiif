#!/usr/bin/env node
"use strict";

// Interactive harness for stepping through the serverless-iiif handler in a
// debugger (see .vscode/launch.json) without SAM, Docker, or a deploy.
//
//   node scripts/harness.js [-c harness.yml] [request ...]
//
// It reads a YAML or JSON config file (see scripts/harness.example.yml), puts
// its `env` into process.env, loads src/index.ts directly, and invokes the
// handler with a Lambda function URL event built from each request. With
// request arguments it runs them and exits; without, it prompts for requests.
//
// src/*.ts is compiled on load with esbuild and inline source maps, so
// breakpoints set in the TypeScript sources bind. Image data is still read
// from S3, so the environment needs AWS credentials that can read the bucket.

const fs = require("fs");
const path = require("path");
const readline = require("readline");
const { transformSync } = require("esbuild");

const ProjectRoot = path.resolve(__dirname, "..");
const SrcDir = path.join(ProjectRoot, "src");
const DefaultConfig = path.join(ProjectRoot, "harness.yml");

// ---------------------------------------------------------------------------
// TypeScript loader

const compileTypeScript = (module, filename) => {
  const source = fs.readFileSync(filename, "utf8");
  const { code } = transformSync(source, {
    loader: "ts",
    format: "cjs",
    target: `node${process.versions.node.split(".")[0]}`,
    sourcemap: "inline",
    sourcefile: filename,
    sourcesContent: true,
  });
  module._compile(code, filename);
};

require.extensions[".ts"] = (module, filename) => {
  if (filename.includes(`${path.sep}node_modules${path.sep}`)) {
    throw new Error(`Refusing to compile TypeScript inside node_modules: ${filename}`);
  }
  compileTypeScript(module, filename);
};

// ---------------------------------------------------------------------------
// Configuration

const parseArgs = (argv) => {
  const result = { config: process.env.HARNESS_CONFIG || DefaultConfig, requests: [] };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === "-c" || arg === "--config") {
      result.config = argv[++index];
    } else if (arg === "-h" || arg === "--help") {
      result.help = true;
    } else {
      result.requests.push(arg);
    }
  }
  result.config = path.resolve(result.config);
  return result;
};

const readConfig = (file) => {
  if (!fs.existsSync(file)) {
    throw new Error(
      `Config file not found: ${file}\n` +
        `Copy scripts/harness.example.yml to harness.yml and edit it, or pass -c <file>.`,
    );
  }
  const text = fs.readFileSync(file, "utf8");
  const config = /\.json$/i.test(file) ? JSON.parse(text) : require("yaml").parse(text);
  return {
    env: {},
    headers: {},
    requests: {},
    output: "harness-output",
    ...(config || {}),
  };
};

// Values that are not strings are stringified the way Lambda would see them:
// objects as JSON, everything else with String().
const envValue = (value) =>
  value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);

let appliedEnv = {};
let environmentModule;
const originalEnv = { ...process.env };

const applyEnv = (env) => {
  // Undo the previous config's variables so a reload can remove one.
  for (const name of Object.keys(appliedEnv)) {
    if (name in originalEnv) process.env[name] = originalEnv[name];
    else delete process.env[name];
  }
  appliedEnv = {};
  for (const [name, value] of Object.entries(env || {})) {
    if (value === null || value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = envValue(value);
    }
    appliedEnv[name] = value;
  }
  // Unpack additionalEnvironment the way the function does when it starts
  // (the first require does it as it loads), and undo those on reload too.
  const firstLoad = !environmentModule;
  environmentModule ||= require(path.join(SrcDir, "environment.ts"));
  const unpacked = firstLoad
    ? environmentModule.appliedAtStartup
    : environmentModule.applyAdditionalEnvironment();
  for (const name of unpacked) appliedEnv[name] = process.env[name];
  // Node reads NODE_PATH once at startup; have it re-read the value just set
  // so modules installed outside the project (as in a Lambda layer) resolve.
  require("module")._initPaths();
};

// ---------------------------------------------------------------------------
// Lambda event and context

// A request is a path string ("/iiif/3/id/info.json?x=1") or an object with
// `path` and optional `method`, `query`, `headers`, and `cookies`.
const normalizeRequest = (request) =>
  typeof request === "string" ? { path: request } : { ...request };

const resolveRequest = (input, config) => {
  const preset = config.requests[input];
  if (preset !== undefined) return { name: input, ...normalizeRequest(preset) };
  if (input.startsWith("/")) return { path: input };
  throw new Error(`"${input}" is neither a request name from the config nor a path`);
};

const queryParameters = (rawQueryString) => {
  if (!rawQueryString) return undefined;
  const result = {};
  for (const [name, value] of new URLSearchParams(rawQueryString)) {
    result[name] = name in result ? `${result[name]},${value}` : value;
  }
  return result;
};

let requestCounter = 0;

const makeEvent = (request, config) => {
  const [pathPart, inlineQuery = ""] = request.path.split(/\?(.*)/s);
  const query =
    typeof request.query === "object" && request.query !== null
      ? new URLSearchParams(request.query).toString()
      : request.query || inlineQuery;
  const method = (request.method || "GET").toUpperCase();
  const headers = {};
  for (const [name, value] of Object.entries({ ...config.headers, ...(request.headers || {}) })) {
    headers[name.toLowerCase()] = envValue(value);
  }
  const host = headers.host || "localhost:3000";
  headers.host = host;
  const now = new Date();
  const requestId = `harness-${++requestCounter}`;

  return {
    version: "2.0",
    routeKey: "$default",
    rawPath: pathPart,
    rawQueryString: query,
    cookies: request.cookies,
    headers,
    queryStringParameters: queryParameters(query),
    requestContext: {
      accountId: "anonymous",
      apiId: "harness",
      domainName: host.split(":")[0],
      domainPrefix: host.split(".")[0],
      http: {
        method,
        path: pathPart,
        protocol: "HTTP/1.1",
        sourceIp: "127.0.0.1",
        userAgent: headers["user-agent"] || "serverless-iiif-harness",
      },
      requestId,
      routeKey: "$default",
      stage: "$default",
      time: now.toISOString(),
      timeEpoch: now.getTime(),
    },
    body: request.body,
    isBase64Encoded: false,
  };
};

const makeContext = (event, timeoutMs = 30000) => {
  const deadline = Date.now() + timeoutMs;
  return {
    callbackWaitsForEmptyEventLoop: true,
    functionName: "serverless-iiif-harness",
    functionVersion: "$LATEST",
    invokedFunctionArn: "arn:aws:lambda:us-east-1:000000000000:function:serverless-iiif-harness",
    memoryLimitInMB: "3008",
    awsRequestId: event.requestContext.requestId,
    logGroupName: "/aws/lambda/serverless-iiif-harness",
    logStreamName: "harness",
    getRemainingTimeInMillis: () => Math.max(0, deadline - Date.now()),
    done: () => {},
    fail: () => {},
    succeed: () => {},
  };
};

// ---------------------------------------------------------------------------
// Invocation

// The handler is wrapped by src/streamify.ts. In streaming mode (the default,
// as in Lambda) it writes a JSON prelude, eight NUL bytes, and the body to a
// response stream; with STREAMIFY_DISABLED=true it returns the response with
// a base64 body. Either way, return { statusCode, headers, body: Buffer }.
const invoke = async (handler, event, context) => {
  if (process.env.STREAMIFY_DISABLED === "true") {
    const result = await handler(event, context);
    const body = result.isBase64Encoded
      ? Buffer.from(result.body || "", "base64")
      : Buffer.from(result.body || "");
    return { ...result, body };
  }

  const { ResponseStream } = require("lambda-stream");
  const responseStream = new ResponseStream();
  await handler(event, responseStream, context);
  const data = responseStream.getBufferedData();
  const separator = data.indexOf(Buffer.alloc(8));
  if (separator < 0) {
    throw new Error("Streamed response has no prelude separator");
  }
  const prelude = JSON.parse(data.subarray(0, separator).toString("utf8"));
  return { ...prelude, body: data.subarray(separator + 8) };
};

// ---------------------------------------------------------------------------
// Output

const Extensions = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/tiff": "tif",
  "image/jp2": "jp2",
  "image/avif": "avif",
  "application/pdf": "pdf",
};

const isText = (contentType = "") =>
  /^text\/|json|xml|javascript/i.test(contentType);

const headerValue = (headers = {}, name) => {
  const key = Object.keys(headers).find((header) => header.toLowerCase() === name);
  return key ? headers[key] : undefined;
};

const saveBody = (body, contentType, request, config) => {
  const outputDir = path.resolve(ProjectRoot, config.output);
  fs.mkdirSync(outputDir, { recursive: true });
  const base = (request.name || request.path)
    .replace(/\?.*/, "")
    .replace(/^\/+/, "")
    .replace(/[^\w.,-]+/g, "_")
    .slice(0, 120);
  const extension = Extensions[(contentType || "").split(";")[0].trim()] || "bin";
  const file = path.join(outputDir, `${base}.${extension}`);
  fs.writeFileSync(file, body);
  return file;
};

const report = (response, request, config, elapsedMs) => {
  const { statusCode, headers = {}, body } = response;
  console.log(`\n${statusCode} (${elapsedMs} ms, ${body.length} bytes)`);
  for (const [name, value] of Object.entries(headers)) {
    if (value !== undefined) console.log(`  ${name}: ${value}`);
  }
  if (response.cookies?.length) console.log(`  cookies: ${response.cookies.join("; ")}`);
  if (body.length === 0) return;

  const contentType = headerValue(headers, "content-type");
  if (isText(contentType)) {
    let text = body.toString("utf8");
    if (/json/i.test(contentType)) {
      try {
        text = JSON.stringify(JSON.parse(text), null, 2);
      } catch {
        // Show it as-is.
      }
    }
    const limit = config.maxTextLength || 4000;
    console.log(`\n${text.length > limit ? `${text.slice(0, limit)}\n… (${text.length - limit} more characters)` : text}`);
  } else {
    console.log(`\n  body saved to ${path.relative(process.cwd(), saveBody(body, contentType, request, config))}`);
  }
};

// ---------------------------------------------------------------------------
// Main

const loadHandler = () => {
  // Loaded after applyEnv, so `debug` sees the config's DEBUG setting.
  return require(path.join(SrcDir, "index.ts")).handler;
};

const run = async (handler, input, config) => {
  const request = resolveRequest(input, config);
  const event = makeEvent(request, config);
  const context = makeContext(event, config.timeoutMs);
  console.log(`→ ${event.requestContext.http.method} ${event.rawPath}${event.rawQueryString ? `?${event.rawQueryString}` : ""}`);
  const started = Date.now();
  const response = await invoke(handler, event, context);
  report(response, request, config, Date.now() - started);
};

const printHelp = (config) => {
  console.log(`
Enter a request name or a path (with optional ?query), or a command:
  list            show the requests defined in the config
  env             show the environment the config set
  reload          re-read the config file and re-apply its env
  help            show this message
  quit            exit (also Ctrl-D)`);
  if (config) printRequests(config);
};

const printRequests = (config) => {
  const names = Object.keys(config.requests);
  if (names.length === 0) return console.log("\n(no requests defined in the config)");
  console.log("\nRequests:");
  for (const name of names) {
    const request = normalizeRequest(config.requests[name]);
    console.log(`  ${name.padEnd(16)} ${(request.method || "GET").toUpperCase()} ${request.path}`);
  }
};

const interactive = async (handler, configFile, initialConfig) => {
  let config = initialConfig;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: "iiif> ",
    historySize: 200,
    completer: (line) => {
      const words = ["list", "env", "reload", "help", "quit", ...Object.keys(config.requests)];
      const hits = words.filter((word) => word.startsWith(line));
      return [hits.length ? hits : words, line];
    },
  });

  printHelp(config);
  rl.prompt();
  for await (const line of rl) {
    const input = line.trim();
    try {
      if (input === "") {
        // Nothing to do.
      } else if (input === "quit" || input === "exit") {
        break;
      } else if (input === "help" || input === "?") {
        printHelp(config);
      } else if (input === "list") {
        printRequests(config);
      } else if (input === "env") {
        for (const name of Object.keys(appliedEnv)) {
          console.log(`  ${name}=${process.env[name] ?? "(unset)"}`);
        }
      } else if (input === "reload") {
        config = readConfig(configFile);
        applyEnv(config.env);
        require("debug").enable(process.env.DEBUG || "");
        console.log(`Reloaded ${path.relative(process.cwd(), configFile)}`);
      } else {
        await run(handler, input, config);
      }
    } catch (err) {
      console.error(err);
    }
    rl.prompt();
  }
  rl.close();
};

const main = async () => {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log("Usage: node scripts/harness.js [-c config.yml] [request-name-or-path ...]");
    printHelp();
    return;
  }

  const config = readConfig(args.config);
  applyEnv(config.env);
  console.log(`Config: ${path.relative(process.cwd(), args.config)}`);
  const handler = loadHandler();

  if (args.requests.length > 0) {
    for (const input of args.requests) await run(handler, input, config);
  } else {
    await interactive(handler, args.config, config);
  }
};

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err.message || err);
    process.exit(1);
  },
);
