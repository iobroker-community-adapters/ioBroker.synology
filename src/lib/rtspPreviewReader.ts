import { spawn, type ChildProcess } from "node:child_process";
import { MAX_SNAPSHOT_BYTES } from "./deviceManagement.js";
import {
  startWebSocketPreview,
  type WebSocketPreviewSource,
} from "./synologyWebSocketPreview.js";
import { rtspPreviewArguments } from "./rtspSnapshot.js";

const SOI = Buffer.from([0xff, 0xd8]);
const EOI = Buffer.from([0xff, 0xd9]);
const IDLE_MS = 1500;
const FRAME_TIMEOUT_MS = 10000;
const FRESH_MS = 500;
const MAX_READERS = 2;

/** A bounded parser for the separate JPEGs emitted by FFmpeg image2pipe. */
export class JpegFrameParser {
  private buffered = Buffer.alloc(0);

  /**
   * Collect complete JPEGs independently of stdout chunk boundaries.
   *
   * @param chunk Incoming FFmpeg stdout bytes.
   */
  push(chunk: Buffer): Buffer[] {
    if (
      chunk.length > MAX_SNAPSHOT_BYTES ||
      this.buffered.length + chunk.length > MAX_SNAPSHOT_BYTES * 2
    ) {
      throw new Error("Preview frame exceeds the memory limit");
    }
    this.buffered = Buffer.concat([this.buffered, chunk]);
    const frames: Buffer[] = [];
    while (this.buffered.length) {
      const start = this.buffered.indexOf(SOI);
      if (start < 0) {
        this.buffered = this.buffered.subarray(
          Math.max(0, this.buffered.length - 1),
        );
        break;
      }
      if (start > 0) {
        this.buffered = this.buffered.subarray(start);
      }
      const end = this.buffered.indexOf(EOI, 2);
      if (end < 0) {
        if (this.buffered.length > MAX_SNAPSHOT_BYTES) {
          throw new Error("Preview frame exceeds the memory limit");
        }
        break;
      }
      if (end + 2 > MAX_SNAPSHOT_BYTES) {
        throw new Error("Preview frame exceeds the memory limit");
      }
      frames.push(Buffer.from(this.buffered.subarray(0, end + 2)));
      this.buffered = this.buffered.subarray(end + 2);
    }
    return frames;
  }
}

interface Reader {
  available: () => boolean;
  child: ChildProcess;
  parser: JpegFrameParser;
  latest?: { image: Buffer; at: number };
  waiting: Set<(image: Buffer | null) => void>;
  idle?: NodeJS.Timeout;
  watchdog?: NodeJS.Timeout;
  stopping: boolean;
  done: Promise<void>;
  doneResolve: () => void;
  webSocket?: boolean;
  stopInput?: () => void;
  onTransportFailure?: () => void;
}

/** Reuse a single RTSP reader while the Device Manager requests pictures frequently. */
export class RtspPreviewReaders {
  private readonly readers = new Map<number, Reader>();
  private missingUntil = 0;
  private missingReported = false;

  /**
   * Construct the on-demand preview service.
   *
   * @param launch FFmpeg launcher (injectable for tests).
   * @param idleMs Inactivity cutoff, adjustable in deterministic tests.
   * @param frameTimeoutMs Startup/no-frame timeout.
   * @param onMissingFFmpeg Report a missing executable without exposing the stream URL.
   * @param openWebSocket Open the bounded fMP4 pipe (injectable for tests).
   */
  constructor(
    private readonly launch: (args: string[]) => ChildProcess = (args) =>
      spawn("ffmpeg", args, {
        stdio: [args.includes("pipe:0") ? "pipe" : "ignore", "pipe", "ignore"],
      }),
    private readonly idleMs = IDLE_MS,
    private readonly frameTimeoutMs = FRAME_TIMEOUT_MS,
    private readonly onMissingFFmpeg: () => void = () => {},
    private readonly openWebSocket = startWebSocketPreview,
  ) {}

  /**
   * Is a reader active for this camera?
   *
   * @param id Camera ID.
   */
  has(id: number): boolean {
    const reader = this.readers.get(id);
    return !!reader && !reader.stopping && reader.available();
  }

  /** Is there capacity for another reader, without attempting to start FFmpeg? */
  canStart(): boolean {
    return this.readers.size < MAX_READERS && Date.now() >= this.missingUntil;
  }

  /**
   * Does the camera currently use the optional WebSocket transport?
   *
   * @param id Camera ID.
   */
  usesWebSocket(id: number): boolean {
    return !!this.readers.get(id)?.webSocket;
  }

