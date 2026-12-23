"use strict";
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { createHash } = require("node:crypto");
const { Writable } = require("node:stream");
const { webSocketPreviewSource, synologyVideoPayload, startWebSocketPreview } = require("../build/lib/synologyWebSocketPreview.js");
const { init, fragment, mdat } = require("./fixtures/fragmentedMp4.js");

function message(header, data=Buffer.alloc(0)) {
  const h=Buffer.from(header), n=Buffer.alloc(4);n.writeUInt32BE(h.length+4);
  return Buffer.concat([n,h,data]);
}
function frame(payload) {
  if(payload.length<126)return Buffer.concat([Buffer.from([0x82,payload.length]),payload]);
  const head=Buffer.alloc(4); head[0]=0x82;head[1]=126;head.writeUInt16BE(payload.length,2);
  return Buffer.concat([head,payload]);
}
describe("Synology live WebSocket preview", () => {
  it("constructs an authenticated same-origin path and preserves protocol/TLS policy", () => {
    const source=webSocketPreviewSource("https","nas.example",5001,7,"synthetic&secret",true);
    assert.equal(source.url.origin,"wss://nas.example:5001");
    assert.equal(source.url.pathname,"/ss_webstream_task/");
    assert.equal(source.url.searchParams.get("camId"),"7");
    assert.equal(source.url.searchParams.get("_sid"),"synthetic&secret");
    assert.equal(source.rejectUnauthorized,true);
    assert.equal(webSocketPreviewSource("http","::1",5000,3,"s",false).url.hostname,"[::1]");
    for(const host of ["evil.test@nas.test","nas.test/path","nas.test?url=evil","nas.test#fragment","nas.test\\evil"])assert.equal(webSocketPreviewSource("https",host,5001,7,"s",true),undefined);
  });
  it("filters only mediaType 1 and rejects malformed/closed input", () => {
    const data=Buffer.from("synthetic");
    assert.deepEqual(synologyVideoPayload(message("mediaType=1",data)),data);
    assert.equal(synologyVideoPayload(message("mediaType=2",data)),undefined);
    assert.equal(synologyVideoPayload(message("vdoCodec=HEVC&mediaType=1",data)),undefined);
    assert.throws(()=>synologyVideoPayload(Buffer.from([0,0,0,100,1])),/header/);
    assert.throws(()=>synologyVideoPayload(message("close=1")),/ended/);
  });
  it("receives and normalizes synthetic fragments from a local mock NAS, then closes the actual socket", async () => {
    const server=createServer();
    let closed;
    let upgraded;
    const disconnected=new Promise(resolve=>closed=resolve);
    server.on("upgrade",(req,socket)=>{
      upgraded=socket;
      socket.on("data",()=>{});
      socket.on("end",()=>socket.destroy());
      assert.equal(req.url,"/ss_webstream_task/?camId=7&time=0&_sid=synthetic");
      const accept=createHash("sha1").update(req.headers["sec-websocket-key"]+"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
      socket.write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: "+accept+"\r\n\r\n");
      socket.write(frame(message("vdoCodec=HEVC")));
      socket.write(frame(message("mediaType=2",Buffer.from("ignored audio"))));
      socket.write(frame(message("mediaType=1",Buffer.concat([init(),fragment(0),mdat,fragment(0),mdat]))));
      socket.on("close",closed);
    });
    let close;
    try {
      await new Promise(resolve=>server.listen(0,"127.0.0.1",resolve));
      const source=webSocketPreviewSource("http","127.0.0.1",server.address().port,7,"synthetic",true);
      const chunks=[];
      let ready;
      const received=new Promise(resolve=>ready=resolve);
      const input=new Writable({write(chunk,_encoding,done){chunks.push(Buffer.from(chunk));done();if(chunks.length===5)ready();}});
      close=startWebSocketPreview(source,input,()=>assert.fail("transport failed"));
      await Promise.race([received,new Promise((_,reject)=>setTimeout(()=>reject(new Error("No synthetic frames received")),800).unref())]);
      assert.equal(chunks.length,5);
      assert.equal(chunks[3].readBigUInt64BE(chunks[3].indexOf("tfdt")+8),40n);
      close();
      await Promise.race([disconnected,new Promise((_,reject)=>setTimeout(()=>reject(new Error("Mock socket did not close")),800).unref())]);
    }finally{
      close?.();
      upgraded?.destroy();
      await new Promise(resolve=>server.close(resolve));
    }
  });
  it("does not follow a redirect with the session ID", async () => {
    const target=createServer((_req,res)=>{assert.fail("redirect followed");res.end();});
    const redirect=createServer((_req,res)=>{res.writeHead(302,{Location:`http://127.0.0.1:${target.address().port}/`});res.end();});
    let close;
    try{
      await new Promise(resolve=>target.listen(0,"127.0.0.1",resolve));
      await new Promise(resolve=>redirect.listen(0,"127.0.0.1",resolve));
      const source=webSocketPreviewSource("http","127.0.0.1",redirect.address().port,7,"synthetic",true);
      let resolve;
      const failed=new Promise(r=>resolve=r);
      close=startWebSocketPreview(source,new Writable({write(_chunk,_encoding,done){done();}}),resolve);
      await failed;
    }finally{
      close?.(); redirect.closeAllConnections(); target.closeAllConnections();
      await Promise.all([new Promise(r=>redirect.close(r)),new Promise(r=>target.close(r))]);
    }
  });
});
