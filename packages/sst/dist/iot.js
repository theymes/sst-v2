import crypto from "crypto";
import { IoTClient, DescribeEndpointCommand } from "@aws-sdk/client-iot";
import { useAWSClient, useAWSCredentials } from "./credentials.js";
import { VisibleError } from "./error.js";
import { lazy } from "./util/lazy.js";
import { Logger } from "./logger.js";
export const useIOTEndpoint = lazy(async () => {
    const iot = useAWSClient(IoTClient);
    Logger.debug("Getting IoT endpoint");
    const response = await iot.send(new DescribeEndpointCommand({
        endpointType: "iot:Data-ATS",
    }));
    Logger.debug("Using IoT endpoint:", response.endpointAddress);
    if (!response.endpointAddress)
        throw new VisibleError("IoT Endpoint address not found");
    return response.endpointAddress;
});
import iot from "aws-iot-device-sdk";
import { useBus } from "./bus.js";
import { useProject } from "./project.js";
import { useBootstrap } from "./bootstrap.js";
import { DeleteObjectCommand, GetObjectCommand, PutObjectCommand, S3Client, } from "@aws-sdk/client-s3";
const POINTER_BYTES = 32 * 1024;
const FRAGMENT_TTL_MS = 5_000;
export const useIOT = lazy(async () => {
    const bus = useBus();
    const endpoint = await useIOTEndpoint();
    const creds = await useAWSCredentials();
    const project = useProject();
    const bootstrap = await useBootstrap();
    const s3 = useAWSClient(S3Client);
    async function encode(input) {
        const id = crypto.randomBytes(16).toString("hex");
        const json = JSON.stringify(input);
        if (json.length > POINTER_BYTES) {
            const key = `pointers/${id}`;
            await s3.send(new PutObjectCommand({
                Bucket: bootstrap.bucket,
                Key: key,
                Body: json,
            }));
            return [
                {
                    id,
                    index: 0,
                    count: 1,
                    data: JSON.stringify({
                        type: "pointer",
                        properties: {
                            key,
                            bucket: bootstrap.bucket,
                        },
                    }),
                },
            ];
        }
        return [
            {
                id,
                index: 0,
                count: 1,
                data: json,
            },
        ];
    }
    /*
    console.log(endpoint, creds);
    const config =
      iotsdk.iot.AwsIotMqttConnectionConfigBuilder.new_with_websockets({
        region: project.config.region!,
        credentials_provider: iotsdk.auth.AwsCredentialsProvider.newStatic(
          creds.accessKeyId,
          creds.secretAccessKey,
          creds.sessionToken
        ),
      })
        .with_client_id(randomUUID())
        .with_endpoint(endpoint)
        .build();
    console.log(config);
  
    const device2 = new iotsdk.mqtt.MqttClient();
    const conn = device2.new_connection(config);
    conn.on("connect", () => {
      console.log("CONNECTED");
    });
    conn.on("error", console.log);
    conn.on("connect", console.log);
    conn.on("resume", console.log);
    conn.on("message", console.log);
    conn.on("disconnect", console.log);
    conn.connect();
    console.log(device2);
    */
    // One connection per client id. sst dev and each sst bind must not share one,
    // or AWS IoT disconnects the others and live invokes never reach the workers.
    // The id stays on mqttOptions, so a reconnect of this process reuses it.
    const clientId = `sst-${project.config.name}-${project.config.stage}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`
        .replace(/[^A-Za-z0-9:_-]/g, "-")
        .slice(0, 128);
    const mqttOptions = {
        protocol: "wss",
        host: endpoint,
        region: project.config.region,
        clientId,
        accessKeyId: creds.accessKeyId,
        secretKey: creds.secretAccessKey,
        sessionToken: creds.sessionToken,
        reconnectPeriod: 1000,
        keepalive: 60,
    };
    const device = new iot.device(mqttOptions);
    function applyCredentials(next) {
        mqttOptions.accessKeyId = next.accessKeyId;
        mqttOptions.secretKey = next.secretAccessKey;
        mqttOptions.sessionToken = next.sessionToken;
    }
    function scheduleRefresh(expiration) {
        if (!expiration)
            return;
        const delay = Math.max(expiration.getTime() - Date.now() - 60_000, 5_000);
        setTimeout(() => {
            void useAWSCredentials()
                .then((next) => {
                applyCredentials(next);
                scheduleRefresh(next.expiration);
            })
                .catch((err) => Logger.debug("Failed to refresh IoT credentials", err));
        }, delay);
    }
    scheduleRefresh(creds.expiration);
    const PREFIX = `/sst/${project.config.name}/${project.config.stage}`;
    device.subscribe(`${PREFIX}/events`, { qos: 1 });
    const fragments = new Map();
    const fragmentTimers = new Map();
    device.on("connect", () => {
        Logger.debug("IoT connected");
    });
    device.on("error", (err) => {
        Logger.debug("IoT error", err);
    });
    device.on("close", () => {
        Logger.debug("IoT closed");
        void useAWSCredentials()
            .then((next) => applyCredentials(next))
            .catch((err) => Logger.debug("Failed to refresh IoT credentials", err));
    });
    device.on("reconnect", () => {
        Logger.debug("IoT reconnecting...");
    });
    async function receive(data) {
        let evt = JSON.parse(data);
        if (evt.type === "pointer") {
            const pointer = evt.properties;
            const result = await s3.send(new GetObjectCommand({
                Key: pointer.key,
                Bucket: pointer.bucket,
            }));
            const body = await result.Body?.transformToString();
            if (!body)
                return;
            evt = JSON.parse(body);
            await s3
                .send(new DeleteObjectCommand({
                Key: pointer.key,
                Bucket: pointer.bucket,
            }))
                .catch((err) => Logger.debug("Failed to delete IoT pointer", err));
        }
        if (evt.sourceID === bus.sourceID)
            return;
        bus.publish(evt.type, evt.properties);
    }
    device.on("message", (_topic, buffer) => {
        const fragment = JSON.parse(buffer.toString());
        if (!fragment.id) {
            bus.publish(fragment.type, fragment.properties);
            return;
        }
        let pending = fragments.get(fragment.id);
        if (!pending) {
            pending = new Map();
            fragments.set(fragment.id, pending);
            fragmentTimers.set(fragment.id, setTimeout(() => {
                fragments.delete(fragment.id);
                fragmentTimers.delete(fragment.id);
                Logger.debug("Dropping incomplete IoT message", fragment.id);
            }, FRAGMENT_TTL_MS));
        }
        pending.set(fragment.index, fragment);
        if (pending.size !== fragment.count)
            return;
        const timer = fragmentTimers.get(fragment.id);
        if (timer)
            clearTimeout(timer);
        fragmentTimers.delete(fragment.id);
        fragments.delete(fragment.id);
        const data = [...pending.values()]
            .sort((a, b) => a.index - b.index)
            .map((item) => item.data)
            .join("");
        void receive(data);
    });
    return {
        prefix: PREFIX,
        async publish(topic, type, properties) {
            const payload = {
                type,
                properties,
                sourceID: bus.sourceID,
            };
            for (const fragment of await encode(payload)) {
                await new Promise((resolve, reject) => {
                    device.publish(topic, JSON.stringify(fragment), {
                        qos: 1,
                    }, (err) => {
                        if (err)
                            reject(err);
                        else
                            resolve();
                    });
                });
            }
            Logger.debug("IOT Published", topic, type);
        },
    };
});
export const isSupported = () => [
    "eu-central-1",
    "eu-west-1",
    "eu-west-2",
    "eu-west-3",
    "eu-north-1",
    "ap-south-1",
    "ap-northeast-2",
    "ap-northeast-1",
    "me-south-1",
    "me-central-1",
    "sa-east-1",
    "ca-central-1",
    "ap-east-1",
    "ap-southeast-1",
    "ap-southeast-2",
    "us-east-1",
    "us-east-2",
    "us-west-1",
    "us-west-2",
    "us-gov-east-1",
    "us-gov-west-1",
    "cn-north-1",
    "cn-northwest-1",
].includes(useProject().config.region);
