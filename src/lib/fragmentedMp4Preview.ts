const MAX_BOX = 16 * 1024 * 1024;
const MAX_SAMPLES = 1000;
const MAX_BOXES = 1000;

interface Box {
  kind: string;
  payload: number;
  end: number;
}

/**
 * Read a complete bounded ISO BMFF box without interpreting opaque media data.
 *
 * @param data Buffer containing the box.
 * @param at Box start.
 * @param limit End of parent box.
 */
function box(data: Buffer, at: number, limit: number): Box | undefined {
  if (limit - at < 8) {
    return undefined;
  }
  let length = data.readUInt32BE(at);
  let header = 8;
  if (length === 1) {
    if (limit - at < 16) {
      return undefined;
    }
    const extended = data.readBigUInt64BE(at + 8);
    if (extended > BigInt(MAX_BOX)) {
      throw new Error("MP4 box limit");
    }
    length = Number(extended);
    header = 16;
  }
  // An unbounded size-0 box cannot be used on an endless live stream.
  if (length < header || length > MAX_BOX) {
    throw new Error("Invalid MP4 box size");
  }
  if (at + length > limit) {
    return undefined;
  }
  return {
    kind: data.toString("ascii", at + 4, at + 8),
    payload: at + header,
    end: at + length,
  };
}

/**
 * Read direct children, rejecting invalid or truncated nested boxes.
 *
 * @param data Complete box data.
 * @param parent Parent box.
 */
function children(data: Buffer, parent: Box): Box[] {
  const values: Box[] = [];
  let at = parent.payload;
  while (at < parent.end) {
    const child = box(data, at, parent.end);
    if (!child || values.length >= MAX_BOXES) {
      throw new Error("Invalid MP4 child box");
    }
    values.push(child);
    at = child.end;
  }
  return values;
}

/**
 * Read required 32-bit box fields with local bounds.
 *
 * @param data Box buffer.
 * @param at Field offset.
 * @param parent Field's containing box.
 */
function uint(data: Buffer, at: number, parent: Box): number {
  if (at < parent.payload || at + 4 > parent.end) {
    throw new Error("Truncated MP4 field");
  }
  return data.readUInt32BE(at);
}

/**
 * Select the sole video track from an init segment.
 *
 * @param data Complete moov box.
 * @param moov Parsed moov box.
 */
function videoTrack(
  data: Buffer,
  moov: Box,
): { id: number; scale: number; duration: number } {
  const tracks = children(data, moov);
  let video: { id: number; scale: number; duration: number } | undefined;
  for (const track of tracks.filter((item) => item.kind === "trak")) {
    const parts = children(data, track);
    const tkhd = parts.find((item) => item.kind === "tkhd");
    const mdia = parts.find((item) => item.kind === "mdia");
    if (!tkhd || !mdia) {
      throw new Error("Missing MP4 track metadata");
    }
    const media = children(data, mdia);
    const hdlr = media.find((item) => item.kind === "hdlr");
    const mdhd = media.find((item) => item.kind === "mdhd");
    if (!hdlr || !mdhd) {
      throw new Error("Missing MP4 media metadata");
    }
    if (uint(data, hdlr.payload + 8, hdlr) !== 0x76696465) {
      continue;
    } // "vide"
    if (video) {
      throw new Error("Multiple video tracks unsupported");
    }
    const idVersion = uint(data, tkhd.payload, tkhd) >>> 24;
    const timeVersion = uint(data, mdhd.payload, mdhd) >>> 24;
    if (idVersion > 1 || timeVersion > 1) {
      throw new Error("Unsupported MP4 track version");
    }
    const id = uint(data, tkhd.payload + (idVersion ? 20 : 12), tkhd);
    const scale = uint(data, mdhd.payload + (timeVersion ? 20 : 12), mdhd);
    if (!id || !scale) {
      throw new Error("Invalid MP4 video track");
    }
    video = { id, scale, duration: Math.max(1, Math.round(scale / 25)) };
  }
  if (!video) {
    throw new Error("Missing MP4 video track");
  }
  const mvex = tracks.find((item) => item.kind === "mvex");
  const trex =
    mvex &&
    children(data, mvex).find(
      (item) =>
        item.kind === "trex" &&
        uint(data, item.payload + 4, item) === video?.id,
    );
  if (!trex) {
    throw new Error("Missing fragmented MP4 defaults");
  }
  const duration = uint(data, trex.payload + 12, trex);
  if (duration) {
    video.duration = duration;
  } else {
    data.writeUInt32BE(video.duration, trex.payload + 12);
  }
  return video;
}

/**
 * Map the video fragment sample durations and base decode timestamp in place.
 * Box sizes and all media offsets stay byte-for-byte unchanged.
 */
export class FragmentedMp4Preview {
  private pending = Buffer.alloc(0);
  private track?: { id: number; scale: number; duration: number };
  private next?: bigint;
  private previousExplicit?: bigint;
  private previousCount = 0;
  private learnedDuration?: number;

