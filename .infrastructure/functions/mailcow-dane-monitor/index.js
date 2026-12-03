"use strict";

const https = require("node:https");
const net = require("node:net");
const tls = require("node:tls");
const crypto = require("node:crypto");

const HOST = "mail.thonbecker.biz";
const TLSA = `_25._tcp.${HOST}`;
const RESOLVERS = [
  "https://cloudflare-dns.com/dns-query",
  "https://dns.google/resolve",
];

function answer(endpoint, name, type) {
  const url = new URL(endpoint);
  url.searchParams.set("name", name);
  url.searchParams.set("type", type);
  url.searchParams.set("do", "1");
  return new Promise((resolve, reject) => {
    const request = https.get(
      url,
      { headers: { accept: "application/dns-json" } },
      (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
          if (body.length > 65536)
            request.destroy(new Error("DNS response too large"));
        });
        response.on("end", () => {
          try {
            if (response.statusCode !== 200)
              throw new Error("DNS resolver HTTP error");
            const result = JSON.parse(body);
            if (result.AD !== true || ![0, 3].includes(result.Status)) {
              throw new Error(`DNSSEC validation failed for ${name} ${type}`);
            }
            resolve(
              (result.Answer || [])
                .filter(
                  (entry) =>
                    entry.name.toLowerCase().replace(/\.$/, "") === name &&
                    entry.type === { MX: 15, A: 1, AAAA: 28, TLSA: 52 }[type],
                )
                .map((entry) => entry.data),
            );
          } catch (error) {
            reject(error);
          }
        });
        response.on("error", reject);
      },
    );
    request.setTimeout(10000, () => request.destroy(new Error("DNS timeout")));
    request.on("error", reject);
  });
}

function tlsa(records) {
  return records.map((record) => {
    const match = /^3\s+1\s+1\s+(?:\(\s*)?([0-9a-f]{64})(?:\s*\))?$/i.exec(
      record.trim(),
    );
    if (!match) throw new Error("Unsupported or invalid TLSA record");
    return match[1].toLowerCase();
  });
}

function expectedTlsa(value) {
  if (typeof value !== "string") throw new Error("Missing expected TLSA keys");
  const keys = value.split(",");
  if (
    keys.length !== 2 ||
    keys.some((key) => !/^[0-9a-f]{64}$/.test(key)) ||
    new Set(keys).size !== keys.length
  ) {
    throw new Error("Expected TLSA keys must be two distinct SHA-256 digests");
  }
  return keys;
}

function checkTlsaSet(allowed, expected) {
  const records = new Set(allowed);
  if (
    records.size !== expected.length ||
    expected.some((key) => !records.has(key))
  ) {
    throw new Error(
      "TLSA key set differs from the expected active and recovery keys",
    );
  }
}

function smtp(address, servername, allowed, port = 587) {
  return new Promise((resolve, reject) => {
    let socket;
    let buffer = "";
    let phase = "greeting";
    let finished = false;
    const finish = (error) => {
      if (finished) return;
      finished = true;
      if (socket) socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket = net.connect({ host: address, port });
    socket.setTimeout(15000, () => finish(new Error("SMTP timeout")));
    socket.on("error", finish);
    socket.on("close", () =>
      finish(new Error("SMTP closed before verification")),
    );
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 32768)
        return finish(new Error("SMTP response too large"));
      for (;;) {
        const end = buffer.indexOf("\r\n");
        if (end < 0) return;
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (!/^\d{3}[ -]/.test(line))
          return finish(new Error("Invalid SMTP response"));
        if (line[3] === "-") continue;
        if (phase === "greeting" && line.startsWith("220 ")) {
          phase = "ehlo";
          socket.write("EHLO monitor.thonbecker.biz\r\n");
        } else if (phase === "ehlo" && line.startsWith("250 ")) {
          phase = "starttls";
          socket.write("STARTTLS\r\n");
        } else if (phase === "starttls" && line.startsWith("220 ")) {
          socket.removeAllListeners("data");
          const secure = tls.connect(
            {
              socket,
              ...(servername ? { servername: HOST } : {}),
              rejectUnauthorized: true,
              checkServerIdentity: (_, cert) =>
                tls.checkServerIdentity(HOST, cert),
            },
            () => {
              try {
                const cert = new crypto.X509Certificate(
                  secure.getPeerCertificate().raw,
                );
                if (Date.parse(cert.validTo) - Date.now() < 21 * 86400 * 1000) {
                  throw new Error("SMTP certificate expires within 21 days");
                }
                const digest = crypto
                  .createHash("sha256")
                  .update(
                    cert.publicKey.export({ format: "der", type: "spki" }),
                  )
                  .digest("hex");
                if (allowed.length && !allowed.includes(digest))
                  throw new Error("SMTP TLSA mismatch");
                socket = secure;
                finish();
              } catch (error) {
                finish(error);
              }
            },
          );
          socket = secure;
          secure.setTimeout(15000, () => finish(new Error("TLS timeout")));
          secure.on("error", finish);
          return;
        } else return finish(new Error(`Unexpected SMTP response in ${phase}`));
      }
    });
  });
}

async function probe(expectTlsa, expectedKeys) {
  for (const resolver of RESOLVERS) {
    const [mx, v4, v6, records] = await Promise.all([
      answer(resolver, "thonbecker.biz", "MX"),
      answer(resolver, HOST, "A"),
      answer(resolver, HOST, "AAAA"),
      answer(resolver, TLSA, "TLSA"),
    ]);
    if (mx.length !== 1 || !/^\d+\s+mail\.thonbecker\.biz\.?$/i.test(mx[0])) {
      throw new Error("Unexpected MX record");
    }
    const ips = [...v4, ...v6];
    if (!ips.length || ips.some((ip) => !net.isIP(ip)))
      throw new Error("Invalid SMTP address");
    const allowed = tlsa(records);
    if (expectTlsa !== allowed.length > 0)
      throw new Error("Unexpected TLSA presence");
    if (expectTlsa) checkTlsaSet(allowed, expectedKeys);
    for (const ip of ips) {
      await smtp(ip, true, allowed);
      await smtp(ip, false, allowed);
    }
  }
}

exports.handler = async () => {
  const configured = process.env.EXPECT_TLSA;
  if (configured !== "true" && configured !== "false")
    throw new Error("Invalid EXPECT_TLSA");
  const keys =
    configured === "true" ? expectedTlsa(process.env.EXPECTED_TLSA_KEYS) : [];
  await probe(configured === "true", keys);
  console.log("Mailcow DNSSEC and SMTP checks passed");
};
exports._test = { answer, tlsa, expectedTlsa, checkTlsaSet, smtp, probe };
