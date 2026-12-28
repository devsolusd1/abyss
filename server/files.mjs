// A coin's image and metadata on IPFS: /api/launch-files stores them as the coin launches, /ipfs/<cid> serves them.
//
// The launch page builds the metadata by itself. It works out the two files' CIDs in the browser, puts the metadata's
// address in the launch transaction, has the wallet sign it and, before it sends it, posts the signed transaction and
// the files here: POST /api/launch-files?cluster=…, { tx, image, meta }. This server pins them with Pinata only once the
// transaction is a launch of the pool program, signed by its wallet, that carries this metadata's address and that the
// cluster's node says would land. So nobody stores a file here without a launch that would really land. The checks go
// cheapest first, and nothing is pinned until every one has passed.
//
// A file is at most MAX_IMAGE bytes: one raw IPFS block, so its CID is its plain sha-256 (rawCid) and the page, this
// server and anyone reading the file later work out the same one from the bytes alone.
//
// GET /ipfs/<cid> (vercel.json sends it to /api/ipfs) reads the file from the Pinata account's own gateway, which serves
// only what the account pinned, checks the bytes against the CID, and lets the edge keep them for good. It is public on
// purpose: wallets, explorers and indexers read a coin's metadata from anywhere.
//
// From the environment only (README.md, "The coins' images and metadata"): PINATA_JWT, a key that can write files and
// nothing else, and PINATA_GATEWAY, the account's gateway host. Without both, no file is stored or served. Neither
// one, nor what Pinata or the node say when they fail, goes to a page or to the log: the log gets a status or an
// error's kind.

import { createHash, createPublicKey, verify } from "node:crypto";
import { clusterOf, addressBytes, base58, callerOf, foreign, Limiter, json } from "./config.mjs";
import { call } from "./history.mjs";
import { onlyOurs, parseTx, MAX_TX } from "./rpc.mjs";

export const FILES_BASE = "https://www.noxdex.fun/ipfs/";
export const MAX_IMAGE = 256 * 1024;                     // one raw IPFS block
export const MAX_META = 4096;
export const MAX_POST = 420 * 1024;                      // the image in base64 (350 KB), the metadata and the transaction
const UPLOADS = "https://uploads.pinata.cloud/v3/files";
const CREATED_ON = "https://www.noxdex.fun";
const PIN_MS = 12_000;                                   // for each file
const GATEWAY_MS = 10_000;
const MAX_SIDE = 4096;                                   // an image's sides, in pixels
const MAX_DESCRIPTION = 1000, MAX_LINK = 200;            // characters
const LINKS = ["website", "twitter", "telegram"];
const META_KEYS = ["name", "symbol", "description", "image", ...LINKS, "createdOn"];
const LAUNCH = createHash("sha256").update("global:launch").digest().subarray(0, 8);   // Anchor's mark of the launch instruction
const TEN_MINUTES = 10 * 60_000;
// posts a caller may make, whatever is in them; then files stored for a wallet, and for everyone, counted only once a
// launch has passed every check: junk, and a landed launch posted again by someone else, use up nobody else's share
const launches = new Limiter(6, TEN_MINUTES), wallets = new Limiter(6, TEN_MINUTES), everyone = new Limiter(60, TEN_MINUTES);
const reads = new Limiter(300, 60_000), asks = new Limiter(60, 60_000);   // files a caller may read, and of those from the gateway

const isObject = (x) => x !== null && typeof x === "object" && !Array.isArray(x);
const utf8 = (bytes) => new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);   // throws on anything else
/** A text with no half character in it (a lone surrogate), which UTF-8 cannot carry. */
const whole = (text) => Buffer.from(text, "utf8").toString("utf8") === text;

/* ---------- CIDs ---------- */
const BASE32 = "abcdefghijklmnopqrstuvwxyz234567";
function base32(bytes) {
  let s = "", bits = 0, held = 0;
  for (const b of bytes) {
    held = (held << 8) | b; bits += 8;
    while (bits >= 5) { bits -= 5; s += BASE32[held >> bits]; held &= (1 << bits) - 1; }
  }
  return bits ? s + BASE32[held << (5 - bits)] : s;
}
/** The CID of a file that is one raw block: CIDv1, codec raw (0x55), sha2-256, in base32 ("bafkrei…", 59 characters). */
export const rawCid = (bytes) => "b" + base32(Buffer.concat([Buffer.from([0x01, 0x55, 0x12, 0x20]), createHash("sha256").update(bytes).digest()]));
const CID = /^bafkrei[a-z2-7]{52}$/;

