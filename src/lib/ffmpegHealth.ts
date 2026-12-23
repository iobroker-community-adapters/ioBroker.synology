import { execFile } from "node:child_process";

// Current Admin health contract; older installed controller types do not
// yet declare ioBroker.HealthFinding.
interface HealthFinding {
  check: string;
  severity: "warning";
  lens: "config";
  title: { en: string; de: string };
  message: { en: string; de: string };
  link: string;
}

/**
 * Check for a missing executable, without accessing any camera or URL.
 *
 * @param signal Cancel on disconnect or unload.
 */
function probeMissing(signal: AbortSignal): Promise<boolean> {
  return new Promise((resolve) => {
    execFile(
      "ffmpeg",
      ["-version"],
      {
        signal,
        timeout: 1500,
        killSignal: "SIGKILL",
        maxBuffer: 128 * 1024,
        windowsHide: true,
      },
      (error) => resolve(error?.code === "ENOENT"),
    );
  });
}

/** Report FFmpeg only when a requested H.265 snapshot actually needs conversion. */
export class FfmpegHealth {
  private readonly required = new Set<number>();
  private pending?: { abort: AbortController; result: Promise<boolean> };

  /**
   * Create a health tracker with a bounded local executable check.
   *
   * @param probe Returns true only for ENOENT (injectable for tests).
   */
  constructor(private readonly probe = probeMissing) {}

  /**
   * An H.265 camera requires the fallback converter.
   *
   * @param id Camera ID.
   */
  require(id: number): void {
    this.required.add(id);
  }

  /**
   * The camera now supplies a native JPEG or is no longer available.
   *
   * @param id Camera ID.
   */
  forget(id: number): void {
    this.required.delete(id);
    if (!this.required.size) {
      this.reset();
    }
  }

  /** Drop stale demands and cancel any outstanding local executable check. */
  reset(): void {
    this.required.clear();
    this.pending?.abort.abort();
    this.pending = undefined;
  }

  /** Return current findings without making a NAS request. */
  async findings(): Promise<HealthFinding[]> {
    if (!this.required.size) {
      return [];
    }
    if (!this.pending) {
      const abort = new AbortController();
      const result = Promise.resolve()
        .then(() => this.probe(abort.signal))
        .catch(() => false);
      this.pending = { abort, result };
    }
    const current = this.pending;
    const missing = await current.result;
    if (this.pending === current) {
      this.pending = undefined;
    }
    if (!missing || current.abort.signal.aborted || !this.required.size) {
      return [];
    }
    return [
      {
        check: "ffmpegMissing",
        severity: "warning",
        lens: "config",
        title: { en: "FFmpeg missing", de: "FFmpeg fehlt" },
        message: {
          en: "At least one requested H.265 camera snapshot needs FFmpeg, but the executable is not available on the ioBroker host. Follow the adapter's platform-specific installation instructions and restart ioBroker if its PATH changed.",
          de: "Mindestens eine angeforderte H.265-Kameraaufnahme benötigt FFmpeg, das auf dem ioBroker-Host nicht gefunden wurde. Folge der Installationsanleitung für dein Betriebssystem und starte ioBroker neu, falls sich der PATH geändert hat.",
        },
        link: "https://github.com/iobroker-community-adapters/ioBroker.synology#installing-ffmpeg",
      },
    ];
  }
}
