// Run with node --test tests/next-prompt.mjs. No dependencies or live chat.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = new URL("../plugins/next-prompt/", import.meta.url);
function connect(t) {
  const server = spawn(process.execPath, ["server.mjs"], {cwd:fileURLToPath(dir), windowsHide:true});
  const replies = createInterface({input:server.stdout})[Symbol.asyncIterator]();
  t.after(() => server.stdin.end());
  let id = 0;
  async function rpc(method, params = {}) {
    server.stdin.write(JSON.stringify({jsonrpc:"2.0",id:++id,method,params})+"\n");
    const response = JSON.parse((await replies.next()).value);
    assert.equal(response.id,id);
    assert.equal(response.error,undefined);
    return response.result;
  }
  const call = (name,args) => rpc("tools/call",{name,arguments:args});
  const show = (revision, extra={}) => call("suggest_next_prompt",
    {suggestion:"请核对 CSV 筛选条件。", task:"report-A",revision,...extra});
  const check = async ticket => (await call("check_next_prompt",{ticket})).structuredContent.status;
  const retire = async revision => (await call("retire_next_prompt",{task:"report-A",revision})).structuredContent.status;
  return {rpc,call,show,check,retire};
}

test("catalog, version and legacy clients",async t=>{
  const {rpc,call}=connect(t);
  const version=JSON.parse(readFileSync(new URL(".codex-plugin/plugin.json",dir))).version;
  assert.equal((await rpc("initialize")).serverInfo.version,version);
  const {tools}=await rpc("tools/list");
  assert.deepEqual(tools.find(v=>v.name==="check_next_prompt")._meta.ui.visibility,["app"]);
  const uri=tools.find(v=>v.name==="suggest_next_prompt")._meta.ui.resourceUri;
  const html=(await rpc("resources/read",{uri})).contents[0].text;
  assert.equal(html,readFileSync(new URL("card.html",dir),"utf8"));
  assert.ok(html.includes('version: "'+version+'"'));
  for (let i=0;i<2;++i) {
    const card=(await call("suggest_next_prompt",{suggestion:"直接建议"})).structuredContent;
    assert.equal(card.suggestion,"直接建议");
    assert.ok(card.expiresAt>Date.now());
  }
});

test("deduplicate rewordings, isolate tasks and honor explicit repeat",async t=>{
  const {show,check}=connect(t);
  const a=(await show(1)).structuredContent;
  const b=(await show(1,{task:"report-B"})).structuredContent;
  assert.equal((await show(1,{suggestion:"帮我检查一下导出的筛选条件。"})).structuredContent.status,"duplicate");
  assert.equal(await check(a.ticket),"current");
  const repeat=(await show(1,{repeat:true})).structuredContent;
  assert.equal(await check(repeat.ticket),"current");
  assert.equal(await check(a.ticket),"stale");
  assert.equal(await check(b.ticket),"current");
});

test("retire, replace, cancel before arrival and ignore out-of-order replies",async t=>{
  const {show,check,retire}=connect(t);
  const old=(await show(1)).structuredContent;
  const latest=(await show(2,{suggestion:"核对更新后的列顺序。"})).structuredContent;
  assert.equal(await check(old.ticket),"stale");
  assert.equal(await retire(1),"stale");
  assert.equal((await show(1,{repeat:true})).structuredContent.status,"stale");
  assert.equal(await check(latest.ticket),"current");
  assert.equal(await retire(2),"retired");
  assert.equal(await check(latest.ticket),"stale");
  assert.equal(await retire(3),"retired");
  assert.equal((await show(3,{repeat:true})).structuredContent.status,"stale");
  assert.equal(await check((await show(4)).structuredContent.ticket),"current");
});

test("invalid payloads cannot invalidate an existing suggestion",async t=>{
  const {show,check,call}=connect(t);
  const a=(await show(1)).structuredContent;
  for(const fields of [{task:"test"},{revision:1},{repeat:true},{task:"bad id",revision:2},
      {task:"okay",revision:1.5},{extra:true},{suggestion:" "},{suggestion:"a".repeat(501)}]){
    assert.ok((await call("suggest_next_prompt",{suggestion:"检查",...fields})).isError);
  }
  assert.equal(await check("unknown"),"stale");
  assert.equal(await check(a.ticket),"current");
});