/* ---------- the settings ---------- */
const plain = (v) => String(v ?? "").trim().replace(/^(["'])(.*)\1$/, "$2").trim();   // quotes around a value dropped
const HOST = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** { jwt, host } from the environment, or null unless both are there and look like what they are. */
function pinata(env) {
  const jwt = plain(env.PINATA_JWT), host = plain(env.PINATA_GATEWAY).toLowerCase().replace(/^https:\/\//, "").replace(/\/$/, "");
  return /^[\w-]+\.[\w-]+\.[\w-]+$/.test(jwt) && HOST.test(host) ? { jwt, host } : null;
}
const NOT_SET_UP = "Image hosting is not set up on this site yet";

/* ---------- what the files are ---------- */
/**
 * What a file's first bytes say it is: { type, ext, sides } for a PNG, JPEG, GIF or WebP, null for anything else. sides:
 * [width, height] as the header says ([0, 0] when it is cut short or odd), null for a JPEG, which has them further in.
 */
function imageOf(b) {
  const has = (text, at = 0) => b.toString("latin1", at, at + text.length) === text;
  if (has("\x89PNG\r\n\x1a\n")) return { type: "image/png", ext: "png", sides: has("IHDR", 12) && b.length >= 24 ? [b.readUInt32BE(16), b.readUInt32BE(20)] : [0, 0] };
  if (has("\xff\xd8\xff")) return { type: "image/jpeg", ext: "jpg", sides: null };
  if (has("GIF87a") || has("GIF89a")) return { type: "image/gif", ext: "gif", sides: b.length >= 10 ? [b.readUInt16LE(6), b.readUInt16LE(8)] : [0, 0] };
  if (has("RIFF") && has("WEBP", 8)) return { type: "image/webp", ext: "webp", sides: webpSides(b, has) };
  return null;
}
function webpSides(b, has) {
  if (b.length < 30) return [0, 0];
  if (has("VP8X", 12)) return [1 + b.readUIntLE(24, 3), 1 + b.readUIntLE(27, 3)];
  if (has("VP8L", 12) && b[20] === 0x2f) { const n = b.readUInt32LE(21); return [1 + (n & 0x3fff), 1 + ((n >>> 14) & 0x3fff)]; }
  if (has("VP8 ", 12) && has("\x9d\x01\x2a", 23)) return [b.readUInt16LE(26) & 0x3fff, b.readUInt16LE(28) & 0x3fff];
  return [0, 0];
}
/** The type a stored file is served as, or null when it is neither an image of those nor a JSON object. */
function typeOf(bytes) {
  const image = imageOf(bytes);
  if (image) return image.type;
  try { return isObject(JSON.parse(utf8(bytes))) ? "application/json; charset=utf-8" : null; } catch { return null; }
}

/* ---------- the checks of a launch's files ---------- */
/** Why a launch's files are not stored, in words for the person launching. */
class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
/** The bytes of a strict base64 text (the alphabet, the padding, nothing else), or null. */
function fromBase64(text) {
  const bytes = Buffer.from(text, "base64");
  return bytes.toString("base64") === text ? bytes : null;
}

/** The image as { bytes, cid, type, ext }, or null when the launch has none. */
function readImage(b64) {
  if (b64 === null || b64 === undefined) return null;
  const bytes = typeof b64 === "string" ? fromBase64(b64) : null;
  if (!bytes || !bytes.length) throw new Refused(400, "The image did not arrive whole; try again");
  if (bytes.length > MAX_IMAGE) throw new Refused(413, `The image is too large: ${MAX_IMAGE / 1024} KB at most`);
  const kind = imageOf(bytes);
  if (!kind) throw new Refused(415, "The image must be a PNG, JPEG, GIF or WebP");
  if (kind.sides && !kind.sides.every((n) => n >= 1 && n <= MAX_SIDE)) throw new Refused(400, `The image's sides must be 1 to ${MAX_SIDE} pixels`);
  return { bytes, cid: rawCid(bytes), type: kind.type, ext: kind.ext };
}

/** A link as the page writes it: https, in the form a browser gives it back in (so no quotes, spaces or line breaks), no user name. */
const isLink = (v) => { try { const u = new URL(v); return u.protocol === "https:" && u.href === v && !u.username && !u.password; } catch { return false; } };
/** The metadata as { bytes, cid, type, ext, name, symbol }: the page's exact text, with only what the page writes in it. */
function readMeta(text, image) {
  if (typeof text !== "string" || !whole(text)) throw new Refused(400, "The coin's metadata did not arrive whole; try again");
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length > MAX_META) throw new Refused(413, `The coin's metadata is too long: ${MAX_META} bytes at most`);
  let meta;
  try { meta = JSON.parse(text); } catch { throw new Refused(400, "The coin's metadata is not JSON"); }
  // the same text back: no odd spacing, and no key given twice
  if (!isObject(meta) || JSON.stringify(meta) !== text) throw new Refused(400, "The coin's metadata is not written as this site writes it");
  if (!Object.entries(meta).every(([k, v]) => META_KEYS.includes(k) && typeof v === "string" && whole(v))) throw new Refused(400, "The coin's metadata has something this site does not write");
  if (meta.name === undefined || meta.symbol === undefined) throw new Refused(400, "The coin's metadata must have its name and symbol");
  if ((meta.description ?? "").length > MAX_DESCRIPTION) throw new Refused(400, `The description is too long: ${MAX_DESCRIPTION} characters at most`);
  for (const k of LINKS) {
    if (meta[k] !== undefined && (meta[k].length > MAX_LINK || !isLink(meta[k]))) throw new Refused(400, `The ${k} must be a full https:// link of at most ${MAX_LINK} characters`);
  }
  if (meta.createdOn !== undefined && meta.createdOn !== CREATED_ON) throw new Refused(400, "The coin's metadata names another site");
  if (meta.image !== (image ? FILES_BASE + image.cid : undefined)) throw new Refused(400, "The coin's metadata does not name the image that came with it");
  return { bytes, cid: rawCid(bytes), type: "application/json", ext: "json", name: meta.name, symbol: meta.symbol };
}

const SPKI = Buffer.from("302a300506032b6570032100", "hex");   // what comes before the 32 bytes of an ed25519 public key
function signedBy(key, message, signature) {
  try { return verify(null, message, createPublicKey({ key: Buffer.concat([SPKI, key]), format: "der", type: "spki" }), signature); } catch { return false; }
}
/** The launch instruction's first three arguments (borsh strings): [name, symbol, uri], or null. */
function launchWords(data) {
  try {
    const words = [];
    for (let at = LAUNCH.length; words.length < 3;) {
      const n = data.readUInt32LE(at);
      at += 4 + n;
      if (at > data.length) return null;
      words.push(utf8(data.subarray(at - n, at)));
    }
    return words;
  } catch { return null; }
}
/** Refuses a transaction unless it is one launch of the pool program, for this metadata, with every signature it needs. Gives its wallet. */
function checkLaunch(b64, cluster, meta) {
  const tx = typeof b64 === "string" && b64.length <= MAX_TX && fromBase64(b64) ? parseTx(b64) : null;
  // nothing after the instructions, but a v0 message's count of address tables: none, as this site's have none
  if (!tx || !(tx.v0 ? tx.rest.length === 1 && tx.rest[0] === 0 : tx.rest.length === 0)) throw new Refused(400, "That is not a transaction this site makes");
  if (!onlyOurs(b64, cluster)) throw new Refused(403, "Only launches on this site can store files here");
  const pool = Buffer.from(addressBytes(cluster.program));
  const found = tx.instructions.filter((i) => pool.equals(i.program) && LAUNCH.equals(i.data.subarray(0, LAUNCH.length)));
  if (found.length !== 1) throw new Refused(403, "Only launches on this site can store files here");
  const words = launchWords(found[0].data);
  if (!words || words[0] !== meta.name || words[1] !== meta.symbol) throw new Refused(400, "The launch is for another name or symbol than its files");
  if (words[2] !== FILES_BASE + meta.cid) throw new Refused(400, "The launch does not point at these files");
  if (!tx.required || tx.signatures.length !== tx.required || tx.required > tx.keys.length
    || !tx.signatures.every((s, i) => signedBy(tx.keys[i], tx.message, s))) throw new Refused(403, "The launch is not signed by its wallet");
  return base58(tx.keys[0]);
}

const WOULD_FAIL = new Set([-32002, -32003, -32602]);    // the node's words for a transaction that fails, is badly signed or is none
/** Refuses a launch the cluster's node says would not land: that wallet may not launch, or cannot pay, or it is too late. */
async function checkLands(b64, cluster) {
  let r;
  try {
    r = await call(cluster, { jsonrpc: "2.0", id: 1, method: "simulateTransaction", params: [b64, { encoding: "base64", sigVerify: true, commitment: "confirmed" }] });
  } catch (err) { console.error(`files: the node did not simulate a launch (${err?.status ?? err?.name})`); }
  const value = r?.result?.value;
  if (isObject(value) && value.err === null) return;
  if (value?.err === "BlockhashNotFound") throw new Refused(403, "The approval ran out of time: it lasts about a minute. Try again and approve it sooner");
  if (value?.err || WOULD_FAIL.has(r?.error?.code)) throw new Refused(403, "This launch would not land, so its files were not stored");
  throw new Refused(502, "The node did not answer, so nothing was stored or sent; try again");
}

/* ---------- reading and pinning ---------- */
/** A request's or an answer's body, or null when it is over `max` bytes. */
async function bytesOf(from, max) {
  if (!from.body) return Buffer.alloc(0);
  const reader = from.body.getReader(), parts = [];
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return Buffer.concat(parts);
    size += value.length;
    if (size > max) { reader.cancel().catch(() => {}); return null; }
    parts.push(value);
  }
}
/** A call to Pinata, `read` included, in `ms` at most. A redirect is never followed: it comes back as the answer. */
async function ask(url, init, ms, read) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), ms);
  try { return await read(await fetch(url, { ...init, redirect: "manual", signal: ctl.signal })); } finally { clearTimeout(timer); }
}

