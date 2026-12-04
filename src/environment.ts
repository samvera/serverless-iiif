// Adds the variables in the `additionalEnvironment` environment variable (a
// JSON object, set from the template's AdditionalEnvironment parameter) to
// process.env. CloudFormation can't turn a parameter into a variable map, so
// extra variables arrive as one JSON string and are unpacked here, when the
// function starts, before anything else reads the environment.

export const AdditionalEnvironmentVariable = "additionalEnvironment";

const VariableName = /^[A-Za-z][A-Za-z0-9_]*$/;

const stringValue = (name: string, value: unknown): string => {
  switch (typeof value) {
    case "string":
      return value;
    case "number":
    case "boolean":
      return String(value);
    default:
      if (value !== null && typeof value === "object") return JSON.stringify(value);
      throw new Error(
        `${AdditionalEnvironmentVariable}: ${name} must be a string, number, boolean, or object`
      );
  }
};

// Returns the names of the variables it set. Variables that are already set
// (by the function's own configuration or by Lambda) are left alone.
export const applyAdditionalEnvironment = (
  env: NodeJS.ProcessEnv = process.env
): string[] => {
  const source = env[AdditionalEnvironmentVariable]?.trim();
  if (!source) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch (err) {
    throw new Error(
      `${AdditionalEnvironmentVariable} is not valid JSON: ${(err as Error).message}`
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${AdditionalEnvironmentVariable} must be a JSON object`);
  }

  const entries = Object.entries(parsed as Record<string, unknown>).map(
    ([name, value]): [string, string] => {
      if (!VariableName.test(name)) {
        throw new Error(
          `${AdditionalEnvironmentVariable}: ${JSON.stringify(name)} is not a valid variable name`
        );
      }
      return [name, stringValue(name, value)];
    }
  );

  const applied: string[] = [];
  for (const [name, value] of entries) {
    if (env[name] !== undefined) {
      console.warn(
        `${AdditionalEnvironmentVariable}: ${name} is already set; keeping its existing value`
      );
      continue;
    }
    env[name] = value;
    applied.push(name);
  }
  return applied;
};

export const appliedAtStartup = applyAdditionalEnvironment();
