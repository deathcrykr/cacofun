// Run: node --test workers/resend-contact-proxy.test.mjs
// Fetch is always mocked: no real network or emails.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import test from "node:test";

const source = await readFile(new URL("./resend-contact-proxy.js", import.meta.url), "utf8");
const env = { RESEND_API_KEY: "[REDACTED_SECRET]" };
const valid = { name: "Visitor", email: "visitor@example.com", message: "Hello" };

function worker(mock = async () => { throw new Error("Unexpected outbound request"); }) {
  return vm.runInNewContext(source.replace("export default", "globalThis.worker ="), { URL, Response, fetch: mock });
}
function request(body = valid, origin = "https://caco.kr", method = "POST") {
  return new Request("https://worker.test/", {
    method,
    headers: { ...(origin ? { Origin: origin } : {}), "Content-Type": "application/json" },
    ...(method === "POST" ? { body: typeof body === "string" ? body : JSON.stringify(body) } : {})
  });
}

test("CORS for current, legacy and local origins", async () => {
  for (const origin of ["https://caco.kr", "https://www.caco.kr", "https://caco.fun", "https://www.caco.fun", "http://localhost:3000", "http://127.0.0.1:8080"]) {
    const r = await worker().fetch(request(valid, origin, "OPTIONS"), {});
    assert.equal(r.status, 204);
    assert.equal(r.headers.get("Access-Control-Allow-Origin"), origin);
    assert.equal(r.headers.get("Vary"), "Origin");
    assert.equal(r.headers.get("Access-Control-Allow-Methods"), "POST, OPTIONS");
    assert.equal(r.headers.get("Access-Control-Allow-Headers"), "Content-Type");
  }
});

test("unlisted or absent origin falls back to caco.kr", async () => {
  for (const origin of ["https://example.com", "https://caco.kr.example.com", "null", ""]) {
    const r = await worker().fetch(request(valid, origin, "OPTIONS"), {});
    assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://caco.kr");
    assert.equal(r.headers.get("Vary"), "Origin");
  }
});

test("missing secret and invalid method fail without sending", async () => {
  assert.equal((await worker().fetch(request(), {})).status, 500);
  assert.equal((await worker().fetch(request(valid, "https://caco.kr", "GET"), env)).status, 405);
});

test("invalid JSON, missing fields, email and size validation", async () => {
  for (const body of ["{", {}, { ...valid, name: " " }, { ...valid, email: "invalid" }, { ...valid, message: "" }, { ...valid, name: "a".repeat(121) }, { ...valid, email: "a".repeat(170) + "@example.com" }, { ...valid, message: "a".repeat(5001) }]) {
    const r = await worker().fetch(request(body), env);
    assert.equal(r.status, 400);
    assert.equal(r.headers.get("Access-Control-Allow-Origin"), "https://caco.kr");
    assert.equal(r.headers.get("Vary"), "Origin");
  }
});

test("fixed sender/recipient, visitor reply-to and HTML escaping", async () => {
  const calls = [];
  const w = worker(async (url, options) => {
    calls.push({ url, options });
    return new Response(JSON.stringify({ id: "mock-id" }), { status: 200 });
  });
  const body = { name: '  <Visitor & "friend">  ', email: " visitor@example.com ", message: "  <b>Hello</b> & 'bye'\nNext  " };
  const r = await w.fetch(request(body), env);
  assert.equal(r.status, 200);
  assert.deepEqual(await r.json(), { ok: true, id: "mock-id" });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.resend.com/emails");
  assert.equal(calls[0].options.method, "POST");
  assert.equal(calls[0].options.headers.Authorization, "Bearer " + env.RESEND_API_KEY);
  const payload = JSON.parse(calls[0].options.body);
  assert.equal(payload.from, "CACO Contact <contact@caco.kr>");
  assert.deepEqual(payload.to, ["travis@caco.kr"]);
  assert.equal(payload.reply_to, "visitor@example.com");
  assert.equal(payload.subject, '[CACO Contact] <Visitor & "friend">');
  assert.ok(payload.html.includes("&lt;Visitor &amp; &quot;friend&quot;&gt;"));
  assert.ok(payload.html.includes("&lt;b&gt;Hello&lt;/b&gt; &amp; &#39;bye&#39;<br>Next"));
  assert.ok(!payload.html.includes("<b>Hello</b>"));
  assert.ok(payload.text.includes("<b>Hello</b> & 'bye'\nNext"));
});

test("upstream rejection and transport failure", async () => {
  const rejected = worker(async () => new Response(JSON.stringify({ message: "Mock rejected" }), { status: 422 }));
  const r = await rejected.fetch(request(), env);
  assert.equal(r.status, 422);
  assert.equal((await r.json()).error, "Mock rejected");
  assert.equal((await worker().fetch(request(), env)).status, 500);
});
