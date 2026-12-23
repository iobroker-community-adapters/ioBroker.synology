"use strict";
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { CameraDeviceManagement, snapshotDataUrl, resolvePreviewSnapshot } = require("../build/lib/deviceManagement.js");
const jpg = Buffer.from([0xff, 0xd8, 1, 2, 0xff, 0xd9]);

const { SynologyClientError } = require("../build/lib/synologyClient.js");

describe("Device Manager camera previews", () => {
  it("only encodes bounded JPEG bytes", () => {
    assert.equal(snapshotDataUrl(jpg), `data:image/jpeg;base64,${jpg.toString("base64")}`);
    assert.equal(snapshotDataUrl(Buffer.from("<html>login</html>")), null);
    assert.equal(snapshotDataUrl(Buffer.from([0xff, 0xd8, 0x00])), null);
    assert.equal(snapshotDataUrl(Buffer.alloc(2 * 1024 * 1024 + 1)), null);
    assert.equal(snapshotDataUrl({ token: "secret" }), null);
  });

  it("lists only current camera metadata and coalesces concurrent image requests", async () => {
    const adapter = new EventEmitter();
    let cameras = [{ id: 7, name: "Demo", enabled: true, model: "Model", vendor: "Maker", linkSnapshot: "private" }];
    let online = true;
    let calls = 0;
    const dm = new CameraDeviceManagement(adapter, () => cameras, () => online, async id => {
      assert.equal(id, 7);
      calls++;
      return jpg;
    });
    const devices = [];
    dm.loadDevices({ setTotalDevices: n => assert.equal(n, 1), addDevice: d => devices.push(d) });
    assert.equal(calls, 0);
    assert.equal(devices[0].id, "7");
    assert.equal(devices[0].controls[0].role, "link.camera");
    assert(!JSON.stringify(devices).includes("private"));
    const get = devices[0].controls[0].getStateHandler;
    const results = await Promise.all([get(), get()]);
    assert.equal(calls, 1);
    assert.equal(results[0].val, snapshotDataUrl(jpg));
    online = false;
    assert.equal((await get()).val, null);
    online = true;
    cameras = [];
    assert.equal((await get()).val, null);
    assert.equal(calls, 1);
  });

  it("returns no image when the server rejects an authenticated snapshot", async () => {
    const dm = new CameraDeviceManagement(new EventEmitter(), () => [{ id: 1, name: "Demo" }], () => true, async () => { throw new Error("sensitive URL"); });
    const devices = [];
    dm.loadDevices({ setTotalDevices() {}, addDevice: d => devices.push(d) });
    assert.equal((await devices[0].controls[0].getStateHandler()).val, null);
  });

  it("serves a camera preview through the actual Device Manager message protocol", async () => {
    const adapter = new EventEmitter();
    const replies = [];
    const errors = [];
    adapter.log = { debug() {}, warn() {}, error(e) { errors.push(e); } };
    adapter.sendTo = (_from, command, response) => replies.push({ command, response });
    new CameraDeviceManagement(adapter, () => [{ id: 8, name: "Demo" }], () => true, async () => jpg);
    const send = async (command, message, id) => {
      adapter.emit("message", { command, message, from: "system.adapter.admin.0", _id: id, callback: { id } });
      await new Promise(resolve => setImmediate(resolve));
    };
    await send("dm:instanceInfo", {}, 1);
    await send("dm:loadDevices", {}, 2);
    await send("dm:deviceControlState", { deviceId: "8", controlId: "picture" }, 3);
    assert.equal(replies[0].response.apiVersion, "v3");
    assert.equal(replies.at(-1).response.result.state.val, snapshotDataUrl(jpg));
    await send("dm:deviceControlState", { deviceId: "9", controlId: "picture" }, 4);
    assert(replies.at(-1).response.result.error);
    assert.deepEqual(errors, []);
  });

  it("keeps native H.264 and H.265 pictures without invoking FFmpeg", async () => {
    for (const codec of ["H264", "H265"]) {
      assert.deepEqual(await resolvePreviewSnapshot(codec, async () => jpg, async () => assert.fail("fallback called"), () => true), jpg);
    }
  });

  it("uses the existing H.265 fallback for missing JPEG or snapshot error 400", async () => {
    for (const direct of [async () => undefined, async () => Buffer.from("not jpeg"), async () => { throw new SynologyClientError("unsupported", 400); }]) {
      let calls = 0;
      assert.deepEqual(await resolvePreviewSnapshot("HEVC", direct, async () => { calls++; return jpg; }, () => true), jpg);
      assert.equal(calls, 1);
    }
  });

  it("does not fall back for H.264, invalid authentication or a disconnected session", async () => {
    const noFallback = async () => assert.fail("fallback called");
    assert.equal(await resolvePreviewSnapshot("H264", async () => null, noFallback, () => true), null);
    assert.equal(await resolvePreviewSnapshot("H265", async () => { throw new SynologyClientError("auth", 400, undefined, undefined, true); }, noFallback, () => true), null);
    assert.equal(await resolvePreviewSnapshot("H265", async () => null, noFallback, () => false), null);
    assert.equal(await resolvePreviewSnapshot("H265", async () => { throw new Error("network"); }, noFallback, () => true), null);
  });

  it("returns no image when conversion fails, is too large, or the session changes", async () => {
    assert.equal(await resolvePreviewSnapshot("H265", async () => null, async () => { throw new Error("private path"); }, () => true), null);
    assert.equal(await resolvePreviewSnapshot("H265", async () => null, async () => Buffer.alloc(2 * 1024 * 1024 + 1), () => true), null);
    let connected = true;
    assert.equal(await resolvePreviewSnapshot("H265", async () => null, async () => { connected = false; return jpg; }, () => connected), null);
  });

  it("uses the H.264 RTSP reader for frequent requests only and retains native fallback", async () => {
    let calls = [];
    let active = false;
    const dm = new CameraDeviceManagement(new EventEmitter(), () => [{ id: 1, name: "H264", codec: "H264" }], () => true, async (_id, fast) => {
      calls.push(fast);
      active = fast;
      return jpg;
    }, () => active);
    const get = dm.getDeviceInfo("1").controls[0].getStateHandler;
    assert.equal(dm.getDeviceInfo("1").controls[0].refreshInterval, 10000);
    await get();
    dm.last.get(1).at -= 10000; // next regular card refresh
    await get();
    await get(); // enlarged view requests rapidly
    await get(); // reader stays active
    assert.deepEqual(calls, [false, false, true, true]);
  });

  it("backs off a failed H.264 RTSP attempt while keeping its native picture", async () => {
    const calls = [];
    const dm = new CameraDeviceManagement(new EventEmitter(), () => [{ id: 1, name: "H264", codec: "H264" }], () => true, async (_id, fast) => {
      calls.push(fast);
      return jpg;
    }, () => false);
    const get = dm.getDeviceInfo("1").controls[0].getStateHandler;
    await get();
    assert.equal((await get()).val, snapshotDataUrl(jpg));
    assert.equal((await get()).val, snapshotDataUrl(jpg));
    dm.last.get(1).at -= 1001;
    await get();
    await get();
    assert.deepEqual(calls, [false, true, false]);
    dm.last.get(1).retryFastAfter = 0;
    await get();
    assert.deepEqual(calls, [false, true, false, true]);
  });

  it("prefers an active H.264 reader and falls back to native snapshots when unavailable", async () => {
    assert.deepEqual(await resolvePreviewSnapshot("H264", async () => assert.fail("native called"), async () => jpg, () => true, true), jpg);
    for (const reader of [async () => null, async () => Buffer.from("invalid"), async () => { throw new Error("FFmpeg unavailable"); }]) {
      assert.deepEqual(await resolvePreviewSnapshot("H.264", async () => jpg, reader, () => true, true), jpg);
    }
    let connected = true;
    assert.equal(await resolvePreviewSnapshot("AVC", async () => assert.fail("native called"), async () => { connected = false; return null; }, () => connected, true), null);
  });

  it("keeps the H.265 card cadence and bypasses cache for active H.265 readers", async () => {
    let count = 0;
    const dm = new CameraDeviceManagement(new EventEmitter(), () => [{ id: 2, name: "H265", codec: "HEVC" }], () => true, async (_id, fast) => { assert.equal(fast, false); count++; return jpg; }, () => true);
    const card = dm.getDeviceInfo("2").controls[0];
    assert.equal(card.refreshInterval, 4000);
    await card.getStateHandler();
    await card.getStateHandler();
    assert.equal(count, 2);
  });
});
