"use strict";
const assert = require("node:assert/strict");
const { FragmentedMp4Preview } = require("../build/lib/fragmentedMp4Preview.js");

const { u32, box, init, fragment, mdat, decodeTime } = require("./fixtures/fragmentedMp4.js");
describe("Fragmented MP4 preview timing", () => {
  it("normalizes repeated zero decode timestamps and zero durations without changing box sizes, offsets or media", () => {
    const parser=new FragmentedMp4Preview();
    const header=init();
    const first=fragment(0);
    const second=fragment(0,true);
    assert.deepEqual(parser.push(header.subarray(0,7)),[]);
    const one=parser.push(Buffer.concat([header.subarray(7),first,mdat]));
    assert.equal(one.length,3);
    assert.equal(one[0].length,header.length);
    assert.equal(one[0].readUInt32BE(one[0].indexOf("trex")+16),40);
    assert.equal(one[1].length,first.length);
    assert.equal(decodeTime(one[1]),0n);
    assert.deepEqual(one[2],mdat);
    const two=parser.push(Buffer.concat([second,mdat]));
    assert.equal(two[0].length,second.length);
    assert.equal(decodeTime(two[0]),40n);
    assert.equal(two[0].readUInt32BE(two[0].indexOf("trun")+20),40);
    assert.deepEqual(two[1],mdat);
  });
  it("honors advancing real decode timestamps and learns the following duration", () => {
    const parser=new FragmentedMp4Preview();
    parser.push(init()); parser.push(fragment(0));
    const a=parser.push(fragment(50))[0];
    assert.equal(decodeTime(a),50n);
    assert.equal(a.readUInt32BE(a.indexOf("tfhd")+12),50);
    const b=parser.push(fragment(50))[0];
    assert.equal(decodeTime(b),100n);
  });
  it("rejects malformed, oversized and unsupported fragments", () => {
    assert.throws(()=>new FragmentedMp4Preview().push(fragment(0)),/initialization/);
    assert.throws(()=>new FragmentedMp4Preview().push(Buffer.concat([u32(0),Buffer.from("mdat")])),/size/);
    assert.throws(()=>new FragmentedMp4Preview().push(Buffer.concat([u32(17*1024*1024),Buffer.from("mdat")])),/size/);
    const parser=new FragmentedMp4Preview(); parser.push(init());
    assert.throws(()=>parser.push(box("moof",box("traf",box("tfhd",u32(0),u32(1))))),/timestamp/);
    const repeated=new FragmentedMp4Preview(); repeated.push(init());
    assert.throws(()=>repeated.push(init()),/Repeated/);
  });
});
