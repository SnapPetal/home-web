"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const net = require("node:net");
const tls = require("node:tls");
const { spawn, execFileSync } = require("node:child_process");
const { _test } = require("./index");

test("TLSA parsing accepts both resolver formats and rejects unsupported records", () => {
  const digest = "aB".repeat(32);
  assert.deepEqual(_test.tlsa([`3 1 1 ${digest}`, `3 1 1 ( ${digest} )`]), [
    digest.toLowerCase(),
    digest.toLowerCase(),
  ]);
  for (const invalid of [
    "2 1 1 " + digest,
    "3 1 1 1234",
    "3 1 1 " + "z".repeat(64),
  ]) {
    assert.throws(() => _test.tlsa([invalid]));
  }
});

test("monitor requires both configured TLSA keys and rejects unexpected associations", () => {
  const old = "a".repeat(64);
  const successor = "b".repeat(64);
  const expected = _test.expectedTlsa(`${old},${successor}`);
  assert.doesNotThrow(() => _test.checkTlsaSet([successor, old], expected));
  for (const records of [
    [],
    [old],
    [successor],
    [old, successor, "c".repeat(64)],
  ]) {
    assert.throws(() => _test.checkTlsaSet(records, expected));
  }
  for (const invalid of [
    undefined,
    "",
    old,
    `${old},${old}`,
    `${old},bad`,
    `${old.toUpperCase()},${successor}`,
    `${old},${successor},${"c".repeat(64)}`,
  ]) {
    assert.throws(() => _test.expectedTlsa(invalid));
  }
});

test("SMTP verifies SNI, default certificates, and TLSA mismatch", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mailcow-monitor-"));
  const key = path.join(dir, "key.pem");
  const cert = path.join(dir, "cert.pem");
  execFileSync(
    "openssl",
    [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "30",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=mail.thonbecker.biz",
      "-addext",
      "subjectAltName=DNS:mail.thonbecker.biz",
    ],
    { stdio: "ignore" },
  );
  const context = tls.createSecureContext({
    key: fs.readFileSync(key),
    cert: fs.readFileSync(cert),
  });
  const server = net.createServer((socket) => {
    socket.write("220 test ESMTP\r\n");
    let buffer = "";
    socket.on("data", function receive(data) {
      buffer += data.toString();
      if (!buffer.includes("\r\n")) return;
      const command = buffer.trim();
      buffer = "";
      if (command.startsWith("EHLO"))
        socket.write("250-test\r\n250 STARTTLS\r\n");
      else if (command === "STARTTLS") {
        socket.removeListener("data", receive);
        socket.write("220 ready\r\n", () => {
          const secure = new tls.TLSSocket(socket, {
            isServer: true,
            secureContext: context,
          });
          secure.on("error", () => {});
          secure.resume();
        });
      } else socket.destroy();
    });
  });
  try {
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = server.address().port;
    const code = `
      const { _test } = require(${JSON.stringify(path.join(__dirname, "index.js"))});
      (async () => {
        await _test.smtp("127.0.0.1", true, [], ${port});
        await _test.smtp("127.0.0.1", false, [], ${port});
        try { await _test.smtp("127.0.0.1", true, ["0".repeat(64)], ${port}); }
        catch (error) { if (error.message.includes("TLSA mismatch")) return; throw error; }
        throw new Error("TLSA mismatch was accepted");
      })().catch(error => { console.error(error); process.exitCode = 1; });`;
    const child = spawn(process.execPath, ["-e", code], {
      env: { ...process.env, NODE_EXTRA_CA_CERTS: cert },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let errors = "";
    child.stderr.on("data", (chunk) => {
      errors += chunk;
    });
    const exit = await new Promise((resolve) => child.on("close", resolve));
    assert.equal(exit, 0, errors);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
