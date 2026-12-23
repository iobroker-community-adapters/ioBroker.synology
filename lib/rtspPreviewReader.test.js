"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { RtspPreviewReaders, JpegFrameParser } = require("../build/lib/rtspPreviewReader.js");
const { MAX_SNAPSHOT_BYTES } = require("../build/lib/deviceManagement.js");
const jpg = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);
const jpg2 = Buffer.from([0xff, 0xd8, 3, 4, 0xff, 0xd9]);
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
function fixture(idle = 50, watchdog = 120) {
  const children = [];
  const service = new RtspPreviewReaders(args => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.args = args;
    child.kill = () => { child.killed = true; queueMicrotask(() => child.emit("close", null)); return true; };
    children.push(child);
    return child;
  }, idle, watchdog);
  return { service, children };
}
describe("On-demand RTSP preview readers", () => {
  it("parses split and adjacent JPEGs without retaining unbounded data", () => {
    const p = new JpegFrameParser();
    assert.deepEqual(p.push(Buffer.from([0, 0xff])), []);
    assert.deepEqual(p.push(jpg.subarray(1, 5)), []);
    assert.deepEqual(p.push(Buffer.concat([jpg.subarray(5), jpg2])), [jpg, jpg2]);
    assert.throws(() => p.push(Buffer.alloc(MAX_SNAPSHOT_BYTES + 1)), /limit/);
  });

  it("reuses one FFmpeg process for frequent requests, then stops while idle", async () => {
    const { service, children } = fixture(60, 300);
    const first = service.request(1, "rtsp://synthetic", () => true);
    assert.equal(children.length, 1);
    assert(children[0].args.includes("pipe:1"));
    assert(!children[0].args.includes("-frames:v"));
    assert(children[0].args.includes("fps=4,scale='min(1280,iw)':-2"));
    children[0].stdout.emit("data", jpg);
    assert.deepEqual(await first, jpg);
    children[0].stdout.emit("data", jpg2);
    assert.deepEqual(await service.request(1, undefined, () => true), jpg2);
    await delay(20);
    assert.deepEqual(await service.request(1, undefined, () => true), jpg2);
    assert.equal(children.length, 1);
    await delay(90);
    assert.equal(children[0].killed, true);
    assert.equal(service.has(1), false);
  });

  it("does not re-label an old HEVC preview as fresh after decoder gaps", async () => {
    const { service, children } = fixture(1000, 1000);
    const first = service.request(1, "rtsp://synthetic", () => true, true);
    assert(children[0].args.includes("+discardcorrupt"));
    children[0].stdout.emit("data", jpg);
    assert.deepEqual(await first, jpg);
    assert.deepEqual(await service.request(1, undefined, () => true), jpg);
    // Simulate a gap after a decoder rejects damaged pictures.
    const realNow = Date.now;
    try {
      const now = realNow();
      Date.now = () => now + 501;
      let completed = false;
      const waiting = service.request(1, undefined, () => true).then(image => { completed = true; return image; });
      await Promise.resolve();
      assert.equal(completed, false);
      children[0].stdout.emit("data", jpg2);
      assert.deepEqual(await waiting, jpg2);
      assert.equal(children.length, 1);
    } finally {
      Date.now = realNow;
      await service.stopAll();
    }
  });

  it("stops a silent reader on deadline and resolves waiting requests", async () => {
    const { service, children } = fixture(30, 30);
    const pending = service.request(2, "rtsp://synthetic", () => true);
    await delay(60);
    assert.equal(await pending, null);
    assert.equal(children[0].killed, true);
    assert.equal(service.has(2), false);
  });

  it("rejects stale frames after session invalidation and stops on unload", async () => {
    const { service, children } = fixture();
    let connected = true;
    const pending = service.request(3, "rtsp://synthetic", () => connected);
    connected = false;
    children[0].stdout.emit("data", jpg);
    assert.equal(await pending, null);
    assert.equal(children[0].killed, true);
    const other = service.request(4, "rtsp://synthetic", () => true);
    await service.stopAll();
    assert.equal(await other, null);
    assert.equal(children[1].killed, true);
  });

  it("warns once when FFmpeg is missing and avoids repeated spawn attempts", async () => {
    let calls = 0;
    let warnings = 0;
    let child;
    const service = new RtspPreviewReaders(() => {
      calls++;
      child = new EventEmitter();
      child.stdout = new EventEmitter();
      return child;
    }, 100, 300, () => warnings++);
    const pending = service.request(1, "rtsp://synthetic", () => true);
    child.emit("error", Object.assign(new Error("private path"), { code: "ENOENT" }));
    assert.equal(await pending, null);
    assert.equal(await service.request(2, "rtsp://synthetic", () => true), null);
    assert.equal(calls, 1);
    assert.equal(warnings, 1);
    await service.stopAll();
  });

  it("uses a private stdin pipe for WebSocket and stops transport on failure or unload", async () => {
    const children=[];
    const closed=[];
    let fail;
    const service=new RtspPreviewReaders(args=>{
      const child=new EventEmitter();
      child.stdout=new EventEmitter();child.stdin={};child.args=args;
      child.kill=()=>{queueMicrotask(()=>child.emit("close",null));return true;};
      children.push(child);return child;
    },100,300,()=>{},(_source,_stdin,onFailure)=>{fail=onFailure;return ()=>closed.push(true);});
    const source={url:new URL("ws://synthetic.invalid/path?_sid=private"),rejectUnauthorized:true};
    let failures=0;
    const waiting=service.request(1,undefined,()=>true,true,source,()=>failures++);
    assert(service.usesWebSocket(1));
    assert(children[0].args.includes("pipe:0"));
    assert(!JSON.stringify(children[0].args).includes("private"));
    children[0].stdout.emit("data",jpg);
    assert.deepEqual(await waiting,jpg);
    fail();
    await service.stop(1);
    assert.equal(failures,1);
    assert.equal(closed.length,1);
    const rtsp=service.request(1,"rtsp://synthetic",()=>true,true);
    assert(!service.usesWebSocket(1));
    assert(children[1].args.includes("-rtsp_transport"));
    children[1].stdout.emit("data",jpg);
    assert.deepEqual(await rtsp,jpg);
    await service.stopAll();
  });

  it("bounds readers across cameras and does not start a duplicate", async () => {
    const { service, children } = fixture(100, 300);
    const pending = Array.from({ length: 2 }, (_, n) => service.request(n + 1, "rtsp://synthetic", () => true));
    assert.equal(await service.request(5, "rtsp://synthetic", () => true), null);
    const same = service.request(1, undefined, () => true);
    assert.equal(children.length, 2);
    children[0].stdout.emit("data", jpg);
    assert.deepEqual(await same, jpg);
    assert.deepEqual(await pending[0], jpg);
    await service.stopAll();
    assert.deepEqual(await Promise.all(pending.slice(1)), [null]);
  });
});
