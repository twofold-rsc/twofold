import "./monkey-patch.js";
import { MessageChannel, Transferable, Worker } from "node:worker_threads";
import { PageRequest } from "./runtime/page-request.js";
import { APIRequest } from "./runtime/api-request.js";
import {
  renderToReadableStream,
  // @ts-expect-error: TypeScript cannot find type declarations for this module
} from "react-server-dom-webpack/server.edge";
import {
  isNotFoundError,
  isRedirectError,
  isUnauthorizedError,
  redirectErrorInfo,
} from "./runtime/helpers/errors.js";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { deserializeError } from "serialize-error";
import { ActionRequest } from "./runtime/action-request.js";
import { injectResolver } from "./monkey-patch.js";
import { partition } from "./utils/partition.js";
import { invariant } from "./utils/invariant.js";
import { readStream } from "./steams/read-stream.js";
import { combineBatch, createBatchStream } from "./steams/batch-stream.js";
import { probeFirstChunk } from "./steams/probe-stream.js";
import type { BuildKind, BuildSuccessByKind } from "./build/build-sessions/build-session.js";
import { preloadModule } from "react-dom";

export class RuntimeStoppedError extends Error {
  constructor() {
    super("The runtime stopped during server rendering");
    this.name = "RuntimeStoppedError";
  }
}

export class Runtime {
  readonly #buildResult: BuildSuccessByKind[BuildKind];

  #ssrWorker?: Worker | undefined;
  #stopped = false;
  #pendingSSRRequests = new Set<(error: Error) => void>();

  constructor(buildResult: BuildSuccessByKind[BuildKind]) {
    this.#buildResult = buildResult;
  }

  get buildResult() {
    return this.#buildResult;
  }

  // api endpoints

  apiRequest(request: Request) {
    let url = new URL(request.url);
    let realPath = url.pathname;
    let apiEndpoints = this.#buildResult.outputs.rsc.apiEndpoints;

    let [staticAndDynamicApis, catchAllApis] = partition(apiEndpoints, (api) => !api.isCatchAll);
    let [dynamicApis, staticApis] = partition(staticAndDynamicApis, (api) => api.isDynamic);

    let dynamicApisInOrder = dynamicApis.toSorted(
      (a, b) => a.dynamicSegments.length - b.dynamicSegments.length,
    );

    let api =
      staticApis.find((api) => api.routePath.matches(realPath)) ??
      dynamicApisInOrder.find((api) => api.routePath.matches(realPath)) ??
      catchAllApis.find((api) => api.routePath.matches(realPath));

    if (api) {
      return new APIRequest({ api, request, runtime: this });
    }
  }

  // pages

  pageRequest(request: Request) {
    let url = new URL(request.url);
    let page = this.#buildResult.outputs.rsc.findPageForPath(url.pathname);

    let pageRequest = page
      ? new PageRequest({ page, request, runtime: this })
      : this.notFoundPageRequest(request);

    return pageRequest;
  }

  notFoundPageRequest(request: Request) {
    let page = this.#buildResult.outputs.rsc.findPageForPath("/__tf/errors/not-found");

    invariant(page, "Could not find not-found page");

    return new PageRequest({
      page,
      request,
      runtime: this,
      conditions: ["not-found"],
    });
  }

  unauthorizedPageRequest(request: Request) {
    let page = this.#buildResult.outputs.rsc.findPageForPath("/__tf/errors/unauthorized");

    invariant(page, "Could not find unauthorized page");

    return new PageRequest({
      page,
      request,
      runtime: this,
      conditions: ["unauthorized"],
    });
  }

  // actions

  actionRequest(request: Request) {
    let serverActionMap = this.#buildResult.outputs.rsc.serverActionMap;
    let serverManifest = this.#buildResult.outputs.rsc.serverManifest;

    return ActionRequest.isActionRequest(request)
      ? new ActionRequest({
          request,
          serverManifest,
          serverActionMap,
          runtime: this,
        })
      : null;
  }

  // renders

  createFlightStream(data: unknown) {
    return createFlightStream(data);
  }

  async renderRSCStream(
    data: any,
    options: {
      temporaryReferences?: unknown;
      signal?: AbortSignal;
    } = {},
  ) {
    let clientManifest = this.#buildResult.outputs.client.clientReferenceManifest.withOnLookup(
      ({ chunks }) => {
        let entry = chunks[1];
        if (entry) {
          preloadModule(`/__tf/assets/${entry}`);
        }
      },
    );

    let streamError: unknown;

    let rscStream = renderToReadableStream(data, clientManifest, {
      temporaryReferences: options.temporaryReferences,
      signal: options.signal,
      onError(err: unknown) {
        let isCancellationError = options.signal?.aborted && options.signal.reason === err;

        if (isCancellationError) {
          // no need to do anything here.
          return;
        }

        streamError = err;

        let isSafeError = isNotFoundError(err) || isRedirectError(err) || isUnauthorizedError(err);

        if (
          isSafeError &&
          err instanceof Error &&
          "digest" in err &&
          typeof err.digest === "string"
        ) {
          return err.digest;
        } else if (err instanceof Error) {
          let digest = process.env.NODE_ENV === "production" ? randomUUID() : undefined;

          if (digest) {
            console.log(`Error digest: ${digest}`);
          }

          console.error(err);
          return digest;
        }
      },
    });

    // await the first chunk. an http error/redirect
    // is more likely to happen inside the first chunk, so lets
    // see if that comes out before any flight data.
    //
    // this is not really needed, instead we should return the
    // rsc stream and handle the errors via the ssr/csr layer.
    //
    // ill clean this up one day
    const stream = await probeFirstChunk(rscStream);