/** Files served again from memory ({ bytes, type } by CID), at most `max` bytes in all, the one asked for longest ago out first. */
class Files {
  constructor(max) { this.max = max; this.size = 0; this.map = new Map(); }
  get(cid) {
    const file = this.map.get(cid);
    if (file) { this.map.delete(cid); this.map.set(cid, file); }
    return file;
  }
  put(cid, bytes, type) {
    if (this.get(cid)) return;
    this.map.set(cid, { bytes, type });
    this.size += bytes.length;
    for (const [k, v] of this.map) {
      if (this.size <= this.max) break;
      this.map.delete(k); this.size -= v.bytes.length;
    }
  }
}
const kept = new Files(16 * 1024 * 1024);
const flying = new Map();                                // cid -> the read of it from the gateway under way
const absent = new Map();                                // cid -> until when the gateway is not asked again for a file it did not have
const ABSENT_MS = 3000, MAX_ABSENT = 2000;               // shorter than the coin page's first wait, so a new coin's file still shows
const pinned = new Set();                                // the last CIDs this instance pinned: a launch tried again uploads nothing
const MAX_PINNED = 5000;

/** Pins a file; true once Pinata has it under the CID worked out here. Its bytes are then served from memory. */
async function pin(file, { jwt }) {
  if (!pinned.has(file.cid)) {
    const name = `${file.cid}.${file.ext}`, form = new FormData();
    form.set("file", new Blob([file.bytes], { type: file.type }), name);
    form.set("network", "public");
    form.set("name", name);
    form.set("cid_version", "v1");
    try {
      const why = await ask(UPLOADS, { method: "POST", headers: { authorization: `Bearer ${jwt}` }, body: form }, PIN_MS, async (res) => {
        const answer = await bytesOf(res, 64 * 1024);
        if (!res.ok || !answer) return `HTTP ${res.status}`;
        return JSON.parse(utf8(answer))?.data?.cid === file.cid ? null : "it came under another CID";
      });
      if (why) { console.error(`files: a file was not pinned (${why})`); return false; }
    } catch (err) { console.error(`files: a file was not pinned (${err?.name})`); return false; }
    pinned.add(file.cid);
    if (pinned.size > MAX_PINNED) pinned.delete(pinned.values().next().value);
  }
  kept.put(file.cid, file.bytes, typeOf(file.bytes));
  return true;
}

