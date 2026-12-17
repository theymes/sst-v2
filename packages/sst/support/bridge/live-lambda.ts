import iot from "aws-iot-device-sdk";
import crypto from "crypto";
import { IoTClient, DescribeEndpointCommand } from "@aws-sdk/client-iot";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";

const POINTER_BYTES = 32 * 1024;
const ACK_BUDGET_MS = 30_000;
const FRAGMENT_TTL_MS = 5_000;
const CONNECT_TIMEOUT_MS = 10_000;
const PUBLISH_TIMEOUT_MS = 10_000;

const s3 = new S3Client({});

let endpoint = process.env.SST_IOT_ENDPOINT;
if (!endpoint) {
  const client = new IoTClient({});
  const response = await client.send(
    new DescribeEndpointCommand({ endpointType: "iot:Data-ATS" })
  );
  endpoint = response.endpointAddress;
}
if (!endpoint) throw new Error("IoT endpoint address not found");

const workerID = crypto.randomBytes(16).toString("hex");
const PREFIX = `/sst/${process.env.SST_APP}/${process.env.SST_STAGE}`;

const ENVIRONMENT_IGNORE: Record<string, true> = {
  SST_DEBUG_ENDPOINT: true,
  SST_DEBUG_SRC_HANDLER: true,
  SST_DEBUG_SRC_PATH: true,
  AWS_LAMBDA_FUNCTION_MEMORY_SIZE: true,
  AWS_LAMBDA_LOG_GROUP_NAME: true,
  AWS_LAMBDA_LOG_STREAM_NAME: true,
  LD_LIBRARY_PATH: true,
  LAMBDA_TASK_ROOT: true,
  AWS_LAMBDA_RUNTIME_API: true,
  AWS_EXECUTION_ENV: true,
  AWS_XRAY_DAEMON_ADDRESS: true,
  AWS_LAMBDA_INITIALIZATION_TYPE: true,
  PATH: true,
  PWD: true,
  LAMBDA_RUNTIME_DIR: true,
  LANG: true,
  NODE_PATH: true,
  TZ: true,
  SHLVL: true,
  _AWS_XRAY_DAEMON_ADDRESS: true,
  _AWS_XRAY_DAEMON_PORT: true,
  AWS_XRAY_CONTEXT_MISSING: true,
  _HANDLER: true,
  _LAMBDA_CONSOLE_SOCKET: true,
  _LAMBDA_CONTROL_SOCKET: true,
  _LAMBDA_LOG_FD: true,
  _LAMBDA_RUNTIME_LOAD_TIME: true,
  _LAMBDA_SB_ID: true,
  _LAMBDA_SERVER_PORT: true,
  _LAMBDA_SHARED_MEM_FD: true,
};

const ENVIRONMENT = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key, _]) => ENVIRONMENT_IGNORE[key] !== true
  )
);

const device = new iot.device({
  protocol: "wss",
  debug: false,
  host: endpoint,
  region: process.env.AWS_REGION,
});

await new Promise<void>((resolve, reject) => {
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true;
    reject(new Error("Timed out connecting to AWS IoT"));
  }, CONNECT_TIMEOUT_MS);
  device.on("connect", () => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    resolve();
  });
  device.on("error", (err: Error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    reject(err);
  });
});

await new Promise<void>((resolve, reject) => {
  const timer = setTimeout(
    () => reject(new Error("Timed out subscribing to live lambda events")),
    CONNECT_TIMEOUT_MS
  );
  device.subscribe(
    `${PREFIX}/events/${workerID}`,
    { qos: 1 },
    (err?: Error) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    }
  );
});

interface Fragment {
  id: string;
  index: number;
  count: number;
  data: string;
}

const fragments = new Map<string, Map<number, Fragment>>();
const fragmentTimers = new Map<string, ReturnType<typeof setTimeout>>();

let onMessage: (evt: any) => void = () => {};

