import { Construct } from "constructs";
export declare const FUNCTION_LOG_GROUP_PREFIX = "/theymes/lambda/";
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
export declare function functionLogGroupName({ functionName, scope, id, }: FunctionLogGroupNameProps): string;
