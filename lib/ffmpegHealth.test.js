"use strict";
const assert = require("node:assert/strict");
const sinon = require("sinon");
const childProcess = require("node:child_process");
const { FfmpegHealth } = require("../build/lib/ffmpegHealth.js");

describe("FFmpeg installation health", () => {
  it("does not probe or report unless a requested H.265 camera requires conversion", async () => {
    let calls = 0;
    const health = new FfmpegHealth(async () => { calls++; return true; });
    assert.deepEqual(await health.findings(), []);
    assert.equal(calls, 0);
    health.require(7);
    health.require(8);
    const findings = await health.findings();
    assert.equal(calls, 1);
    assert.equal(findings.length, 1);
    assert.equal(findings[0].check, "ffmpegMissing");
    assert.equal(findings[0].severity, "warning");
    assert.equal(findings[0].lens, "config");
    assert.match(findings[0].message.de, /FFmpeg/);
    health.forget(7);
    assert.equal((await health.findings()).length, 1);
    health.forget(8);
    assert.deepEqual(await health.findings(), []);
    assert.equal(calls, 2);
  });

  it("reports only ENOENT and clears immediately when FFmpeg is found", async () => {
    let code = "ENOENT";
    const exec = sinon.stub(childProcess, "execFile").callsFake((command, args, options, done) => {
      assert.equal(command, "ffmpeg");
      assert.deepEqual(args, ["-version"]);
      assert.equal(options.timeout, 1500);
      assert.equal(options.killSignal, "SIGKILL");
      assert(options.signal instanceof AbortSignal);
      queueMicrotask(() => done(code ? Object.assign(new Error("private path"), { code }) : null, "ffmpeg version 7.1.6"));
    });
    try {
      const health = new FfmpegHealth();
      health.require(1);
      const findings = await health.findings();
      assert.equal(findings.length, 1);
      assert(!JSON.stringify(findings).includes("private path"));
      for (const other of ["EACCES", "ETIMEDOUT", 1, null]) {
        code = other;
        assert.deepEqual(await health.findings(), []);
      }
      assert.equal(exec.callCount, 5);
    } finally {
      exec.restore();
    }
  });

  it("coalesces overlapping health checks and cancels stale checks on reset", async () => {
    const probes = [];
    const health = new FfmpegHealth(signal => new Promise(resolve => probes.push({ signal, resolve })));
    health.require(1);
    const a = health.findings();
    const b = health.findings();
    await Promise.resolve();
    assert.equal(probes.length, 1);
    health.reset();
    assert(probes[0].signal.aborted);
    health.require(2);
    const c = health.findings();
    await Promise.resolve();
    assert.equal(probes.length, 2);
    probes[0].resolve(true);
    probes[1].resolve(false);
    assert.deepEqual(await a, []);
    assert.deepEqual(await b, []);
    assert.deepEqual(await c, []);
  });
});