device.on("message", async (_topic, buffer: Buffer) => {
  const fragment = JSON.parse(buffer.toString()) as Fragment;
  let pending = fragments.get(fragment.id);
  if (!pending) {
    pending = new Map();
    fragments.set(fragment.id, pending);
    fragmentTimers.set(
      fragment.id,
      setTimeout(() => {
        fragments.delete(fragment.id);
        fragmentTimers.delete(fragment.id);
      }, FRAGMENT_TTL_MS)
    );
  }
  pending.set(fragment.index, fragment);

  if (pending.size !== fragment.count) return;
  const timer = fragmentTimers.get(fragment.id);
  if (timer) clearTimeout(timer);
  fragmentTimers.delete(fragment.id);
  fragments.delete(fragment.id);
  const data = [...pending.values()]
    .sort((a, b) => a.index - b.index)
    .map((item) => item.data)
    .join("");
  const evt = JSON.parse(data);
  if (evt.type === "pointer") {
    const result = await s3.send(
      new GetObjectCommand({
        Key: evt.properties.key,
        Bucket: evt.properties.bucket,
      })
    );
    const str = await result.Body!.transformToString();
    onMessage(JSON.parse(str));
    await s3
      .send(
        new DeleteObjectCommand({
          Key: evt.properties.key,
          Bucket: evt.properties.bucket,
        })
      )
      .catch(() => {});
    return;
  }
  onMessage(evt);
});

export async function handler(event: any, context: any) {
  const requestID = context.awsRequestId as string;
  let settled = false;
  let acked = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const result = await new Promise<any>((resolve) => {
    onMessage = (evt) => {
      if (settled) return;
      const properties = evt?.properties ?? {};
      if (properties.workerID !== workerID) return;
      if (properties.requestID !== requestID) return;
      if (evt.type === "function.ack") {
        acked = true;
        if (timer) clearTimeout(timer);
        return;
      }
      if (evt.type === "function.success" || evt.type === "function.error") {
        settled = true;
        if (timer) clearTimeout(timer);
        resolve(evt);
      }
    };

    encode({
      type: "function.invoked",
      properties: {
        workerID: workerID,
        requestID,
        functionID: process.env.SST_FUNCTION_ID,
        deadline: context.getRemainingTimeInMillis(),
        event,
        context,
        env: ENVIRONMENT,
      },
    })
      .then((fragments) => publishAll(fragments))
      .then(() => {
        if (settled || acked) return;
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          resolve({ type: "function.timeout" });
        }, ACK_BUDGET_MS);
      })
      .catch((err: any) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve({
          type: "function.error",
          properties: {
            errorType: "Error",
            errorMessage: err?.message ?? String(err),
            trace: typeof err?.stack === "string" ? err.stack.split("\n") : [],
          },
        });
      });
  });

  console.log("Got result", result.type);

  if (result.type === "function.timeout") {
    const error = new Error(
      "Live lambda did not get an acknowledgement from sst dev within 30 seconds."
    );
    error.name = "LiveLambdaTimeout";
    throw error;
  }

  if (result.type === "function.success") {
    return result.properties.body;
  }

  if (result.type === "function.error") {
    const error = new Error(result.properties.errorMessage);
    error.name = result.properties.errorType;
    error.stack = result.properties.trace?.join("\n");
    throw error;
  }
}

async function encode(input: any) {
  const json = JSON.stringify(input);
  const id = crypto.randomBytes(16).toString("hex");
  if (json.length > POINTER_BYTES) {
    const bucket = process.env.SST_BOOTSTRAP_BUCKET;
    if (!bucket) throw new Error("SST_BOOTSTRAP_BUCKET is not set");
    const key = `pointers/${id}`;
    await s3.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: json,
      })
    );
    return [
      {
        id,
        index: 0,
        count: 1,
        data: JSON.stringify({
          type: "pointer",
          properties: { key, bucket },
        }),
      },
    ];
  }
  return [{ id, index: 0, count: 1, data: json }];
}

function publishAll(
  parts: { id: string; index: number; count: number; data: string }[]
) {
  return Promise.all(parts.map((part) => publishMessage(JSON.stringify(part))));
}

function publishMessage(payload: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("IoT publish timed out")),
      PUBLISH_TIMEOUT_MS
    );
    device.publish(`${PREFIX}/events`, payload, { qos: 1 }, (err?: Error) => {
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    });
  });
}
