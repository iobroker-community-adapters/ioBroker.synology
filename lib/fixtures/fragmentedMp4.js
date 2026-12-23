"use strict";
const u32 = (n) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n);
  return b;
};
const u64 = (n) => {
  const b = Buffer.alloc(8);
  b.writeBigUInt64BE(BigInt(n));
  return b;
};
const box = (type, ...content) => {
  const data = Buffer.concat(content);
  return Buffer.concat([u32(data.length + 8), Buffer.from(type), data]);
};
/** Minimal single-video-track metadata with a missing default duration. */
function init() {
  const tkhd = box("tkhd", u32(0), u32(0), u32(0), u32(1));
  const mdhd = box("mdhd", u32(0), u32(0), u32(0), u32(1000));
  const hdlr = box("hdlr", u32(0), u32(0), Buffer.from("vide"));
  const trex = box("trex", u32(0), u32(1), u32(1), u32(0), u32(0), u32(0));
  return box(
    "moov",
    box("trak", tkhd, box("mdia", mdhd, hdlr)),
    box("mvex", trex),
  );
}
/**
 * Construct a synthetic moof with a missing duration.
 *
 * @param {number} timestamp Decode timestamp.
 * @param {boolean} explicitDuration Whether trun includes the zero duration.
 */
function fragment(timestamp, explicitDuration = false) {
  const tfhd = box("tfhd", u32(8), u32(1), u32(0));
  const tfdt = box("tfdt", u32(0x01000000), u64(timestamp));
  const trun = box(
    "trun",
    u32(explicitDuration ? 0x105 : 5),
    u32(1),
    u32(0),
    u32(0),
    ...(explicitDuration ? [u32(0)] : []),
  );
  return box("moof", box("traf", tfhd, tfdt, trun));
}
const mdat = box("mdat", Buffer.from("synthetic untouched media"));
const decodeTime = (bytes) => bytes.readBigUInt64BE(bytes.indexOf("tfdt") + 8);

module.exports = { u32, u64, box, init, fragment, mdat, decodeTime };