  /**
   * Request a fresh JPEG, starting one FFmpeg process only if needed.
   *
   * @param id Current camera ID.
   * @param url Authenticated RTSP URL; passed as a literal argument and never logged.
   * @param available Verify the camera and its session still match.
   * @param hevc Use strict H.265 decoding for a newly started reader.
   * @param webSocketSource Optional same-origin fragmented MP4 transport.
   * @param onTransportFailure Mark the optional transport unavailable.
   */
  async request(
    id: number,
    url: string | undefined,
    available: () => boolean,
    hevc = false,
    webSocketSource?: WebSocketPreviewSource,
    onTransportFailure?: () => void,
  ): Promise<Buffer | null> {
    if (!available()) {
      return null;
    }
    let reader = this.readers.get(id);
    if (reader && (reader.stopping || !reader.available())) {
      await this.stop(id);
      reader = this.readers.get(id);
    }
    if (!available()) {
      return null;
    }
    if (!reader) {
      if ((!url && !webSocketSource) || !this.canStart()) {
        return null;
      }
      let child: ChildProcess;
      try {
        child = this.launch(
          rtspPreviewArguments(url ?? "", hevc, !!webSocketSource),
        );
      } catch (error) {
        this.reportMissing(error);
        return null;
      }
      let doneResolve = (): void => {};
      const done = new Promise<void>((resolve) => {
        doneResolve = resolve;
      });
      const current: Reader = {
        available,
        child,
        parser: new JpegFrameParser(),
        waiting: new Set(),
        stopping: false,
        done,
        doneResolve,
        webSocket: !!webSocketSource,
        onTransportFailure,
      };
      this.readers.set(id, current);
      const onClose = (): void => {
        if (!current.stopping && current.webSocket) {
          current.onTransportFailure?.();
        }
        this.clear(current);
        if (this.readers.get(id) === current) {
          this.readers.delete(id);
        }
        current.doneResolve();
      };
      child.once("close", onClose);
      child.once("error", (error) => {
        this.reportMissing(error);
        onClose();
      });
      child.stdout?.on("data", (chunk: Buffer) => {
        if (current.stopping) {
          return;
        }
        if (!current.available()) {
          void this.stop(id);
          return;
        }
        try {
          const frames = current.parser.push(chunk);
          const image = frames.at(-1);
          if (image) {
            this.missingReported = false;
            this.missingUntil = 0;
            current.latest = { image, at: Date.now() };
            this.watch(id, current);
            for (const resolve of current.waiting) {
              resolve(image);
            }
            if (current.waiting.size) {
              this.armIdle(id, current);
            }
            current.waiting.clear();
          }
        } catch {
          this.fail(id, current);
        }
      });
      if (webSocketSource) {
        try {
          if (!child.stdin) {
            throw new Error("Missing preview input pipe");
          }
          current.stopInput = this.openWebSocket(
            webSocketSource,
            child.stdin,
            () => this.fail(id, current),
          );
        } catch {
          this.fail(id, current);
          await current.done;
          return null;
        }
      }
      this.watch(id, current);
      reader = current;
    }
    clearTimeout(reader.idle);
    if (reader.latest && Date.now() - reader.latest.at <= FRESH_MS) {
      this.armIdle(id, reader);
      return reader.latest.image;
    }
    const current = reader;
    return new Promise((resolve) => current.waiting.add(resolve));
  }

  private reportMissing(error: unknown): void {
    if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") {
      return;
    }
    this.missingUntil = Date.now() + 30000;
    if (!this.missingReported) {
      this.missingReported = true;
      this.onMissingFFmpeg();
    }
  }

  private armIdle(id: number, reader: Reader): void {
    clearTimeout(reader.idle);
    reader.idle = setTimeout(() => {
      void this.stop(id);
    }, this.idleMs);
    reader.idle.unref();
  }

  private fail(id: number, reader: Reader): void {
    if (reader.stopping) {
      return;
    }
    if (reader.webSocket) {
      reader.onTransportFailure?.();
    }
    void this.stop(id);
  }

  private watch(id: number, reader: Reader): void {
    clearTimeout(reader.watchdog);
    reader.watchdog = setTimeout(
      () => {
        this.fail(id, reader);
      },
      reader.webSocket && !reader.latest
        ? Math.min(5000, this.frameTimeoutMs)
        : this.frameTimeoutMs,
    );
    reader.watchdog.unref();
  }

  private clear(reader: Reader): void {
    reader.stopping = true;
    reader.stopInput?.();
    reader.stopInput = undefined;
    clearTimeout(reader.idle);
    clearTimeout(reader.watchdog);
    reader.latest = undefined;
    reader.parser = new JpegFrameParser();
    for (const resolve of reader.waiting) {
      resolve(null);
    }
    reader.waiting.clear();
  }

  /**
   * Stop a camera reader before a manual capture or on disconnect.
   *
   * @param id Camera ID.
   */
  async stop(id: number): Promise<void> {
    const reader = this.readers.get(id);
    if (!reader) {
      return;
    }
    if (!reader.stopping) {
      this.clear(reader);
      reader.child.kill("SIGKILL");
    }
    await reader.done;
  }

  /** Close all preview readers on adapter unload or connection loss. */
  async stopAll(): Promise<void> {
    await Promise.all([...this.readers.keys()].map((id) => this.stop(id)));
  }
}