export async function handleLaunchFiles(request, env = {}) {
  try {
    if (request.method !== "GET" && request.method !== "POST") return json({ error: "GET or POST only" }, 405, { allow: "GET, POST" });
    if (foreign(request)) return json({ error: "This server is for this site's own pages" }, 403);
    const account = pinata(env);
    if (request.method === "GET") return json({ ready: Boolean(account), base: FILES_BASE, maxImage: MAX_IMAGE }, 200, { "cache-control": "public, max-age=0, s-maxage=30" });

    // this share is taken before anything is looked at, so refused launches cost their sender too
    if (!launches.take(callerOf(request))) return json({ error: "Too many launches from here; try again in a few minutes" }, 429, { "retry-after": "120" });
    if (!account) throw new Refused(503, NOT_SET_UP);
    const cluster = clusterOf(new URL(request.url).searchParams.get("cluster") ?? "", env);
    if (!cluster) throw new Refused(400, "Unknown cluster");
    if (!cluster.url || !cluster.program) throw new Refused(503, `Nox is not on ${cluster.name} yet`);
    const raw = await bytesOf(request, MAX_POST);
    if (!raw) throw new Refused(413, `The files are too large: an image of ${MAX_IMAGE / 1024} KB at most`);
    let body;
    try { body = JSON.parse(utf8(raw)); } catch { /* refused below */ }
    if (!isObject(body)) throw new Refused(400, "The launch's files did not arrive whole; try again");

    const image = readImage(body.image), meta = readMeta(body.meta, image);
    const wallet = checkLaunch(body.tx, cluster, meta);
    await checkLands(body.tx, cluster);
    if (!wallets.take(wallet)) throw new Refused(429, "Too many launches from this wallet; try again in a few minutes");
    if (!everyone.take("")) throw new Refused(429, "Too many launches on this site just now; try again in a few minutes");
    const stored = await Promise.all([image, meta].filter(Boolean).map((file) => pin(file, account)));
    if (!stored.every(Boolean)) throw new Refused(502, "The image host did not store the files as expected. Nothing was sent");
    return json({ uri: FILES_BASE + meta.cid, image: image && FILES_BASE + image.cid });
  } catch (err) {
    if (err instanceof Refused) return json({ error: err.message }, err.status);
    console.error(`files: ${err?.name}`);
    return json({ error: "Something went wrong here; nothing was sent" }, 500);
  }
}

