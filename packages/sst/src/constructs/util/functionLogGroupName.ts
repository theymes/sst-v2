import { createHash } from "crypto";
import { Construct } from "constructs";
import { Stack, Token } from "aws-cdk-lib/core";

export const FUNCTION_LOG_GROUP_PREFIX = "/theymes/lambda/";

// CloudWatch Logs allows a-z A-Z 0-9 _ - / . # in log group names
const DISALLOWED_CHARACTERS = /[^A-Za-z0-9_\-/.#]/g;
const MAX_LOG_GROUP_NAME_LENGTH = 512;
const HASH_LENGTH = 8;

export interface FunctionLogGroupNameProps {
  /** The Lambda function name, or undefined when CloudFormation names the function */
  functionName: string | undefined;
  /** The construct the function is created in */
  scope: Construct;
  /** The construct id of the function */
  id: string;
}

/**
 * Builds a deterministic log group name for a Lambda function.
 *
 * - Named function: `/theymes/lambda/<functionName>`. Lambda function names are
 *   unique per account and region, and never contain "/".
 * - Unnamed function: `/theymes/lambda/<stackName>/<construct path in stack>`.
 *   Stack names are unique per account and region and construct ids never
 *   contain "/", so the path is unambiguous. It always contains a "/" after the
 *   prefix, so it can't equal a named function's log group.
 *
 * Characters that CloudWatch Logs does not allow are replaced with "_". When
 * that changes the name, or the name is too long, a hash of the original name
 * is appended so that different inputs still give different names.
 */
export function functionLogGroupName({
  functionName,
  scope,
  id,
}: FunctionLogGroupNameProps): string {
  const original = (() => {
    if (functionName !== undefined && !Token.isUnresolved(functionName)) {
      return functionName;
    }
    const stack = Stack.of(scope);
    const scopes = scope.node.scopes;
    const pathInStack = scopes
      .slice(scopes.indexOf(stack) + 1)
      .map((s) => s.node.id)
      .concat(id);
    return [stack.stackName, ...pathInStack].join("/");
  })();

  const sanitized = original.replace(DISALLOWED_CHARACTERS, "_");
  const needsHash =
    sanitized !== original ||
    FUNCTION_LOG_GROUP_PREFIX.length + sanitized.length >
      MAX_LOG_GROUP_NAME_LENGTH;
  if (!needsHash) {
    return `${FUNCTION_LOG_GROUP_PREFIX}${sanitized}`;
  }

  const hash = createHash("sha256")
    .update(original)
    .digest("hex")
    .slice(0, HASH_LENGTH);
  const maxReadableLength =
    MAX_LOG_GROUP_NAME_LENGTH -
    FUNCTION_LOG_GROUP_PREFIX.length -
    HASH_LENGTH -
    1;
  return `${FUNCTION_LOG_GROUP_PREFIX}${sanitized.slice(
    0,
    maxReadableLength
  )}-${hash}`;
}
