import { describe, it, expect, beforeEach, afterEach, jest } from "@jest/globals";
import {
  applyAdditionalEnvironment,
  AdditionalEnvironmentVariable,
} from "../src/environment";

describe("applyAdditionalEnvironment", () => {
  let warn: ReturnType<typeof jest.spyOn>;

  beforeEach(() => {
    warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const envWith = (
    value: unknown,
    extra: NodeJS.ProcessEnv = {}
  ): NodeJS.ProcessEnv => ({
    ...extra,
    [AdditionalEnvironmentVariable]:
      typeof value === "string" ? value : JSON.stringify(value),
  });

  it("does nothing when the variable is unset or blank", () => {
    const env: NodeJS.ProcessEnv = { other: "x" };
    expect(applyAdditionalEnvironment(env)).toEqual([]);
    expect(applyAdditionalEnvironment(envWith("  "))).toEqual([]);
    expect(env).toEqual({ other: "x" });
  });

  it("adds variables, converting values to strings", () => {
    const env = envWith({
      C2PA_SECRET: "my-secret",
      RETRIES: 3,
      ENABLED: true,
      SETTINGS: { a: [1, 2] },
    });
    expect(applyAdditionalEnvironment(env)).toEqual([
      "C2PA_SECRET",
      "RETRIES",
      "ENABLED",
      "SETTINGS",
    ]);
    expect(env).toMatchObject({
      C2PA_SECRET: "my-secret",
      RETRIES: "3",
      ENABLED: "true",
      SETTINGS: '{"a":[1,2]}',
    });
  });

  it("keeps variables that are already set", () => {
    const env = envWith(
      { sourceBucket: "other", AWS_REGION: "us-west-2", NEW_ONE: "y" },
      { sourceBucket: "mine", AWS_REGION: "us-east-1" }
    );
    expect(applyAdditionalEnvironment(env)).toEqual(["NEW_ONE"]);
    expect(env.sourceBucket).toBe("mine");
    expect(env.AWS_REGION).toBe("us-east-1");
    expect(warn).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["invalid JSON", "{nope", /not valid JSON/],
    ["an array", "[1]", /must be a JSON object/],
    ["a string", '"x"', /must be a JSON object/],
    ["null", "null", /must be a JSON object/],
    ["a bad name", '{"1BAD":"x"}', /"1BAD" is not a valid variable name/],
    ["a name with a dash", '{"A-B":"x"}', /not a valid variable name/],
    ["a null value", '{"A":null}', /A must be a string/],
  ])("rejects %s without setting anything", (_label, value, message) => {
    const env = envWith(`{"FIRST":"1"}`);
    env[AdditionalEnvironmentVariable] = value;
    expect(() => applyAdditionalEnvironment(env)).toThrow(message);
    expect(env.FIRST).toBeUndefined();
  });

  it("validates every name before setting any", () => {
    const env = envWith('{"GOOD":"1","bad name":"2"}');
    expect(() => applyAdditionalEnvironment(env)).toThrow(/not a valid/);
    expect(env.GOOD).toBeUndefined();
  });

  it("applies process.env when the module loads", async () => {
    const saved = { ...process.env };
    process.env[AdditionalEnvironmentVariable] = '{"LOADED_FROM_JSON":"yes"}';
    delete process.env.LOADED_FROM_JSON;
    try {
      await jest.isolateModulesAsync(async () => {
        await import("../src/environment");
      });
      expect(process.env.LOADED_FROM_JSON).toBe("yes");
    } finally {
      process.env = saved;
    }
  });
});
