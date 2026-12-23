import type { AdapterInstance } from "@iobroker/adapter-core";
import {
  DeviceManagement,
  type DeviceInfo,
  type DeviceLoadContext,
} from "@iobroker/dm-utils";
import { SynologyClientError, toBuffer } from "./synologyClient.js";
import { isH264, isH265 } from "./rtspSnapshot.js";

/** Camera-list metadata only; never expose stream links or authentication data. */
export interface PreviewCamera {
  /** Surveillance Station camera identifier. */
  id: number;
  /** User-visible camera name. */
  name: string;
  /** Model reported by the NAS. */
  model?: string;
  /** Manufacturer reported by the NAS. */
  vendor?: string;
  /** Video codec for preview scheduling. */
  codec?: string;
  /** Current enabled state, when available. */
  enabled?: boolean;
  /** Camera availability reported by the NAS. */
  status?: string;
}

export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;

/**
 * Convert a bounded JPEG response into an in-memory browser image.
 *
 * @param value Raw response from the authenticated snapshot API.
 */
export function validSnapshotBuffer(value: unknown): Buffer | null {
  const image = toBuffer(value);
  if (
    !image ||
    image.length < 4 ||
    image.length > MAX_SNAPSHOT_BYTES ||
    image[0] !== 0xff ||
    image[1] !== 0xd8 ||
    image[image.length - 2] !== 0xff ||
    image[image.length - 1] !== 0xd9
  ) {
    return null;
  }
  return image;
}

/**
 * Encode an authenticated camera image for Device Manager.
 *
 * @param value Raw JPEG bytes.
 */
export function snapshotDataUrl(value: unknown): string | null {
  const image = validSnapshotBuffer(value);
  return image ? `data:image/jpeg;base64,${image.toString("base64")}` : null;
}

/**
 * Prefer the native snapshot and request an H.265 conversion only when unavailable.
 * Authentication and transport failures do not trigger a stream request.
 *
 * @param codec Camera codec reported by Surveillance Station.
 * @param nativeSnapshot Authenticated JPEG API request.
 * @param fallback Authenticated RTSP conversion.
 * @param available Whether the request still belongs to the current camera/session.
 * @param preferFast Whether repeated H.264 requests indicate an enlarged viewer.
 */
export async function resolvePreviewSnapshot(
  codec: unknown,
  nativeSnapshot: () => Promise<unknown>,
  fallback: () => Promise<unknown>,
  available: () => boolean,
  preferFast = false,
): Promise<Buffer | null> {
  if (!available()) {
    return null;
  }
  if (isH264(codec) && preferFast) {
    try {
      const image = validSnapshotBuffer(await fallback());
      if (image && available()) {
        return image;
      }
    } catch {
      // If the optional reader is unavailable, the native JPEG still works.
    }
    if (!available()) {
      return null;
    }
  }
  try {
    const image = validSnapshotBuffer(await nativeSnapshot());
    if (image) {
      return available() ? image : null;
    }
  } catch (error) {
    if (
      !(error instanceof SynologyClientError) ||
      String(error.code) !== "400" ||
      error.authenticationError
    ) {
      return null;
    }
  }
  if (!isH265(codec) || !available()) {
    return null;
  }
  try {
    const image = await fallback();
    return available() ? validSnapshotBuffer(image) : null;
  } catch {
    return null;
  }
}

/** Read-only Device Manager cards for currently known Surveillance Station cameras. */
export class CameraDeviceManagement extends DeviceManagement {
  private readonly pending = new Map<number, Promise<string | null>>();
  private readonly last = new Map<
    number,
    { at: number; value: string | null; retryFastAfter: number }
  >();

