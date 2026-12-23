"use strict";

/** Camera fields used to select and construct an RTSP snapshot stream. */
export interface SnapshotCamera {
  /** Camera identifier used in the Synology stream URL. */
  id: string | number;
  /** Codec name reported directly by the camera. */
  videoType?: string | null;
  /** Additional camera details returned by Surveillance Station. */
  detailInfo?: {
    /** Codec name reported in the detailed camera information. */
    camVideoType?: string | null;
  } | null;
  /** Numeric or textual codec identifier returned by the API. */
  videoCodec?: string | number | null;
  /** RTSP-over-HTTP URL containing the stream key. */
  linkRtspOverHttpPath?: string | null;
  /** RTSP URL containing the stream credentials. */
  linkRtspPath?: string | null;
}

/**
 * Selects the first available codec name from the camera metadata.
 *
 * @param camera Camera metadata returned by Surveillance Station.
 * @param codecNames Names indexed by the API's codec identifiers.
 */
function getCameraCodec(
  camera: Pick<SnapshotCamera, "videoType" | "detailInfo" | "videoCodec">,
  codecNames: Record<string, string | undefined>,
): string {
  return (
    camera.videoType ||
    camera.detailInfo?.camVideoType ||
    (camera.videoCodec == null
      ? undefined
      : codecNames[String(camera.videoCodec)]) ||
    "Unknown"
  );
}

/**
 * Checks whether a codec name identifies H.265/HEVC video.
 *
 * @param codec Codec name or value to inspect.
 */
function isH265(codec: unknown): boolean {
  return /^(h\.265|h265|hevc)$/i.test(String(codec).trim());
}

/**
 * Checks whether a codec name identifies H.264/AVC video.
 *
 * @param codec Codec name or value to inspect.
 */
export function isH264(codec: unknown): boolean {
  return /^(h\.264|h264|avc)$/i.test(String(codec).trim());
}

/** Creates a per-key queue so tasks for each camera run in order. */
function createKeyedQueue<K>(): {
  <T>(key: K, task: () => T | Promise<T>): Promise<T>;
  isBusy: (key: K) => boolean;
} {
  const queues = new Map<K, Promise<unknown>>();
  /**
   * Enqueues a task after earlier tasks for the same key.
   *
   * @param key Queue key used to serialize related tasks.
   * @param task Work to run after earlier tasks for this key.
   */
  function enqueue<T>(key: K, task: () => T | Promise<T>): Promise<T> {
    const previous = queues.get(key) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    queues.set(key, current);
    current.then(
      () => {
        if (queues.get(key) === current) {
          queues.delete(key);
        }
      },
      () => {
        if (queues.get(key) === current) {
          queues.delete(key);
        }
      },
    );
    return current;
  }
  return Object.assign(enqueue, { isBusy: (key: K) => queues.has(key) });
}

/**
 * Builds the authenticated RTSP URL used to capture a camera snapshot.
 *
 * @param camera Camera metadata containing the RTSP URL and identifier.
 * @param host Synology device host used for the stream connection.
 */
function createRtspUrl(camera: SnapshotCamera, host: string): string {
  const streamPath = camera.linkRtspOverHttpPath;
  if (!streamPath) {
    throw new Error("RTSP-over-HTTP path is not available yet");
  }

  const streamKey = new URL(streamPath).searchParams.get("StmKey");
  if (!streamKey) {
    throw new Error("Synology did not provide an RTSP stream key");
  }

  if (!camera.linkRtspPath) {
    throw new Error(
      "Synology did not provide an RTSP path with streaming credentials",
    );
  }
  const rtspUrl = new URL(camera.linkRtspPath);
  if (!rtspUrl.username || !rtspUrl.password) {
    throw new Error("Synology did not provide RTSP streaming credentials");
  }

  const credentials = `${rtspUrl.username}:${rtspUrl.password}`;
  return `rtsp://${credentials}@${host}:554/Sms=${camera.id}.unicast`;
}

/**
 * Construct the shared single-frame FFmpeg command without shell interpolation.
 *
 * @param rtspUrl Authenticated stream URL, never logged.
 * @param snapshotPath Existing manual snapshot destination; omit for in-memory previews.
 */
export function h265SnapshotArguments(
  rtspUrl: string,
  snapshotPath?: string,
): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-rtsp_transport",
    "tcp",
    "-i",
    rtspUrl,
    "-frames:v",
    "1",
    "-q:v",
    "2",
    ...(snapshotPath === undefined
      ? [
          "-vf",
          "scale='min(1920,iw)':-2",
          "-f",
          "image2pipe",
          "-vcodec",
          "mjpeg",
          "pipe:1",
        ]
      : ["-y", snapshotPath]),
  ];
}

/**
 * Request a sequence of bounded JPEGs from one authenticated RTSP connection.
 *
 * @param rtspUrl Stream URL, never logged or returned to the frontend.
 * @param hevc Use stricter decoding and non-duplicating preview sampling for H.265.
 * @param webSocket Receive normalized fragmented MP4 on stdin instead of RTSP.
 */
export function rtspPreviewArguments(
  rtspUrl: string,
  hevc = false,
  webSocket = false,
): string[] {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    ...(webSocket ? ["-f", "mp4"] : ["-rtsp_transport", "tcp"]),
    "-threads",
    "2",
    ...(hevc
      ? [
          "-fflags",
          "+discardcorrupt",
          "-err_detect",
          "explode",
          "-flags:v",
          "-output_corrupt",
        ]
      : []),
    "-i",
    webSocket ? "pipe:0" : rtspUrl,
    "-an",
    "-sn",
    "-dn",
    "-vf",
    hevc
      ? // fps=4 inserts duplicate frames for dropped timestamps. A variable
        // frame-rate sampler instead keeps only real decoded pictures.
        "select='isnan(prev_selected_t)+gte(t-prev_selected_t,0.25)+lt(t,prev_selected_t)',scale='min(1280,iw)':-2"
      : "fps=4,scale='min(1280,iw)':-2",
    ...(hevc ? ["-fps_mode", "passthrough"] : []),
    "-q:v",
    "3",
    "-f",
    "image2pipe",
    "-vcodec",
    "mjpeg",
    "pipe:1",
  ];
}

export { createKeyedQueue, createRtspUrl, getCameraCodec, isH265 };
