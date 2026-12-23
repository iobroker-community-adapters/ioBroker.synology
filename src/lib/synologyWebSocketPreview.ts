import { buildConnector, Client, WebSocket } from "undici";
import type { Socket } from "node:net";
import type { Writable } from "node:stream";
import { FragmentedMp4Preview } from "./fragmentedMp4Preview.js";

const MAX_MESSAGE = 16 * 1024 * 1024;
const MAX_PENDING = MAX_MESSAGE * 2;

/** Private connection descriptor for the NAS compatibility transport. */
export interface WebSocketPreviewSource {
  /** Authenticated NAS-only URL; never log this value. */
  url: URL;
  /** Same certificate-verification policy as the authenticated API client. */
  rejectUnauthorized: boolean;
}

/**
 * Construct the compatibility endpoint from only the already authenticated NAS origin.
 *
 * @param protocol Current API protocol.
 * @param host Current configured NAS host.
 * @param port Current API port.
 * @param id Camera ID.
 * @param sid Current Surveillance Station session (never logged).
 * @param rejectUnauthorized API client's certificate policy.
 */
export function webSocketPreviewSource(
  protocol: string,
  host: string,
  port: number,
  id: number,
  sid: string,
  rejectUnauthorized: boolean,
): WebSocketPreviewSource | undefined {
  if (
    !["http", "https"].includes(protocol) ||
    !host ||
    /[\s/@?#\\]/.test(host) ||
    !Number.isInteger(port) ||
    port < 1 ||
    port > 65535 ||
    !Number.isSafeInteger(id) ||
    id < 1 ||
    !sid ||
    sid.length > 4096
  ) {
    return undefined;
  }
  try {
    const hostname =
      host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const url = new URL(`${protocol}://${hostname}:${port}/`);
    if (
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.search ||
      url.hash
    ) {
      return undefined;
    }
    url.protocol = protocol === "https" ? "wss:" : "ws:";
    url.pathname = "/ss_webstream_task/";
    url.search = new URLSearchParams({
      camId: String(id),
      time: "0",
      _sid: sid,
    }).toString();
    return { url, rejectUnauthorized };
  } catch {
    return undefined;
  }
}

/**
 * Extract only the video payload from a bounded Synology WebSocket message.
 *
 * @param data Incoming binary WebSocket message.
 */
export function synologyVideoPayload(data: Buffer): Buffer | undefined {
  if (data.length < 4 || data.length > MAX_MESSAGE) {
    throw new Error("Invalid preview message size");
  }
  const end = data.readUInt32BE(0);
  if (end < 4 || end > Math.min(16384, data.length)) {
    throw new Error("Invalid preview header size");
  }
  const fields = data.toString("utf8", 4, end).split("&");
  if (fields.some((field) => field.split("=", 1)[0] === "close")) {
    throw new Error("NAS ended preview");
  }
  if (fields.some((field) => /^(vdoCodec|adoCodec)=/.test(field))) {
    return undefined;
  }
  return fields.includes("mediaType=1") && end < data.length
    ? data.subarray(end)
    : undefined;
}

/**
 * Pipe authenticated fMP4 video into one FFmpeg process. Dedicated socket and
 * dispatcher are closed immediately when the preview stops.
 *
 * @param source Same-origin authenticated endpoint.
 * @param stdin FFmpeg pipe.
 * @param fail Stop the reader on a transport, parser or backpressure failure.
 */
export function startWebSocketPreview(
  source: WebSocketPreviewSource,
  stdin: Writable,
  fail: () => void,
): () => void {
  let stopped = false;
  let socket: Socket | undefined;
  let ws: InstanceType<typeof WebSocket> | undefined;
  let keepAlive: NodeJS.Timeout | undefined;
  const origin = new URL(source.url);
  origin.protocol = origin.protocol === "wss:" ? "https:" : "http:";
  const connector = buildConnector({
    rejectUnauthorized: source.rejectUnauthorized,
    timeout: 4000,
    allowH2: false,
  });
  const dispatcher = new Client(origin.origin, {
    connect: (options, callback) =>
      connector(options, (error, connected) => {
        if (error) {
          return callback(error, null);
        }
        if (stopped) {
          connected.destroy();
          return callback(new Error("Preview closed"), null);
        }
        socket = connected;
        callback(null, connected);
      }),
    webSocket: { maxPayloadSize: MAX_MESSAGE, maxFragments: 1024 },
  });
  const parser = new FragmentedMp4Preview();
  const close = (): void => {
    if (stopped) {
      return;
    }
    stopped = true;
    clearInterval(keepAlive);
    // Destroy the actual upgraded socket as well as the dispatcher; do not
    // wait for a close handshake with an unresponsive NAS.
    socket?.destroy();
    try {
      ws?.close();
    } catch {
      // The upgraded socket is already destroyed.
    } finally {
      void dispatcher.destroy().catch(() => undefined);
      stdin.destroy();
    }
  };
  const failed = (): void => {
    if (!stopped) {
      close();
      fail();
    }
  };
  try {
    ws = new WebSocket(source.url, { dispatcher });
    ws.binaryType = "arraybuffer";
    ws.addEventListener("open", () => {
      if (stopped) {
        return;
      }
      keepAlive = setInterval(() => {
        if (ws?.readyState === WebSocket.OPEN) {
          try {
            ws.send("keepAlive");
          } catch {
            failed();
          }
        }
      }, 10000);
      keepAlive.unref();
    });
    ws.addEventListener("error", failed);
    ws.addEventListener("close", failed);
    stdin.on("error", failed);
    ws.addEventListener("message", (event) => {
      if (stopped || !(event.data instanceof ArrayBuffer)) {
        return;
      }
      try {
        const payload = synologyVideoPayload(Buffer.from(event.data));
        if (!payload) {
          return;
        }
        for (const chunk of parser.push(payload)) {
          if (
            stdin.destroyed ||
            stdin.writableLength + chunk.length > MAX_PENDING
          ) {
            failed();
            return;
          }
          stdin.write(chunk);
        }
      } catch {
        failed();
      }
    });
  } catch {
    close();
    throw new Error("Cannot start WebSocket preview");
  }
  return close;
}
