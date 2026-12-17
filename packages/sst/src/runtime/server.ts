import express from "express";
import { useBus } from "../bus.js";
import { Logger } from "../logger.js";
import https from "https";
import getPort from "get-port";
import { lazy } from "../util/lazy.js";
import {
  complete,
  expiryReason,
  failFunction,
  failInflight,
  pull,
  workerError,
} from "./invocations.js";

export const useRuntimeServerConfig = lazy(async () => {
  const port = await getPort({
    port: 12557,
  });
  return {
    API_VERSION: "2018-06-01",
    port,
    url: `http://localhost:${port}`,
  };
});

export const useRuntimeServer = lazy(async () => {
  const bus = useBus();
  const app = express();
  const cfg = await useRuntimeServerConfig();

  app.post<{ functionID: string; workerID: string }>(
    `/:workerID/${cfg.API_VERSION}/runtime/init/error`,
    express.json({
      strict: false,
      type: ["application/json", "application/*+json"],
      limit: "10mb",
    }),
    async (req, res) => {
      const trace = Array.isArray(req.body?.trace) ? req.body.trace : [];
      failFunction(
        req.params.workerID,
        workerError(
          req.body?.errorMessage ?? "Function failed to import",
          req.body?.errorType ?? "Error",
          trace
        )
      );
      res.json("ok");
    }
  );

  app.get<{ functionID: string; workerID: string }>(
    `/:workerID/${cfg.API_VERSION}/runtime/invocation/next`,
    async (req, res) => {
      const functionID = req.params.workerID;
      while (!res.writableEnded) {
        const payload = await pull(functionID);
        const reason = expiryReason(payload);
        if (reason) {
          Logger.debug(
            "Skipping invoke past its deadline",
            functionID,
            payload.requestID,
            reason
          );
          failInflight(payload, workerError(reason));
          continue;
        }
        Logger.debug("Worker", functionID, "sending next payload");
        res.set({
          "Lambda-Runtime-Aws-Request-Id": payload.context.awsRequestId,
          "Lambda-Runtime-Deadline-Ms": String(payload.deadlineAt),
          "Lambda-Runtime-Invoked-Function-Arn":
            payload.context.invokedFunctionArn,
          "Lambda-Runtime-Client-Context": JSON.stringify(
            payload.context.clientContext || null
          ),
          "Lambda-Runtime-Cognito-Identity": JSON.stringify(
            payload.context.identity || null
          ),
          "Lambda-Runtime-Log-Group-Name": payload.context.logGroupName,
          "Lambda-Runtime-Log-Stream-Name": payload.context.logStreamName,
        });
        res.json(payload.event);
        return;
      }
    }
  );

  app.post<{
    workerID: string;
    awsRequestId: string;
  }>(
    `/:workerID/${cfg.API_VERSION}/runtime/invocation/:awsRequestId/response`,
    express.json({
      strict: false,
      type() {
        return true;
      },
      limit: "10mb",
    }),
    (req, res) => {
      Logger.debug("Worker", req.params.workerID, "got response", req.body);
      const invocation = complete(req.params.awsRequestId);
      if (invocation) {
        bus.publish("function.success", {
          workerID: invocation.workerID,
          functionID: invocation.functionID,
          requestID: req.params.awsRequestId,
          body: req.body,
        });
      }
      res.status(202).send();
    }
  );

  app.all<{
    href: string;
  }>(
    `/proxy*`,
    express.raw({
      type: "*/*",
      limit: "1024mb",
    }),
    (req, res) => {
      res.header("Access-Control-Allow-Origin", "*");
      res.header(
        "Access-Control-Allow-Methods",
        "GET, PUT, PATCH, POST, DELETE"
      );
      res.header(
        "Access-Control-Allow-Headers",
        req.header("access-control-request-headers")
      );

      if (req.method === "OPTIONS") return res.send();
      const u = new URL(req.url.substring(7));
      const forward = https.request(
        u,
        {
          headers: {
            ...req.headers,
            host: u.hostname,
          },
          method: req.method,
        },
        (proxied) => {
          res.status(proxied.statusCode!);
          for (const [key, value] of Object.entries(proxied.headers)) {
            res.header(key, value);
          }
          proxied.pipe(res);
        }
      );
      if (
        req.method !== "GET" &&
        req.method !== "DELETE" &&
        req.method !== "HEAD" &&
        req.body
      )
        forward.write(req.body);
      forward.end();
      forward.on("error", (e) => {
        console.log(e.message);
      });
    }
  );

  app.post<{
    workerID: string;
    awsRequestId: string;
  }>(
    `/:workerID/${cfg.API_VERSION}/runtime/invocation/:awsRequestId/error`,
    express.json({
      strict: false,
      type: ["application/json", "application/*+json"],
      limit: "10mb",
    }),
    (req, res) => {
      const invocation = complete(req.params.awsRequestId);
      if (invocation) {
        bus.publish("function.error", {
          workerID: invocation.workerID,
          functionID: invocation.functionID,
          errorType: req.body.errorType,
          errorMessage: req.body.errorMessage,
          requestID: req.params.awsRequestId,
          trace: req.body.trace ?? [],
        });
      }
      res.status(202).send();
    }
  );

  app.listen(cfg.port);
});
