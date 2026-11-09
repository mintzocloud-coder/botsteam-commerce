// @botsteam-commerce/api — multipart parser unit tests (DB-free).
//
// The parser is pure: Buffer + content-type in, { fields, files }
// out. Run with plain `node --test src/multipart.test.mjs` — no
// TEST_DATABASE_URL needed.
import test from "node:test";
import assert from "node:assert/strict";
import { parseMultipart } from "./multipart.mjs";

const BOUNDARY = "----voice-test-boundary-1234";

function buildMultipart(parts) {
  const chunks = [];
  for (const part of parts) {
    chunks.push(Buffer.from(`--${BOUNDARY}\r\n`, "utf8"));
    chunks.push(Buffer.from(part.headers, "utf8"));
    chunks.push(Buffer.from("\r\n\r\n", "utf8"));
    chunks.push(Buffer.isBuffer(part.body) ? part.body : Buffer.from(part.body, "utf8"));
    chunks.push(Buffer.from("\r\n", "utf8"));
  }
  chunks.push(Buffer.from(`--${BOUNDARY}--\r\n`, "utf8"));
  return Buffer.concat(chunks);
}

const CONTENT_TYPE = `multipart/form-data; boundary=${BOUNDARY}`;

test("multipart: one file part plus a text field parses, binary bytes survive", () => {
  const audio = Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x00, 0xff, 0x80, 0x01]); // webm-ish binary, incl. 0x00
  const body = buildMultipart([
    {
      headers: 'Content-Disposition: form-data; name="audio"; filename="note.webm"\r\nContent-Type: audio/webm',
      body: audio,
    },
    {
      headers: 'Content-Disposition: form-data; name="language"',
      body: "hi",
    },
  ]);
  const { fields, files } = parseMultipart(body, CONTENT_TYPE);
  assert.deepEqual(fields, { language: "hi" });
  assert.equal(files.length, 1);
  assert.equal(files[0].field, "audio");
  assert.equal(files[0].filename, "note.webm");
  assert.equal(files[0].contentType, "audio/webm");
  assert.deepEqual(files[0].bytes, audio, "binary content is byte-identical, never decoded as text");
});

test("multipart: quoted boundary, missing content-type defaults to octet-stream, multiple files kept", () => {
  const body = buildMultipart([
    {
      headers: 'Content-Disposition: form-data; name="a"; filename="a.wav"',
      body: "RIFF....",
    },
    {
      headers: 'Content-Disposition: form-data; name="b"; filename="b.ogg"\r\nContent-Type: audio/ogg',
      body: "OggS....",
    },
  ]);
  const { files } = parseMultipart(body, `multipart/form-data; boundary="${BOUNDARY}"`);
  assert.equal(files.length, 2);
  assert.equal(files[0].contentType, "application/octet-stream");
  assert.equal(files[1].contentType, "audio/ogg");
  assert.equal(files[1].bytes.toString("utf8"), "OggS....");
});

test("multipart: no boundary, no parts, and malformed parts throw named errors", () => {
  assert.throws(
    () => parseMultipart(Buffer.from("x"), "multipart/form-data"),
    (err) => err.code === "multipart_no_boundary",
  );
  assert.throws(
    () => parseMultipart(Buffer.from("no boundaries here"), CONTENT_TYPE),
    (err) => err.code === "multipart_no_parts",
  );
  const bad = Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\n`, "utf8"),
    Buffer.from("Content-Disposition: form-data; name=\"audio\"\r\n", "utf8"), // no blank line: no header/body split
    Buffer.from(`--${BOUNDARY}--\r\n`, "utf8"),
  ]);
  assert.throws(
    () => parseMultipart(bad, CONTENT_TYPE),
    (err) => err.code === "multipart_malformed",
  );
  const noDisp = Buffer.concat([
    Buffer.from(`--${BOUNDARY}\r\n`, "utf8"),
    Buffer.from("Content-Type: audio/webm\r\n\r\nabc\r\n", "utf8"),
    Buffer.from(`--${BOUNDARY}--\r\n`, "utf8"),
  ]);
  assert.throws(
    () => parseMultipart(noDisp, CONTENT_TYPE),
    (err) => err.code === "multipart_malformed",
  );
});

test("multipart: a body with only text fields yields zero files", () => {
  const body = buildMultipart([
    { headers: 'Content-Disposition: form-data; name="language"', body: "en" },
  ]);
  const { fields, files } = parseMultipart(body, CONTENT_TYPE);
  assert.deepEqual(fields, { language: "en" });
  assert.deepEqual(files, []);
});
