import { createPrivateKey, createPublicKey } from 'node:crypto';
import { calculateJwkThumbprint, SignJWT } from 'jose';
import mongoose from 'mongoose';
import { localChallengeDrafts } from '../src/challenges/trusted-drafts.mjs';
import { resolveDockerImage } from '../src/evaluator/docker-evaluator.ts';
import { ChallengeCatalog } from '../src/challenges/catalog.ts';
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawn, execFileSync } from "node:child_process";
import { setTimeout as wait } from "node:timers/promises";
import { MongoMemoryReplSet } from "mongodb-memory-server-core";
import { chromium } from "../../devcraft-auth-backend/node_modules/playwright-core/index.mjs";
import { createServer } from "node:net";

async function port() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const value = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return value;
}
test(
  "central account signup, curator publication, Docker playthrough and published catalog",
  { timeout: 180000 },
  async (t) => {
    const temp = mkdtempSync(join(tmpdir(), "devcraft-test-"));
    const children = [];
    let browser, db;
    t.after(async () => {
      await browser?.close();
      for (const child of children) child.kill();
      await db?.stop();
      rmSync(temp, { recursive: true, force: true });
    });
    const arena = resolve("../devcraft-debug-arena-backend"),
      frontend = resolve("../devcraft");
    const cached = join(
      arena,
      ".npm-cache/mongodb-binaries/mongod-x64-win32-7.0.24.exe",
    );
    const systemBinary =
      process.env.MONGOMS_SYSTEM_BINARY ||
      (existsSync(cached) ? cached : undefined);
    db = await MongoMemoryReplSet.create({
      binary: { version: "7.0.24", systemBinary },
      replSet: { count: 1 },
    });
    const openssl =
      process.env.OPENSSL ||
      (process.platform === "win32"
        ? "C:/Program Files/Git/usr/bin/openssl.exe"
        : "openssl");
    const key = join(temp, "tls.key"),
      cert = join(temp, "cert.pem"),
      sign = join(temp, "sign.pem");
    execFileSync(
      openssl,
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        cert,
      ],
      { stdio: "ignore" },
    );
    execFileSync(openssl, ["genpkey", "-algorithm", "RSA", "-out", sign], {
      stdio: "ignore",
    });
    const authPort = await port(),
      webPort = await port(),
      arenaPort = await port();
    const origin = "http://localhost:" + webPort,
      issuer = "https://localhost:" + authPort,
      arenaUrl = "http://localhost:" + arenaPort;
    function start(args, env, cwd = temp) {
      const child = spawn(process.execPath, args, {
        cwd,
        windowsHide: true,
        env: {
          ...process.env,
          NODE_ENV: "test",
          NODE_EXTRA_CA_CERTS: cert,
          ...env,
        },
        stdio: "ignore",
      });
      children.push(child);
    }
    const image = await resolveDockerImage("devcraft-arena-evaluator:local");
    const config = { AUTH_ISSUER: issuer, AUTH_AUDIENCE: "devcraft-arena" };
    start([resolve("../devcraft-auth-backend/dist/server.js")], {
      ...config,
      PORT: authPort,
      MONGODB_URI: db.getUri("devcraft_auth_test"),
      FRONTEND_ORIGIN: origin,
      TLS_KEY_FILE: key,
      TLS_CERT_FILE: cert,
      JWT_PRIVATE_KEY_FILE: sign,
    });
    start([join(arena, "dist/server.js")], {
      ...config,
      PORT: arenaPort,
      EVALUATOR_IMAGE: image, EVALUATOR_MODE: "docker", CERTIFICATION_URL: "", AUTH_CURATOR_ROLES: "curator",
      MONGO_URI: db.getUri("devcraft_debug_arena"),
      FRONTEND_URL: origin,
      AUTH_JWKS_URL: issuer + "/.well-known/jwks.json",
      AUTH_ALGORITHMS: "RS256",
      AUTH_ROLES_CLAIM: "roles",
      AUTH_SCOPES_CLAIM: "scope",
      AUTH_LEARNER_ROLES: "student",
      AUTH_LEARNER_SCOPES: "arena:play",
    });
    start(
      [
        join(frontend, "node_modules/vite/bin/vite.js"),
        "--port",
        String(webPort),
        "--strictPort",
      ],
      { VITE_ARENA_DRAFT_PREVIEW: "false", CENTRAL_AUTH_URL: issuer, VITE_ARENA_API_URL: arenaUrl },
      frontend,
    );
    for (const url of [
      origin,
      arenaUrl + "/api/auth/me",
      origin + "/api/auth/me",
    ]) {
      let ready = false;
      for (let i = 0; i < 150; i++) {
        try {
          const r = await fetch(url);
          if (r.ok || r.status === 401) {
            ready = true;
            break;
          }
        } catch {}
        await wait(200);
      }
      assert.ok(ready, "service startup " + url);
    }
    browser = await chromium.launch({
      channel: process.env.TEST_BROWSER_CHANNEL || "msedge",
      headless: true,
    });
    const page = await browser.newPage();
    await page.goto(origin + "/arena");
    await page.waitForURL("**/login?**");
    await page.goto(origin + "/signup?redirect=%2Farena");
    const email = "Student@example.test",
      password = "disposable-test-password";
    const inputs = page.locator("form input");
    for (const [index, value] of [
      "Test",
      "Student",
      "123456789",
      email,
      password,
      password,
    ].entries())
      await inputs.nth(index).fill(value);
    await page.locator("button[type=submit]").click();
    await page.waitForURL("**/arena");
    const token = await page.evaluate(() =>
      sessionStorage.getItem("devcraft_access_token"),
    );
    assert.ok(token);
    const keyObject = createPrivateKey(readFileSync(sign));
    const kid = await calculateJwkThumbprint(createPublicKey(keyObject).export({ format: 'jwk' }));
    const curatorToken = await new SignJWT({ roles: ['curator'] })
      .setProtectedHeader({ alg: 'RS256', kid }).setSubject('disposable-curator')
      .setIssuer(issuer).setAudience(config.AUTH_AUDIENCE).setIssuedAt().setExpirationTime('5m').sign(keyObject);
    const drafts = localChallengeDrafts();
    async function api(path, body, credential = token, expectedStatus = 201, method = 'POST') {
      const res = await fetch(arenaUrl + path, { method,
        headers: { Authorization: 'Bearer ' + credential, 'Content-Type': 'application/json' },
        body: JSON.stringify(body) });
      assert.equal(res.status, expectedStatus, path);
      return res.json();
    }
    const connection = await mongoose.createConnection(db.getUri('devcraft_debug_arena')).asPromise();
    try {
      const catalog = new ChallengeCatalog(connection);
      for (const [index, draft] of drafts.entries()) {
        const { slug, content, suite, displayOrder } = draft;
        const rev = await catalog.createLocalDraft({ slug, content, displayOrder }, suite);
        const revisionPath = '/api/v1/admin/arena/revisions/' + rev.id;
        const pinned = await api(revisionPath, { draftVersion: rev.draftVersion, content: { runtimeDigest: image } },
          curatorToken, 200, 'PATCH');
        assert.equal(pinned.id, rev.id);
        const publish = revisionPath + '/publish';
        const versions = { draftVersion: pinned.draftVersion, catalogVersion: rev.catalogVersion };
        if (index === 0) await api(publish, versions, token, 403);
        await api(publish, versions, curatorToken, 200);
        if (index === 0) {
          const session = await api('/api/v1/arena/sessions', { slug });
          const submit = '/api/v1/arena/sessions/' + session.id + '/attempts';
          const wrong = await api(submit, { files: content.starterFiles.filter(f => content.editablePaths.includes(f.path)) });
          assert.equal(wrong.session.livesRemaining, 2);
          const win = await api(submit, { files: draft.referenceFiles });
          assert.equal(win.session.status, 'completed');
          assert.equal(win.xpAward.amount, content.baseXP + win.attempt.receiptRemainingSeconds * 2 + 100);
        }
      }
      await page.reload();
      const available = page.getByRole('region', { name: 'Available Challenges' });
      await available.getByText('9 published', { exact: true }).waitFor();
      for (const draft of drafts) await available.getByText(draft.content.title, { exact: true }).waitFor();
      assert.equal(await page.getByRole('heading', { name: 'Draft preview' }).count(), 0);
    } finally {
      await connection.close();
    }

    await page.getByRole("button", { name: "Account menu" }).click();
    await page.getByText("Sign Out", { exact: true }).click();
    await page.waitForURL("**/login");
    await page.goto(origin + "/dashboard");
    await page.waitForURL("**/login?**");
    await page.locator("#login-email").fill(email);
    await page.locator("#login-password").fill(password);
    await page.locator("button[type=submit]").click();
    await page.waitForURL("**/dashboard");
  },
);
