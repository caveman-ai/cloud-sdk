import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const cvmBin = resolve(root, "bin", "cvm.mjs");
const read = (p) => readFileSync(join(root, p), "utf8");

function runCvmAsync(args, env) {
  return new Promise((resolveDone, reject) => {
    const child = spawn(process.execPath, [cvmBin, ...args], {
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d.toString(); });
    child.stderr.on("data", (d) => { stderr += d.toString(); });
    child.on("error", reject);
    child.on("close", (code) => resolveDone({ status: code, stdout, stderr }));
  });
}

test("cvm CLI exposes signup, verify, run-box, and sandbox auto-bootstrap", () => {
  const cvm = read("bin/cvm.mjs");
  assert.match(cvm, /signupCmd/);
  assert.match(cvm, /verifyCmd/);
  assert.match(cvm, /runBoxCmd/);
  assert.match(cvm, /bootstrapPersonalKey/);
  assert.match(cvm, /code-key/);

  const p27 = read("bin/platform2027.mjs");
  assert.match(p27, /export async function signupCmd/);
  assert.match(p27, /export async function verifyCmd/);
  assert.match(p27, /export async function runBoxCmd/);
  assert.match(p27, /\/api\/v1\/agent\/sign-up/);
  assert.match(p27, /\/api\/v1\/agent\/verify/);
  assert.match(p27, /\/api\/v1\/code\/computers\/run/);
  assert.match(p27, /mode:\s*0o600/);
  assert.match(p27, /redirect:\s*'error'/);

  const sandbox = read("bin/sandbox.mjs");
  assert.match(sandbox, /cvm key quick/);
  assert.doesNotMatch(sandbox, /open the console on the web and paste/i);
});

test("cvm signup saves origin-bound 0600 key, quotes run-box args, refuses cross-origin/http, and clears on logout", async (t) => {
  const seen = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || "", body });
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/api/v1/agent/sign-up") {
        res.writeHead(201);
        res.end(JSON.stringify({
          organization_id: "org_1",
          project_id: "00000000-0000-4000-8000-0000000000a1",
          api_key: "cave_live_test_signup_key_1234567890",
          status: "pending_verification",
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/agent/verify") {
        res.writeHead(200);
        res.end(JSON.stringify({ verified: true, status: "verified", organization_id: "org_1" }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/code/computers/run") {
        res.writeHead(200);
        res.end(JSON.stringify({
          sandbox_id: "11111111-1111-4111-8111-111111111111",
          created: true,
          kept_alive: false,
          state: "deleted",
          exit_code: 0,
          stdout: "42\n",
          stderr: "",
          boot_ms: 210,
          duration_ms: 340,
        }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: { code: "cave_not_found", message: "not found" } }));
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => server.close());
  const { port } = server.address();
  const baseURL = `http://127.0.0.1:${port}`;

  const home = mkdtempSync(join(tmpdir(), "cvm-agent-signup-"));
  const cavemanHome = join(home, ".caveman");
  const env = { ...process.env, HOME: home, USERPROFILE: home, CAVEMAN_HOME: cavemanHome, CAVE_API_URL: baseURL, CAVE_NO_KEYCHAIN: "1" };
  delete env.CAVE_TOKEN;

  const r1 = await runCvmAsync(["signup", "--email", "dev@example.com", "--agent", "ci-bot", "--accept-terms"], env);
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.api_key, "cave_live_test_signup_key_1234567890");
  const keyFile = join(cavemanHome, "code-key");
  const saved = JSON.parse(readFileSync(keyFile, "utf8"));
  assert.equal(saved.origin, baseURL);
  assert.equal(saved.key, "cave_live_test_signup_key_1234567890");
  if (process.platform !== "win32") {
    assert.equal(statSync(keyFile).mode & 0o777, 0o600);
  }

  const r2 = await runCvmAsync(["verify", "482913"], env);
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  assert.equal(JSON.parse(r2.stdout).verified, true);
  assert.equal(seen[1].auth, "Bearer cave_live_test_signup_key_1234567890");
  assert.equal(seen[1].body.otp_code, "482913");

  // Multi-token positional command must preserve POSIX quoting for /bin/sh -c.
  const r3 = await runCvmAsync(["run-box", "--network", "none", "--", "python3", "-c", "print(sum(range(100)))"], env);
  assert.equal(r3.status, 0, r3.stdout + r3.stderr);
  const out3 = JSON.parse(r3.stdout);
  assert.equal(out3.exit_code, 0);
  assert.equal(out3.stdout, "42\n");
  assert.equal(seen[2].auth, "Bearer cave_live_test_signup_key_1234567890");
  assert.equal(seen[2].body.network, "none");
  assert.equal(seen[2].body.cmd, "'python3' '-c' 'print(sum(range(100)))'");

  // Cross-origin replay must refuse to send the saved key to another API origin.
  const cross = await runCvmAsync(["verify", "482913"], { ...env, CAVE_API_URL: "https://other.example" });
  assert.equal(cross.status, 3);
  assert.match(cross.stdout, /cave_auth_required/);

  // Non-loopback cleartext HTTP must be rejected before any request leaves the process.
  const cleartext = await runCvmAsync(["signup", "--accept-terms", "--instance", "http://evil.example"], env);
  assert.equal(cleartext.status, 2);
  assert.match(cleartext.stdout, /cave_endpoint_invalid/);

  // Logout must remove the cached code-key file.
  const logoutRes = await runCvmAsync(["logout"], env);
  assert.equal(logoutRes.status, 0, logoutRes.stdout + logoutRes.stderr);
  assert.equal(existsSync(keyFile), false);
});

