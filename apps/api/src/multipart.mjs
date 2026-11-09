// @botsteam-commerce/api — minimal multipart/form-data parser.
//
// No dependency: the body is scanned as a Buffer, so binary file
// content is never decoded as text. The caller owns the size cap
// (the router rejects an over-cap upload before parsing); this
// module only splits parts. Adapted from the storefront's
// readMultipartUpload (apps/storefront/src/server.mjs), which is
// not importable from here — same boundary/delimiter logic, but
// returning EVERY file part (not just one) so the caller can pick
// the audio part by field name.
//
// Throws Error with .code:
//   multipart_no_boundary — no boundary in the content type
//   multipart_no_parts    — the body holds no boundary at all
//   multipart_malformed   — a part has no header/body split or no
//                           Content-Disposition
// The caller maps those to a 400; the parser itself never decides
// an HTTP status.

export function parseMultipart(buffer, contentType) {
  const type = typeof contentType === "string" ? contentType : "";
  const boundaryMatch = /boundary=(?:"([^"]+)"|([^;]+))/.exec(type);
  if (!boundaryMatch) {
    const err = new Error("multipart upload without a boundary");
    err.code = "multipart_no_boundary";
    throw err;
  }
  const boundary = (boundaryMatch[1] ?? boundaryMatch[2]).trim();
  const body = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer);
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const fields = {};
  const files = [];
  const first = body.indexOf(Buffer.from(`--${boundary}`));
  if (first === -1) {
    const err = new Error("multipart upload has no parts");
    err.code = "multipart_no_parts";
    throw err;
  }
  let cursor = first + 2 + boundary.length;
  for (;;) {
    if (body[cursor] === 45 && body[cursor + 1] === 45) break; // closing boundary
    if (body[cursor] === 13 && body[cursor + 1] === 10) cursor += 2;
    const next = body.indexOf(delimiter, cursor);
    const partEnd = next === -1 ? body.length : next;
    const part = body.subarray(cursor, partEnd);
    const headerEnd = part.indexOf(Buffer.from("\r\n\r\n"));
    if (headerEnd === -1) {
      const err = new Error("malformed multipart part");
      err.code = "multipart_malformed";
      throw err;
    }
    const headers = part.subarray(0, headerEnd).toString("utf8");
    const content = part.subarray(headerEnd + 4);
    const disp = /Content-Disposition:\s*form-data;\s*name="([^"]+)"(?:;\s*filename="([^"]*)")?/.exec(headers);
    if (!disp) {
      const err = new Error("multipart part without a disposition");
      err.code = "multipart_malformed";
      throw err;
    }
    const typeMatch = /Content-Type:\s*([^\r\n]+)/i.exec(headers);
    if (disp[2] !== undefined) {
      files.push({
        field: disp[1],
        filename: disp[2],
        contentType: (typeMatch?.[1] ?? "application/octet-stream").trim(),
        bytes: Buffer.from(content),
      });
    } else {
      fields[disp[1]] = content.toString("utf8");
    }
    if (next === -1) break;
    cursor = next + delimiter.length;
    if (body[cursor] === 45 && body[cursor + 1] === 45) break;
  }
  return { fields, files };
}