  /**
   * Bind the Device Manager message listener to the existing adapter.
   *
   * @param adapter The current adapter instance.
   * @param cameras Current camera list.
   * @param available Whether the station is available.
   * @param fetchSnapshot Authenticated JPEG fetcher.
   * @param fastPreview Whether a persistent JPEG reader supplies the camera.
   */
  constructor(
    adapter: ioBroker.Adapter,
    private readonly cameras: () => readonly PreviewCamera[],
    private readonly available: () => boolean,
    private readonly fetchSnapshot: (
      id: number,
      preferFast: boolean,
    ) => Promise<unknown>,
    private readonly fastPreview: (id: number) => boolean = () => false,
  ) {
    // The legacy functional adapter exposes the runtime instance; adapter-core types
    // additionally parameterize the optional object/state caches.
    super(adapter as unknown as AdapterInstance);
  }

  private isAvailable(id: number): boolean {
    return (
      this.available() &&
      this.cameras().some(
        (camera) =>
          camera.id === id &&
          camera.enabled !== false &&
          ![
            "Deleted",
            "Disabled",
            "Disconnected",
            "Unavailable",
            "Inaccessible",
            "Server disconnected",
            "Unauthorized",
            "No video",
          ].includes(camera.status ?? ""),
      )
    );
  }

  /**
   * Supply only known cameras without fetching images during listing.
   *
   * @param context Device Manager list response builder.
   */
  protected loadDevices(context: DeviceLoadContext<string>): void {
    const cameras = this.cameras();
    for (const id of this.last.keys()) {
      if (!cameras.some((camera) => camera.id === id)) {
        this.last.delete(id);
      }
    }
    context.setTotalDevices(cameras.length);
    for (const camera of cameras) {
      context.addDevice(this.device(camera));
    }
  }

  protected getDeviceInfo(id: string): DeviceInfo<string> {
    const camera = this.cameras().find((item) => String(item.id) === id);
    if (!camera) {
      return { id, name: id, status: "disconnected" };
    }
    return this.device(camera);
  }

  protected getDeviceStatus(id: string): "connected" | "disconnected" {
    return this.isAvailable(Number(id)) ? "connected" : "disconnected";
  }

  private device(camera: PreviewCamera): DeviceInfo<string> {
    return {
      id: String(camera.id),
      name: camera.name,
      manufacturer: camera.vendor,
      model: camera.model,
      enabled: camera.enabled,
      status: this.isAvailable(camera.id) ? "connected" : "disconnected",
      controls: [
        {
          id: "picture",
          type: "info",
          role: "link.camera",
          refreshInterval: isH265(camera.codec) ? 4000 : 10000,
          needsConnection: true,
          getStateHandler: async () => {
            const val = await this.image(camera.id);
            const now = Date.now();
            return { val, ack: true, ts: now, lc: now, from: "" };
          },
        },
      ],
    };
  }

  private async image(id: number): Promise<string | null> {
    if (!this.isAvailable(id)) {
      this.last.delete(id);
      return null;
    }
    const pending = this.pending.get(id);
    if (pending) {
      return pending;
    }
    const last = this.last.get(id);
    const now = Date.now();
    const active = this.fastPreview(id);
    // Generic camera controls provide no separate card/viewer flag. Only the
    // enlarged view requests again within 1.5 seconds of a successful JPEG.
    const h264 = isH264(
      this.cameras().find((camera) => camera.id === id)?.codec,
    );
    const preferFast =
      h264 &&
      (active ||
        (!!last?.value && now - last.at < 1500 && now >= last.retryFastAfter));
    if (last && !active && !preferFast && now - last.at < 1000) {
      return last.value;
    }
    if (this.pending.size >= 4) {
      return null;
    }
    const request = Promise.resolve()
      .then(() => this.fetchSnapshot(id, preferFast))
      .then((snapshot) =>
        this.isAvailable(id) ? snapshotDataUrl(snapshot) : null,
      )
      .catch(() => null)
      .then((value) => {
        if (this.isAvailable(id)) {
          this.last.set(id, {
            at: Date.now(),
            value,
            // Missing FFmpeg, exhausted reader slots or a failed RTSP start
            // must not repeatedly block the native snapshot path.
            retryFastAfter:
              preferFast && !this.fastPreview(id)
                ? Date.now() + 30000
                : (last?.retryFastAfter ?? 0),
          });
        }
        return value;
      })
      .finally(() => this.pending.delete(id));
    this.pending.set(id, request);
    return request;
  }
}