/* ---------- /ipfs/<cid> ---------- */
/** A file from the account's gateway, checked against its CID: { bytes, type }, or { status, error }. */
async function fromGateway(cid, { host }) {
  const lost = { status: 502, error: "The file host did not answer as expected" };
  try {
    return await ask(`https://${host}/ipfs/${cid}`, {}, GATEWAY_MS, async (res) => {
      if (!res.ok) {
        res.body?.cancel().catch(() => {});
        // a gateway that serves only its account's files answers 403 for any other
        console.error(`files: the gateway answered HTTP ${res.status}`);      // always 403: PINATA_GATEWAY may be another account's
        return res.status === 403 || res.status === 404 || res.status === 410 ? { status: 404, error: "No such file here" } : lost;
      }
      const bytes = await bytesOf(res, MAX_IMAGE);
      if (!bytes || rawCid(bytes) !== cid) { console.error("files: the gateway sent another file than the one asked for"); return lost; }
      const type = typeOf(bytes);
      if (!type) return { status: 415, error: "Not a file this site serves" };
      kept.put(cid, bytes, type);
      return { bytes, type };
    });
  } catch (err) { console.error(`files: the gateway did not answer (${err?.name})`); return lost; }
}

const OPEN = { "access-control-allow-origin": "*", "x-content-type-options": "nosniff" };
export async function handleIpfs(request, env = {}) {
  const no = (status, error, headers = {}) => json({ error }, status, { ...OPEN, ...headers });   // json() says no-store: a file not there yet may be in seconds
  try {
    if (request.method !== "GET" && request.method !== "HEAD") return no(405, "GET only", { allow: "GET, HEAD" });
    if (!reads.take(callerOf(request))) return no(429, "Too many files from here; slow down", { "retry-after": "10" });
    // as the page's address has it (serve.mjs, and Vercel, which may keep that address), or as vercel.json rewrites it
    const url = new URL(request.url), cid = /^\/ipfs\/([^/]+)$/.exec(url.pathname)?.[1] ?? url.searchParams.get("cid") ?? "";
    if (!CID.test(cid)) return no(404, "No such file here");
    const account = pinata(env);
    if (!account) return no(503, NOT_SET_UP);
    let file = kept.get(cid);
    if (!file) {
      if (absent.get(cid) > Date.now()) return no(404, "No such file here");
      // one read from the gateway, however many ask for the file meanwhile
      if (!flying.has(cid) && !asks.take(callerOf(request))) return no(429, "Too many files from here; slow down", { "retry-after": "10" });
      if (!flying.has(cid)) flying.set(cid, fromGateway(cid, account).finally(() => flying.delete(cid)));
      file = await flying.get(cid);
    }
    if (file.error) {
      if (file.status === 404) {
        absent.delete(cid); absent.set(cid, Date.now() + ABSENT_MS);
        if (absent.size > MAX_ABSENT) absent.delete(absent.keys().next().value);
      }
      return no(file.status, file.error);
    }
    const head = request.method === "HEAD";
    return new Response(head ? null : file.bytes, { status: 200, headers: {
      ...OPEN,
      "content-type": file.type,
      "cache-control": "public, max-age=31536000, s-maxage=31536000, immutable",
      "content-security-policy": "default-src 'none'; sandbox",
      "content-disposition": "inline",
      ...(head ? { "content-length": String(file.bytes.length) } : {}),
    } });
  } catch (err) {
    console.error(`files: ${err?.name}`);
    return no(500, "Something went wrong here");
  }
}