test("cvm signup saves baseURL, cvm verify supports --instance and prefers new code-key over prior login, context falls back to code-key, and keychain avoids argv secret", async (t) => {
  const cvmSrc = read("bin/cvm.mjs");
  assert.doesNotMatch(cvmSrc, /'add-generic-password',[^)]*'-w',\s*secret/);
  assert.match(cvmSrc, /execFileSync\('security',\['-i'\]/);

  const seen = [];
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ method: req.method, url: req.url, auth: req.headers.authorization || "", body });
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/api/v1/agent/sign-up") {
        res.writeHead(201);
        res.end(JSON.stringify({
          organization_id: "org_new",
          project_id: "00000000-0000-4000-8000-0000000000a2",
          api_key: "cave_live_new_signup_key_999999",
          status: "pending_verification",
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/agent/verify") {
        res.writeHead(200);
        res.end(JSON.stringify({ verified: true, organization_id: "org_new" }));
        return;
      }
      if (req.method === "GET" && req.url === "/api/v1/code/apps") {
        res.writeHead(200);
        res.end(JSON.stringify({ apps: [] }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: { code: "cave_not_found", message: "not found" } }));
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  t.after(() => server.close());
  const baseURL = `http://127.0.0.1:${server.address().port}`;

  // 1. Fresh signup with --instance (no CAVE_API_URL in env) persists baseURL and works for verify + apps list.
  const home1 = mkdtempSync(join(tmpdir(), "cvm-signup-inst-"));
  const env1 = { ...process.env, HOME: home1, USERPROFILE: home1, CAVEMAN_HOME: join(home1, ".caveman"), CAVE_NO_KEYCHAIN: "1" };
  delete env1.CAVE_API_URL;
  delete env1.CAVE_TOKEN;

  const s1 = await runCvmAsync(["signup", "--email", "a@example.com", "--accept-terms", "--instance", baseURL], env1);
  assert.equal(s1.status, 0, s1.stdout + s1.stderr);
  const cfg = JSON.parse(readFileSync(join(home1, ".caveman", "cloud.json"), "utf8"));
  assert.equal(cfg.baseURL, baseURL);

  const v1 = await runCvmAsync(["verify", "123456", "--instance", baseURL], env1);
  assert.equal(v1.status, 0, v1.stdout + v1.stderr);
  assert.equal(seen.at(-1).auth, "Bearer cave_live_new_signup_key_999999");

  const apps = await runCvmAsync(["apps", "list"], env1);
  assert.equal(apps.status, 0, apps.stdout + apps.stderr);
  assert.equal(seen.at(-1).auth, "Bearer cave_live_new_signup_key_999999");

  // 2. Prior browser login exists, then user runs `cvm signup` and `cvm verify`: verify must prefer the new code-key!
  const { writeFileSync, mkdirSync } = await import("node:fs");
  const home2 = mkdtempSync(join(tmpdir(), "cvm-signup-prior-"));
  mkdirSync(join(home2, ".caveman"), { recursive: true });
  writeFileSync(join(home2, ".caveman", "cloud.json"), JSON.stringify({ baseURL, tokenStore: "file" }));
  writeFileSync(join(home2, ".caveman", "credentials"), JSON.stringify({ access_token: "old_browser_login_jwt" }));
  const env2 = { ...process.env, HOME: home2, USERPROFILE: home2, CAVEMAN_HOME: join(home2, ".caveman"), CAVE_NO_KEYCHAIN: "1" };
  delete env2.CAVE_API_URL;
  delete env2.CAVE_TOKEN;

  const s2 = await runCvmAsync(["signup", "--email", "b@example.com", "--accept-terms", "--instance", baseURL], env2);
  assert.equal(s2.status, 0, s2.stdout + s2.stderr);
  const v2 = await runCvmAsync(["verify", "654321"], env2);
  assert.equal(v2.status, 0, v2.stdout + v2.stderr);
  assert.equal(seen.at(-1).auth, "Bearer cave_live_new_signup_key_999999");

  // 3. Repeat headless signup overwrites projectId instead of pairing new key with old projectId.
  const server2 = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      seen.push({ server: 2, method: req.method, url: req.url, auth: req.headers.authorization || "", body });
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/api/v1/agent/sign-up") {
        res.writeHead(201);
        res.end(JSON.stringify({
          organization_id: "org_second",
          project_id: "00000000-0000-4000-8000-0000000000a3",
          api_key: "cave_live_second_signup_key_222222",
          status: "pending_verification",
        }));
        return;
      }
      if (req.method === "POST" && req.url === "/api/v1/agent/verify") {
        res.writeHead(200);
        res.end(JSON.stringify({ verified: true, organization_id: "org_second" }));
        return;
      }
      res.writeHead(404);
      res.end(JSON.stringify({ error: { code: "cave_not_found", message: "not found" } }));
    });
  });
  await new Promise((resolveListen) => server2.listen(0, "127.0.0.1", resolveListen));
  t.after(() => server2.close());
  const baseURL2 = `http://127.0.0.1:${server2.address().port}`;

  const sRepeat = await runCvmAsync(["signup", "--email", "c@example.com", "--accept-terms", "--instance", baseURL2], env1);
  assert.equal(sRepeat.status, 0, sRepeat.stdout + sRepeat.stderr);
  const cfgAfterRepeat = JSON.parse(readFileSync(join(home1, ".caveman", "cloud.json"), "utf8"));
  assert.equal(cfgAfterRepeat.baseURL, baseURL2);
  assert.equal(cfgAfterRepeat.projectId, "00000000-0000-4000-8000-0000000000a3", "repeat signup must update projectId to the new signup's project");

  // 4. Legacy browser login in ~/.caveman-cloud/config.json (and legacy inline token in cloud.json)
  // must NOT be hidden or rebound across instances by headless signup.
  const homeLegacy = mkdtempSync(join(tmpdir(), "cvm-signup-legacy-"));
  mkdirSync(join(homeLegacy, ".caveman-cloud"), { recursive: true });
  writeFileSync(join(homeLegacy, ".caveman-cloud", "config.json"), JSON.stringify({ baseURL, token: "legacy_inline_browser_token" }));
  const envLegacy = { ...process.env, HOME: homeLegacy, USERPROFILE: homeLegacy, CAVEMAN_HOME: join(homeLegacy, ".caveman"), CAVE_NO_KEYCHAIN: "1" };
  delete envLegacy.CAVE_API_URL;
  delete envLegacy.CAVE_TOKEN;

  const sLegacy = await runCvmAsync(["signup", "--email", "d@example.com", "--accept-terms", "--instance", baseURL2], envLegacy);
  assert.equal(sLegacy.status, 0, sLegacy.stdout + sLegacy.stderr);
  assert.equal(existsSync(join(homeLegacy, ".caveman", "cloud.json")), false, "signup must not shadow legacy ~/.caveman-cloud/config.json login");
  const legacyCfg = JSON.parse(readFileSync(join(homeLegacy, ".caveman-cloud", "config.json"), "utf8"));
  assert.equal(legacyCfg.baseURL, baseURL);
  assert.equal(legacyCfg.token, "legacy_inline_browser_token");

  // 5. verifyCmd with CAVE_TOKEN set and no --instance/CAVE_API_URL must NOT send CAVE_TOKEN to cached key's different instance.
  const seenBefore = seen.length;
  const vEnvToken = await runCvmAsync(["verify", "999999"], { ...envLegacy, CAVE_TOKEN: "cave_live_explicit_env_secret" });
  assert.equal(vEnvToken.status, 0, vEnvToken.stdout + vEnvToken.stderr);
  const sentForEnvToken = seen.slice(seenBefore);
  assert.equal(sentForEnvToken.length, 1);
  assert.equal(sentForEnvToken[0].server, undefined, "CAVE_TOKEN must go to saved login baseURL (server 1), never cached code-key server 2");
  assert.equal(sentForEnvToken[0].auth, "Bearer cave_live_explicit_env_secret");
});