    if (isNotFoundError(streamError)) {
      return {
        stream,
        notFound: true,
      };
    } else if (isUnauthorizedError(streamError)) {
      return {
        stream,
        unauthorized: true,
      };
    } else if (isRedirectError(streamError)) {
      let { status, url } = redirectErrorInfo(streamError);
      return {
        stream,
        redirect: {
          status,
          url,
        },
      };
    }

    return {
      stream: stream,
      error: streamError,
    };
  }

  async renderHtmlStreamFromRSCStream(
    rscStream: ReadableStream<Uint8Array>,
    mode: "page",
    data: Record<string, any> = {},
  ) {
    if (this.#stopped) {
      throw new RuntimeStoppedError();
    }

    if (!this.#ssrWorker) {
      throw new Error("Worker not available");
    }

    let { port1, port2 } = new MessageChannel();

    let htmlController: ReadableStreamDefaultController<Uint8Array> | undefined;
    let isHtmlStreamActive = true;

    let isRequestActive = true;
    let rscReader: ReturnType<typeof readStream<Uint8Array>> | undefined;

    function post(message: unknown, transfer?: Transferable[]) {
      if (!isRequestActive) return false;

      try {
        if (transfer) {
          port1.postMessage(message, transfer);
        } else {
          port1.postMessage(message);
        }
        return true;
      } catch {
        return false;
      }
    }

    function closeOutput() {
      if (isHtmlStreamActive && htmlController) {
        isHtmlStreamActive = false;

        try {
          htmlController.close();
        } catch {
          // in some bizaro land this could error so just ignore it
        }
      }
    }

    function cancelInput(reason?: unknown) {
      // this can happen async, we just want to signal that we no longer
      // are interested
      if (rscReader) {
        void rscReader.cancel(reason);
      }
    }

    let pendingSSRRequests = this.#pendingSSRRequests;

    function finish() {
      if (!isRequestActive) return;

      isRequestActive = false;
      pendingSSRRequests.delete(interrupt);

      port1.off("message", handler);

      closeOutput();

      try {
        port1.close();
      } catch {
        // ignore
      }
    }

    async function cancel(reason?: unknown) {
      if (!isRequestActive) return;

      if (isHtmlStreamActive) {
        post({ status: "CANCEL" });
      }

      cancelInput(reason);
      finish();
    }

    let htmlStream = new ReadableStream<Uint8Array>({
      start(controller) {
        htmlController = controller;
      },

      cancel,
    });

    let waitForStatus = Promise.withResolvers<void>();

    function interrupt(error: Error) {
      waitForStatus.reject(error);
      cancelInput(error);

      if (isHtmlStreamActive && htmlController) {
        isHtmlStreamActive = false;
        htmlController.error(error);
      }

      finish();
    }

    pendingSSRRequests.add(interrupt);

    function handler(data: unknown) {
      if (data && typeof data === "object" && "status" in data && typeof data.status === "string") {
        if (data.status === "OK") {
          waitForStatus.resolve();
        } else if (data.status === "ERROR" && "serializedError" in data) {
          waitForStatus.reject(data.serializedError);
        } else if (data.status === "DONE") {
          finish();
        } else {
          void cancel();
        }
      } else if (data instanceof Uint8Array) {
        if (isHtmlStreamActive && htmlController) {
          try {
            htmlController.enqueue(data);
          } catch {
            // can ignore, strange situation
          }
        }
      } else {
        void cancel();
      }
    }

    port1.on("message", handler);

    this.#ssrWorker.postMessage(
      {
        mode,
        data,
        port: port2,
      },
      [port2],
    );

    rscReader = readStream(rscStream.pipeThrough(createBatchStream()), {
      onRead(batch) {
        let chunk = combineBatch(batch);
        post(chunk, [chunk.buffer]);
      },

      onDone() {
        post({ status: "DONE" });
      },

      onError() {
        post({ status: "DONE" });
      },
    });

    try {
      await waitForStatus.promise;
    } catch (e: unknown) {
      let error = e instanceof Error ? e : deserializeError(e);
      cancelInput(error);
      finish();

      // bubble this out and let the caller handle it
      throw error;
    }

    return { stream: htmlStream };
  }

  // workers

  async start() {
    // actions might try to load modules
    // there really needs to be an rsc worker
    injectResolver((moduleId) => {
      let module = this.#buildResult.outputs.rsc.serverActionModuleMap[moduleId];

      if (!module) {
        throw new Error(`Failed to resolve module id ${moduleId}`);
      }
      return module.path;
    });

    await this.createSSRWorker();
  }

  async stop() {
    this.#stopped = true;

    for (let interrupt of this.#pendingSSRRequests) {
      interrupt(new RuntimeStoppedError());
    }

    if (this.#ssrWorker) {
      await this.#ssrWorker.terminate();
      this.#ssrWorker = undefined;
    }
  }

  get hasSSRWorker() {
    return !!this.#ssrWorker;
  }

  get stopped() {
    return this.#stopped;
  }

  private async createSSRWorker() {
    let bootstrapPath = this.#buildResult.outputs.client.bootstrapPath;
    let bootstrapFile = path.basename(bootstrapPath);
    let bootstrapUrl = `/__tf/assets/entries/${bootstrapFile}`;
    let workerUrl = new URL("./ssr/worker.js", import.meta.url);

    this.#ssrWorker = new Worker(workerUrl, {
      workerData: {
        bootstrapUrl,
        appPath: this.#buildResult.outputs.client.SSRAppPath,
        clientComponentModuleMap: this.#buildResult.outputs.client.clientComponentModuleMap,
      },
      execArgv: ["-C", "default"],
      env: {
        NODE_OPTIONS: "",
        NODE_ENV: this.#buildResult.kind,
      },
    });
  }
}

// not sure where this should live
export function createFlightStream(data: unknown) {
  return renderToReadableStream(data, {});
}