  /**
   * Accept arbitrary partial top-level boxes and return only complete boxes.
   *
   * @param chunk Video payload from the NAS's live WebSocket.
   */
  push(chunk: Buffer): Buffer[] {
    if (
      chunk.length > MAX_BOX ||
      this.pending.length + chunk.length > MAX_BOX * 2
    ) {
      throw new Error("MP4 input buffer limit");
    }
    this.pending = Buffer.concat([this.pending, chunk]);
    const output: Buffer[] = [];
    let at = 0;
    while (at < this.pending.length) {
      const current = box(this.pending, at, this.pending.length);
      if (!current) {
        break;
      }
      // Preserve exact offset positions. Only timing fields are patched.
      const bytes = Buffer.from(this.pending.subarray(at, current.end));
      const local = box(bytes, 0, bytes.length)!;
      if (local.kind === "moov") {
        if (this.track) {
          throw new Error("Repeated MP4 init segment");
        }
        this.track = videoTrack(bytes, local);
      } else if (local.kind === "moof") {
        this.fragment(bytes, local);
      } else if (local.kind === "mdat" && !this.track) {
        throw new Error("MP4 media before initialization");
      }
      if (output.length >= MAX_BOXES) {
        throw new Error("MP4 box count limit");
      }
      output.push(bytes);
      at = current.end;
    }
    this.pending = this.pending.subarray(at);
    if (this.pending.length > MAX_BOX) {
      throw new Error("MP4 partial box limit");
    }
    return output;
  }

  private fragment(data: Buffer, moof: Box): void {
    const track = this.track;
    if (!track) {
      throw new Error("MP4 fragment before initialization");
    }
    let found = false;
    for (const traf of children(data, moof).filter(
      (item) => item.kind === "traf",
    )) {
      const parts = children(data, traf);
      const tfhd = parts.find((item) => item.kind === "tfhd");
      if (!tfhd) {
        throw new Error("Missing MP4 fragment defaults");
      }
      if (uint(data, tfhd.payload + 4, tfhd) !== track.id) {
        continue;
      }
      if (found) {
        throw new Error("Multiple video fragments unsupported");
      }
      found = true;
      const tfdt = parts.find((item) => item.kind === "tfdt");
      if (!tfdt) {
        throw new Error("Missing MP4 decode timestamp");
      }
      const version = uint(data, tfdt.payload, tfdt) >>> 24;
      const base = tfdt.payload + 4;
      if (version > 1 || base + (version ? 8 : 4) > tfdt.end) {
        throw new Error("Invalid MP4 decode timestamp");
      }
      const explicit = version
        ? data.readBigUInt64BE(base)
        : BigInt(data.readUInt32BE(base));
      if (
        this.previousExplicit !== undefined &&
        explicit > this.previousExplicit &&
        this.previousCount
      ) {
        const delta = Number(
          (explicit - this.previousExplicit) / BigInt(this.previousCount),
        );
        if (delta >= Math.max(1, track.scale / 240) && delta <= track.scale) {
          this.learnedDuration = Math.round(delta);
        }
      }
      const start =
        this.next !== undefined && explicit < this.next ? this.next : explicit;
      if (version) {
        if (start > 0xffffffffffffffffn) {
          throw new Error("MP4 timestamp overflow");
        }
        data.writeBigUInt64BE(start, base);
      } else {
        if (start > 0xffffffffn) {
          throw new Error("MP4 timestamp overflow");
        }
        data.writeUInt32BE(Number(start), base);
      }
      const flags = uint(data, tfhd.payload, tfhd) & 0xffffff;
      let defaultDuration = track.duration;
      const fallbackDuration = this.learnedDuration ?? track.duration;
      if (flags & 8) {
        const offset =
          tfhd.payload + 8 + (flags & 1 ? 8 : 0) + (flags & 2 ? 4 : 0);
        const duration = uint(data, offset, tfhd);
        defaultDuration = duration || fallbackDuration;
        if (!duration) {
          data.writeUInt32BE(defaultDuration, offset);
        }
      }
      let samples = 0;
      let elapsed = 0n;
      for (const trun of parts.filter((item) => item.kind === "trun")) {
        const flags = uint(data, trun.payload, trun) & 0xffffff;
        const count = uint(data, trun.payload + 4, trun);
        samples += count;
        if (samples > MAX_SAMPLES) {
          throw new Error("MP4 sample limit");
        }
        let offset =
          trun.payload + 8 + (flags & 1 ? 4 : 0) + (flags & 4 ? 4 : 0);
        for (let i = 0; i < count; i++) {
          let duration = defaultDuration;
          if (flags & 0x100) {
            duration = uint(data, offset, trun) || fallbackDuration;
            data.writeUInt32BE(duration, offset);
            offset += 4;
          }
          if (flags & 0x200) {
            uint(data, offset, trun);
            offset += 4;
          }
          if (flags & 0x400) {
            uint(data, offset, trun);
            offset += 4;
          }
          if (flags & 0x800) {
            uint(data, offset, trun);
            offset += 4;
          }
          elapsed += BigInt(duration);
        }
        if (offset > trun.end) {
          throw new Error("Truncated MP4 sample table");
        }
      }
      if (!samples || !elapsed) {
        throw new Error("Empty MP4 video fragment");
      }
      this.next = start + elapsed;
      this.previousExplicit = explicit;
      this.previousCount = samples;
    }
  }
}
