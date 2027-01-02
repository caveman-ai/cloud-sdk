/**
 * Real HTTP round-trip tests for the TS SDK shared-context surface.
 */
import assert from "node:assert/strict";
import { createServer } from "node:http";
import test from "node:test";

import { Cave } from "../dist/index.js";

test("sharedContext.put and get round-trip UTF-8 content over real HTTP with auth header", async (t) => {
  const store = new Map();
  const seen = [];

  const server = createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: raw ? JSON.parse(raw) : undefined });
      if (req.method === "POST" && req.url === "/sdk/v1/shared-context") {
        const body = JSON.parse(raw);
        store.set(body.session_key, body.content);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ session_key: body.session_key, bytes: Buffer.byteLength(body.content), stored: true }));
        return;
      }
      if (req.method === "GET" && req.url?.startsWith("/sdk/v1/shared-context/")) {
        const key = decodeURIComponent(req.url.slice("/sdk/v1/shared-context/".length));
        const content = store.get(key);
        if (content === undefined) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { code: "not_found", message: "missing" } }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ session_key: key, content }));
        return;
      }
      res.writeHead(404).end();
    });
  });

  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();

  const cave = new Cave({ apiKey: "cave_live_test", baseURL: `http://127.0.0.1:${port}`, agent: "a" });
  const payload = "héllo 🦴 multi-byte";
  const putRes = await cave.sharedContext.put("h1", payload);
  assert.equal(putRes.stored, true);
  assert.equal(putRes.bytes, Buffer.byteLength(payload));

  const getRes = await cave.sharedContext.get("h1");
  assert.equal(getRes.content, payload);

  assert.equal(seen.length, 2);
  assert.equal(seen[0].method, "POST");
  assert.equal(seen[0].auth, "Bearer cave_live_test");
  assert.deepEqual(seen[0].body, { session_key: "h1", content: payload });
  assert.equal(seen[1].method, "GET");
  assert.equal(seen[1].url, "/sdk/v1/shared-context/h1");
});
