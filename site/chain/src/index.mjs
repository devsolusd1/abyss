// The site's chain layer: everything that touches Solana. Pages call these and never build a
// transaction or read an account themselves.
//
// It reads the pool program's accounts directly (no indexer), quotes with the same integer
// math as the program (programs/pool/src/math.rs), and builds transactions for the visitor's
// wallet to sign. The cluster and program come from window.NET (net.js), or from setNet() in Node.

import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction,
} from "@solana/web3.js";

/* ---------------- Network ---------------- */

let NET = typeof window !== "undefined" ? window.NET : null;
let connection = null;

/** For Node scripts and tests: { rpcUrl, program, cluster, poolsUrl?, historyPace?, historyWindowMs? } (see the history pace below). */
export function setNet(net) {
  NET = net;
  connection = null;
  feeSeen.clear();                                       // another node, its own recent fees
  pace = null; nextAt = 0; coolUntil = 0;    // another node, its own limit
  metas.clear(); poolsDownUntil = 0;                     // another cluster, its own coins and its own server
}

export function net() {
  return NET;
}

function conn() {
  if (!NET || !NET.rpcUrl) throw new Error("No cluster configured");
  if (!connection) connection = new Connection(NET.rpcUrl, { commitment: "confirmed", fetch: netFetch });
  return connection;
}

// A page calls the site's own server (NET.rpcUrl, /api/rpc), which holds the node's address and key. When that server
// is missing or failing (404, 5xx, no answer) and the cluster has a public node (NET.fallbackRpc: devnet), the call
// goes there instead, and so do the calls of the next minute. A 403 or 429 from the site's server is its answer.
let rpcDownUntil = 0;
async function netFetch(url, init) {
  const fallback = NET?.fallbackRpc;
  if (!fallback || String(url) !== NET.rpcUrl) return fetch(url, init);
  if (Date.now() < rpcDownUntil) return fetch(fallback, init);
  try {
    const res = await fetch(url, init);
    if (![404, 500, 502, 503, 504].includes(res.status)) return res;
  } catch (err) {
    if (init?.signal?.aborted) throw err;
  }
  rpcDownUntil = Date.now() + 60_000;
  return fetch(fallback, init);
}

const program = () => new PublicKey(NET.program);

/* ---------------- Constants ---------------- */

export const TOKEN_2022 = new PublicKey("TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb");
export const ATA_PROGRAM = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const LAMPORTS = 1_000_000_000n;
const DECIMALS = 6;
export const SUPPLY = 1_000_000_000n * 1_000_000n;
/** The launch numbers the program is used with today: open at 30 SOL, graduate at 420. */
export const LAUNCH = { virtualSol: 30n * LAMPORTS, graduationMcap: 420n * LAMPORTS, feeBps: 100 };
/**
 * What the program lets a launch choose (programs/pool/src/state.rs): 1 to 1,000 virtual SOL, a
 * graduation market cap from 2x to 100x the virtual SOL, a fee up to 3%. The lowest fee is the
 * config's (minFeeBps).
 */
export const BOUNDS = { minVirtualSol: LAMPORTS, maxVirtualSol: 1_000n * LAMPORTS, minMultiple: 2n, maxMultiple: 100n, maxFeeBps: 300 };
/**
 * The opening batch's window, in seconds (0: the coin opens at once), and its smallest commitment and total. In the
 * window's last lockSecs no SOL goes into a seat; SOL can come back out until the window closes.
 */
export const OPENING = { minSecs: 120, maxSecs: 900, lockSecs: 60, minCommit: LAMPORTS / 1000n, minBatch: LAMPORTS / 100n };
const OPENING_STATES = ["none", "open", "settled", "refund"];
const POOL_LEN = 8 + 336;
const CONFIG_LEN = 8 + 110;

/* ---------------- Encoding ---------------- */

const enc = new TextEncoder();
const dec = new TextDecoder();

async function sha256(bytes) {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return new Uint8Array(digest);
}

const discCache = new Map();
/** Anchor's 8-byte tag: sha256("global:<name>") for instructions, "account:", "event:". */
async function disc(kind, name) {
  const key = `${kind}:${name}`;
  if (!discCache.has(key)) discCache.set(key, (await sha256(enc.encode(key))).slice(0, 8));
  return discCache.get(key);
}

function u16(n) { const b = new Uint8Array(2); new DataView(b.buffer).setUint16(0, n, true); return b; }
function u32(n) { const b = new Uint8Array(4); new DataView(b.buffer).setUint32(0, n, true); return b; }
function u64(n) { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, BigInt(n), true); return b; }
function str(s) { const bytes = enc.encode(s); return concat(u32(bytes.length), bytes); }
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

class Reader {
  constructor(bytes, at = 0) { this.b = bytes; this.v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength); this.at = at; }
  key() { const k = new PublicKey(this.b.slice(this.at, this.at + 32)); this.at += 32; return k; }
  u8() { return this.b[this.at++]; }
  bool() { return this.u8() === 1; }
  u16() { const n = this.v.getUint16(this.at, true); this.at += 2; return n; }
  u32() { const n = this.v.getUint32(this.at, true); this.at += 4; return n; }
  u64() { const n = this.v.getBigUint64(this.at, true); this.at += 8; return n; }
  i64() { const n = this.v.getBigInt64(this.at, true); this.at += 8; return n; }
  str() { const len = this.u32(); const s = dec.decode(this.b.slice(this.at, this.at + len)); this.at += len; return s; }
  skip(n) { this.at += n; return this; }
}

const meta = (pubkey, { signer = false, writable = false } = {}) => ({ pubkey, isSigner: signer, isWritable: writable });

/* ---------------- Addresses ---------------- */

const pda = (seeds, owner) => PublicKey.findProgramAddressSync(seeds, owner)[0];
export const configAddress = () => pda([enc.encode("config")], program());
export const poolAddress = (mint) => pda([enc.encode("pool"), new PublicKey(mint).toBytes()], program());
/** A coin's mint: the program's own address for its creator and a salt (u64), so nothing can be planted there first. */
export const mintAddress = (creator, salt) => pda([enc.encode("mint"), new PublicKey(creator).toBytes(), u64(salt)], program());
/** A random salt: 64 bits, so a creator never meets one they launched with. */
export function randomSalt() {
  const b = new Uint8Array(8);
  globalThis.crypto.getRandomValues(b);
  return new DataView(b.buffer).getBigUint64(0, true);
}
/** A wallet's seat in a coin's opening batch. */
export const seatAddress = (pool, owner) => pda([enc.encode("seat"), new PublicKey(pool).toBytes(), new PublicKey(owner).toBytes()], program());
export const ata = (owner, mint) =>
  pda([new PublicKey(owner).toBytes(), TOKEN_2022.toBytes(), new PublicKey(mint).toBytes()], ATA_PROGRAM);

/* ---------------- The program's math (same integers as math.rs) ---------------- */

// One constant-product curve for the coin's whole life, on virtual + real SOL and the token reserve: the virtual SOL
// never leaves and nothing is burned, so the price never goes under the opening price. Graduation is the market cap on
// the whole supply at the line chosen at launch or over it, nothing more. A pool that graduated under the program's
// first rules (burned > 0) lost its virtual SOL then: it trades on its real SOL alone, stays graduated, and keeps no
// part of the fee.

const ceilDiv = (a, b) => (a + b - 1n) / b;
export const feeOf = (amount, bps) => ceilDiv(amount * BigInt(bps), 10_000n);
/** The part of every fee a coin launched now keeps in its pool (state.rs POOL_SHARE_BPS), in basis points of the fee. */
export const POOL_SHARE_BPS = 2_000;

export function isqrtCeil(n) {
  if (n < 2n) return n;
  let x = BigInt(Math.floor(Math.sqrt(Number(n))));
  while (x * x > n) x -= 1n;
  while ((x + 1n) * (x + 1n) <= n) x += 1n;
  return x * x === n ? x : x + 1n;
}

/** The real SOL that takes a pool just launched to its line (the program's graduation_sol): for reading only. */
export const graduationSol = (virtualSol, mcap) => isqrtCeil(virtualSol * mcap) - virtualSol;

/** A pool that graduated under the first rules: its virtual SOL was dropped and tokens burned. */
export const isLegacy = (r) => r.burned > 0n;
/** The virtual SOL the curve counts: the pool's own, or none in a pool that graduated under the first rules. */
export const curveVirtual = (r) => (isLegacy(r) ? 0n : r.virtualSol);
/** The pool's part of each fee, in basis points: 0 in a pool from before it, never more than the whole fee. */
export const poolShareOf = (r) => (isLegacy(r) ? 0 : Math.min(10_000, Number(r.poolShareBps) || 0));
/**
 * Graduated while the market cap on the whole supply is at the line or over it, x·S ≥ M·T as the program has it
 * (Reserves::over_the_line); for good in a pool that graduated under the first rules. Not graduated without a line.
 */
export const graduatedOf = (r) => isLegacy(r) || (r.graduationMcap != null && (curveVirtual(r) + r.realSol) * SUPPLY >= r.graduationMcap * r.tokens);
/**
 * The real SOL at which the pool as it stands reaches its line, were only buys to come and none of their fee kept:
 * x² = M·k/S, rounded up, less the virtual SOL. At launch it is graduationSol; the pool's part of each fee lifts k, and
 * with it this. null for a pool that graduated under the first rules, or one with no line.
 */
export function lineSol(r) {
  if (isLegacy(r) || r.graduationMcap == null) return null;
  const x = isqrtCeil(ceilDiv(r.graduationMcap * (r.virtualSol + r.realSol) * r.tokens, SUPPLY));
  return x > r.virtualSol ? x - r.virtualSol : 0n;
}
/** How far the pool has come to its line, in the program's terms: (x − V) ÷ (x at the line − V), 1 while graduated. */
export function progressOf(r) {
  if (r.graduated) return 1;
  const to = lineSol(r);
  return to ? Math.min(1, Number(r.realSol) / Number(to)) : 0;
}

/**
 * A fee as the program shares it: the pool's part first, rounded down, then the rest between the treasury
 * (treasuryShareBps of it, rounded down) and the creator, as Pool::owe does. In lamports: { pool, treasury, creator }.
 */
export function feeParts(fee, r) {
  fee = BigInt(fee);
  const pool = fee * BigInt(poolShareOf(r)) / 10_000n, rest = fee - pool;
  const treasury = rest * BigInt(Number(r.treasuryShareBps) || 0) / 10_000n;
  return { pool, treasury, creator: rest - treasury };
}

function leg(sol, tokens, solIn) {
  const left = ceilDiv(sol * tokens, sol + solIn);
  return [tokens - left, left];
}

/**
 * Reserves as the math reads them: { virtualSol, realSol, tokens, graduationMcap, graduated, burned, poolShareBps }, a
 * pool as readPool gives it. The fee comes off the SOL paid and the rest buys on the curve; that rest and the pool's
 * part of the fee (poolFee) go into the real SOL. `graduates`: the pool was not graduated, and the buy takes its market
 * cap to the line or over it (the program emits Graduated then).
 */
export function quoteBuy(r, solIn, feeBps) {
  solIn = BigInt(solIn);
  const fee = feeOf(solIn, feeBps), poolFee = fee * BigInt(poolShareOf(r)) / 10_000n, rest = solIn - fee;
  const [out, left] = leg(curveVirtual(r) + r.realSol, r.tokens, rest);
  const after = { ...r, realSol: r.realSol + rest + poolFee, tokens: left };
  after.graduated = graduatedOf(after);
  return { fee, poolFee, tokensOut: out, graduates: !(isLegacy(r) || r.graduated) && after.graduated, after };
}

/**
 * A sell: the curve pays out the gross, the seller gets it less the fee, and the pool's part of the fee stays in the
 * pool. The price never ends higher than it was, so a sell never graduates a coin.
 */
export function quoteSell(r, tokensIn, feeBps) {
  tokensIn = BigInt(tokensIn);
  const offset = curveVirtual(r), x = offset + r.realSol, tokens = r.tokens + tokensIn;
  let newX = ceilDiv(x * r.tokens, tokens);
  if (newX < offset) newX = offset;                      // never so: k only grows, and the pool never holds more than the supply
  const gross = x - newX, fee = feeOf(gross, feeBps), poolFee = fee * BigInt(poolShareOf(r)) / 10_000n;
  const after = { ...r, realSol: newX - offset + poolFee, tokens };
  after.graduated = graduatedOf(after);
  return { fee, poolFee, solOut: gross - fee, after };
}

/**
 * Price in SOL per whole token, and market cap in SOL on the supply still in existence: `burned` is the pool's own by
 * default, 0 for every coin but those that graduated under the first rules.
 */
export function priceOf(r, burned = r.burned ?? 0n) {
  const price = (Number(curveVirtual(r) + r.realSol) / 1e9) / (Number(r.tokens) / 1e6);
  return { price, marketCap: price * (Number(SUPPLY - burned) / 1e6) };
}

/* ---------------- Reading ---------------- */

const KEYS_END = 8 + 32 * 5;                             // a Pool's mint, creator, treasury, vault and hook program

/** A Pool account's fields; with `keys` false, the coin board's form: the mint without the four keys after it. */
function parsePool(address, data, keys = true) {
  const r = new Reader(data, 8);
  const p = keys ? { address, mint: r.key(), creator: r.key(), treasury: r.key(), vault: r.key(), hookProgram: r.key() } : { mint: r.key() };
  if (!keys) r.skip(32 * 4);
  Object.assign(p, {
    virtualSol: r.u64(), realSol: r.u64(), tokens: r.u64(), graduationSol: r.u64(), graduationMcap: r.u64(),
    burned: r.u64(), creatorFees: r.u64(), treasuryFees: r.u64(), creatorFeesPaid: r.u64(), treasuryFeesPaid: r.u64(),
    volume: r.u64(), openedAt: Number(r.i64()), graduatedAt: Number(r.i64()), feeBps: r.u16(), treasuryShareBps: r.u16(),
  });
  // live: 1 while the market cap is at the line or over it (for good in a pool that graduated under the first rules)
  p.graduated = r.u8() === 1;
  r.skip(3);                                             // bump, padding
  const opensAt = Number(r.i64()), openingSol = r.u64(), totalSol = r.u64(), batchTokens = r.u64(), tokensLeft = r.u64();
  const seats = r.u32(), state = OPENING_STATES[r.u8()] ?? "none";
  // a coin's opening batch: null when it opened at once
  p.opening = state === "none" ? null : { state, opensAt, sol: openingSol, totalSol, tokens: batchTokens, tokensLeft, seats };
  // the pool's part of each fee, after a byte of padding: zeros in a pool launched before it, and read as 0 in one that
  // graduated under the first rules, as the program reads it
  r.skip(1);
  p.poolShareBps = poolShareOf({ burned: p.burned, poolShareBps: r.u16() });
  const { price, marketCap } = priceOf(p, p.burned);
  p.price = price;
  p.marketCap = marketCap;
  // The real SOL at the line for the pool as it stands, and the share of the way there: the real SOL against it.
  p.lineSol = lineSol(p);
  p.progress = progressOf(p);
  return p;
}

/** Name, symbol and link from the mint's own metadata extension (type 19). */
function parseMintMetadata(data) {
  let at = 166;
  while (at + 4 <= data.length) {
    const view = new DataView(data.buffer, data.byteOffset + at, 4);
    const type = view.getUint16(0, true);
    const len = view.getUint16(2, true);
    if (type === 19) {
      const r = new Reader(data, at + 4).skip(64);
      return { name: r.str(), symbol: r.str(), uri: r.str() };
    }
    if (type === 0) break;
    at += 4 + len;
  }
  return { name: "", symbol: "", uri: "" };
}

// Coins' names, symbols and links, by mint. The launch seals them (programs/pool/src/token.rs takes the update
// authority away in the same instruction), so once read they are kept for the visit.
const metas = new Map();
const NO_META = { name: "", symbol: "", uri: "" };
function remember(mint, meta) { metas.delete(mint); metas.set(mint, meta); if (metas.size > 50_000) metas.delete(metas.keys().next().value); }

/** Each pool with its coin's name, symbol and link: the kept ones at once, the rest read 100 a call, 4 calls at a time. */
async function withMetadata(pools) {
  const want = [...new Set(pools.map((p) => p.mint.toBase58()))].filter((m) => !metas.has(m));
  const lots = [];
  for (let i = 0; i < want.length; i += 100) lots.push(want.slice(i, i + 100));
  for (let i = 0; i < lots.length; i += 4) {
    await Promise.all(lots.slice(i, i + 4).map(async (lot) => {
      const infos = await conn().getMultipleAccountsInfo(lot.map((m) => new PublicKey(m)));
      lot.forEach((m, j) => { if (infos[j]) remember(m, parseMintMetadata(infos[j].data)); });   // one not served: asked for again next time
    }));
  }
  for (const p of pools) Object.assign(p, metas.get(p.mint.toBase58()) ?? NO_META);
  return pools;
}

// The list's orders, as the site's server has them: newest first, then by mint (launches in the same second are rare,
// so the mints are spelled out only for those); by volume, the most traded first, then in that order (a stable sort).
const byText = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const byNewest = (a, b) => b.openedAt - a.openedAt || byText(a.mint.toBase58(), b.mint.toBase58());
const byVolume = (a, b) => (b.volume > a.volume ? 1 : b.volume < a.volume ? -1 : 0);

/** The program's pools from the node, newest first (or by volume), and the metadata of the first `limit`. */
async function poolsFromNode(limit, sort) {
  const tag = await disc("account", "Pool");
  const accounts = await conn().getProgramAccounts(program(), {
    filters: [{ dataSize: POOL_LEN }, { memcmp: { offset: 0, bytes: base58(tag) } }],
  });
  const readAt = Date.now();
  const all = accounts.map((a) => parsePool(a.pubkey, a.account.data));
  all.sort(byNewest);
  if (sort === "volume") all.sort(byVolume);
  const pools = limit < all.length ? all.slice(0, limit) : all;
  Object.assign(pools, { total: all.length, readAt });
  return withMetadata(pools);
}

/*
 * The site's pool list (NET.poolsUrl, /api/pools: server/pools.mjs), read from the node there every few seconds for
 * every visitor. The server answers a slice within 3 s and the whole list within 5 s; an ask waits 5 s and 12 s. When
 * it fails (404, 500, 502, 504, a 503 without a retry-after, no answer in time, an answer that is not a list of pools),
 * the node is read here instead, and for the next minute. When it is busy (a 503 with a retry-after, or a 429), it is
 * asked once more after the time it says (5 s at most); busy again, listPools fails and the page asks on its next round:
 * reading the node from here then would load the node that has just refused. A whole list too large for one answer
 * comes in pages, each after the last pool of the one before (MAX_PAGES at most).
 */
let poolsDownUntil = 0;
const MAX_PAGES = 4;                                     // 50,000 pools in the board's form, 22,000 whole (the longest metadata)
const bytesOf = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
class Busy extends Error {}

/** A pool as the site's server sends it: [address, data, name, symbol, uri], or the board's [mint and numbers, name, symbol]. */
function fromRow(row, board) {
  if (!Array.isArray(row) || typeof row[board ? 0 : 1] !== "string") throw new Error("Not a pool");
  let p;
  if (board) {
    const b = bytesOf(row[0]), data = new Uint8Array(POOL_LEN);
    if (b.length !== 32 + POOL_LEN - KEYS_END) throw new Error("Not a pool");
    data.set(b.subarray(0, 32), 8); data.set(b.subarray(32), KEYS_END);
    p = parsePool(null, data, false);
  } else {
    const data = bytesOf(row[1]);
    if (data.length !== POOL_LEN) throw new Error("Not a pool");
    p = parsePool(new PublicKey(row[0]), data);
  }
  const [name, symbol, uri] = board ? row.slice(1, 3) : row.slice(2, 5);
  // null: the server has not read this coin's metadata yet
  if (typeof name === "string" && typeof symbol === "string") {
    Object.assign(p, { name, symbol });
    if (!board) { p.uri = typeof uri === "string" ? uri : ""; remember(p.mint.toBase58(), { name, symbol, uri: p.uri }); }
  }
  return p;
}

/**
 * One answer of the site's server, read: { pools, total, cut, readAt }, or null when it failed. Busy when it is busy, or
 * (`late`: an ask after a busy one) when it does not answer in time. readAt: when its list was read, by the server's
 * own clocks (its Date, and how long the edge says it kept the answer) and not by this computer's.
 */
async function askSite(url, wait, board, late) {
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), Math.max(0, wait));
  try {
    const res = await fetch(url, { signal: ctl.signal });
    const retry = Number(res.headers.get("retry-after"));
    if (res.status === 429 || (res.status === 503 && retry > 0)) throw Object.assign(new Busy("The site's server is busy"), { retry: Math.min(5, retry > 0 ? retry : 5) * 1000 });
    if (!res.ok) return null;
    const body = await res.json();
    if (!body || !Array.isArray(body.pools)) return null;
    const pools = body.pools.map((row) => fromRow(row, board));
    const date = Date.parse(res.headers.get("date") ?? ""), kept = Math.max(0, Number(res.headers.get("age")) || 0) * 1000;
    const readAt = Date.now() - kept - (Number.isFinite(date) && Number.isFinite(body.at) ? Math.max(0, date - body.at) : 0);
    return { pools, total: Number.isSafeInteger(body.total) ? body.total : 0, cut: body.cut === true, readAt };
  } catch (err) {
    if (err instanceof Busy || (late && ctl.signal.aborted)) throw err instanceof Busy ? err : new Busy("The site's server is busy");
    return null;                                         // no answer in time, not JSON, a pool cut short
  } finally { clearTimeout(timer); }
}

async function poolsFromSite(limit, board, sort) {
  if (!NET?.poolsUrl || Date.now() < poolsDownUntil) return null;
  const slice = Number.isFinite(limit), wait = slice ? 5000 : 12_000, until = Date.now() + (slice ? 7000 : 15_000);
  const url = `${NET.poolsUrl}${slice ? `&limit=${limit}` : ""}${board ? "&board=1" : ""}${sort ? `&sort=${sort}` : ""}`;
  let got;
  try { got = await askSite(url, wait, board, false); } catch (err) {
    if (!(err instanceof Busy) || Date.now() + err.retry + 1000 > until) throw err;
    await sleep(err.retry);
    got = await askSite(url, Math.min(wait, until - Date.now()), board, true);   // busy again: the page asks on its next round
  }
  if (!got) { poolsDownUntil = Date.now() + 60_000; return null; }
  const { pools, total } = got;
  let readAt = got.readAt;
  // the rest of a list too large for one answer; a page that fails ends it, and the total says what is missing. An
  // order by volume has no next page (the server refuses after= with it): past 4 MB, the least traded are left out
  for (let page = 1; !sort && got.cut && pools.length && page < MAX_PAGES && Date.now() < until; page++) {
    const last = pools[pools.length - 1], mint = last.mint.toBase58();
    try { got = await askSite(`${url}&after=${last.openedAt}.${mint}`, Math.min(wait, until - Date.now()), board, true); } catch { got = null; }
    const next = got?.pools[0];
    // the next answer starts after that pool (older, or as old with a later mint), or it is not the next page
    if (!next || !(next.openedAt < last.openedAt || (next.openedAt === last.openedAt && next.mint.toBase58() > mint))) break;
    pools.push(...got.pools);
    readAt = Math.min(readAt, got.readAt);
  }
  const unnamed = pools.filter((p) => typeof p.name !== "string");
  if (unnamed.length) await withMetadata(unnamed);
  return Object.assign(pools, { total: Math.max(total, pools.length), readAt });
}

/**
 * The program's pools, newest first (or, with sort, the most traded first), each with its coin's name and symbol (and
 * link). The list's `total` is how many pools the program holds: more than its length with a limit, or when the site's
 * server could not give them all (past MAX_PAGES answers of 4 MB, or a page that failed). Its `readAt` is when the
 * pools were read from the node (the site's server can give a list up to a minute old while its node fails).
 *   limit  only the first that many (1 to 100), and only their metadata read
 *   board  only what the coin board shows, so more pools fit in one answer of the site's server: no pool address,
 *          creator, treasury, vault, hook program or link (when the node is read here, the pools come whole)
 *   sort   "volume": the most traded first (the pool's volume, every lamport its trades moved since launch), the newest
 *          first between equals; the site's server sorts its own list, so { limit: 1, sort: "volume" } is one pool to
 *          read, not all of them. In one answer only (past 4 MB, the least traded are left out; `total` says so)
 * From the site's server when there is one (NET.poolsUrl); without it, or when it fails, from the node (sorted here,
 * then cut). When the site's server stays busy, it throws.
 */
export async function listPools({ limit, board = false, sort } = {}) {
  const n = limit == null ? Infinity : Math.min(100, Math.max(1, Math.floor(Number(limit)) || 1));
  if (sort != null && sort !== "volume") throw new Error(`listPools: no order "${sort}" (volume, or none for the newest first)`);
  return (await poolsFromSite(n, board, sort)) ?? poolsFromNode(n, sort);
}

export async function readPool(mint) {
  const address = poolAddress(mint);
  const info = await conn().getAccountInfo(address);
  if (!info) return null;
  const [pool] = await withMetadata([parsePool(address, info.data)]);
  return pool;
}

export async function readConfig() {
  const info = await conn().getAccountInfo(configAddress());
  if (!info || info.data.length < CONFIG_LEN) return null;
  const r = new Reader(info.data, 8);
  return {
    admin: r.key(), launcher: r.key(), treasury: r.key(), launchFee: r.u64(),
    minFeeBps: r.u16(), treasuryShareBps: r.u16(), launchesOpen: r.bool(),
  };
}

/** A wallet's seat in a pool's opening batch: { address, sol } (lamports), or null when it has none. */
export async function readSeat(pool, owner) {
  const address = seatAddress(pool, owner);
  const info = await conn().getAccountInfo(address);
  if (!info || !info.owner.equals(program()) || info.data.length < 8 + 72 + 1) return null;
  return { address, sol: new Reader(info.data, 8 + 64).u64() };
}

const CLOCK = new PublicKey("SysvarC1ock11111111111111111111111111111111");
/**
 * The cluster's own clock, in unix seconds: the Clock sysvar's unix_timestamp (the i64 after slot, epoch start, epoch
 * and leader schedule epoch) as of the last confirmed block. The program times the opening batch by it, and a
 * browser's clock can be seconds or minutes off.
 */
export async function chainClock() {
  const info = await conn().getAccountInfo(CLOCK);
  if (!info || info.data.length < 40) throw new Error("The node did not send its clock");
  return Number(new Reader(info.data, 32).i64());
}

/** What a wallet holds: SOL and, when a mint is given, that coin. */
export async function readWallet(owner, mint) {
  const c = conn();
  const sol = await c.getBalance(new PublicKey(owner));
  let tokens = 0n;
  if (mint) {
    const info = await c.getAccountInfo(ata(owner, mint));
    if (info) tokens = new DataView(info.data.buffer, info.data.byteOffset).getBigUint64(64, true);
  }
  return { sol: BigInt(sol), tokens };
}

/* ---------------- Events: the trades behind a chart ---------------- */

const EVENTS = ["TradeEvent", "Launched", "Graduated", "FeesClaimed", "CreatorChanged", "Committed", "Withdrawn", "Settled", "SeatClaimed"];

async function decodeEvent(b64) {
  const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  for (const name of EVENTS) {
    const tag = await disc("event", name);
    if (tag.every((x, i) => bytes[i] === x)) {
      const r = new Reader(bytes, 8);
      if (name === "TradeEvent") {
        const e = {
          kind: "trade", mint: r.key(), trader: r.key(), recipient: r.key(), buy: r.bool(), sol: r.u64(),
          tokens: r.u64(), fee: r.u64(), realSol: r.u64(), tokenReserve: r.u64(), graduated: r.bool(),
        };
        e.byCreator = bytes.length > r.at ? r.bool() : null;
        // the part of the fee that stayed in the pool (in realSol already); null in a trade from before it
        e.poolFee = bytes.length >= r.at + 8 ? r.u64() : null;
        e.batch = e.trader.equals(e.recipient) && e.trader.equals(poolAddress(e.mint));   // the opening batch's one buy
        return e;
      }
      if (name === "Launched") {
        const e = { kind: "launch", mint: r.key(), creator: r.key(), hookProgram: r.key(), virtualSol: r.u64(), graduationSol: r.u64(), feeBps: r.u16() };
        e.opensAt = bytes.length >= r.at + 8 ? Number(r.i64()) : 0;
        return e;
      }
      if (name === "Committed" || name === "Withdrawn") {
        return { kind: name === "Committed" ? "commit" : "withdraw", mint: r.key(), owner: r.key(), sol: r.u64(), seatSol: r.u64(), total: r.u64() };
      }
      if (name === "Settled") return { kind: "settle", mint: r.key(), sol: r.u64(), tokens: r.u64(), seats: r.u32(), refund: r.bool() };
      if (name === "SeatClaimed") return { kind: "seat", mint: r.key(), owner: r.key(), sol: r.u64(), tokens: r.u64(), refund: r.bool() };
      if (name === "Graduated") return { kind: "graduation", mint: r.key(), realSol: r.u64(), tokenReserve: r.u64(), burned: r.u64() };
      if (name === "FeesClaimed") return { kind: "claim", mint: r.key(), to: r.key(), amount: r.u64(), creator: r.bool() };
      return { kind: "creator", mint: r.key(), from: r.key(), to: r.key(), settled: r.u64() };
    }
  }
  return null;
}

/* ---------------- History, at the public node's pace ---------------- */

// The public devnet node lets one address make about ten getTransaction calls in any ten seconds (each call in a
// JSON-RPC batch counts), and once past that answers 429 for several seconds more. Measured on 2026-10-27: one call
// every 1.2 s passed 50 of 50; one a second, or a burst of 8, ran into the pause. So transactions are fetched one call at
// a time, newest first, `pace` calls per window (NET.historyPace, else 8, per NET.historyWindowMs, else 10.5 s: one
// every 1.3 s), and a 429 pauses every read for 8/7 of a window (12 s) and lowers the pace for a while. A transaction
// never changes once it is in, so each is fetched once: its event lines are kept in memory and, in a browser, in
// localStorage for its pool, so a page read again needs only the new ones. Times are on a clock that only goes forward.
const PREFIX = "Program data: ";
let pace = null;                       // calls per window, lowered by 429s and raised back after calm stretches
let calm = 0;                          // calls answered since the last 429
let nextAt = 0;                        // the next call goes out no sooner than this
let coolUntil = 0;                     // after a 429, no call before this
const GAP = 8;                         // new transactions above kept ones, up to this many, are read from the kept ones up
const txCache = new Map();             // signature -> { time, data: [event lines, base64] }
const txFetching = new Map();          // signature -> the call fetching it
const decoded = new Map();             // signature -> its events, decoded once

const clock = () => (typeof performance !== "undefined" && typeof performance.now === "function" ? performance.now() : Date.now());
const paceSet = () => Math.max(1, Number(NET?.historyPace) || 8);
const paceNow = () => pace ?? (pace = paceSet());
const windowMs = () => Math.max(1, Number(NET?.historyWindowMs) || 10_500);
function sleep(ms, signal) {
  return new Promise((ok) => {
    const done = () => { clearTimeout(t); signal?.removeEventListener("abort", done); ok(); };
    const t = setTimeout(done, Math.max(0, ms));
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** Waits for this page's next call and takes it. False if that would be after `until`, or `signal` aborted. */
async function turn(until, signal) {
  for (;;) {
    if (signal?.aborted) return false;
    const now = clock(), at = Math.max(nextAt, coolUntil, now);
    if (at > until) return false;                        // no call starts after the budget, however slow the replies were
    if (at <= now) { nextAt = now + windowMs() / paceNow(); return true; }
    await sleep(at - now, signal);
  }
}

/** One JSON-RPC call, straight to the node (no retries: the pace is ours). Resolves to its reply, { result } or { error }. */
async function rpc(method, params, signal) {
  const ctl = new AbortController(), stop = () => ctl.abort();
  const timer = setTimeout(stop, 15_000);
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const res = await netFetch(NET.rpcUrl, {
      method: "POST", headers: { "content-type": "application/json" }, signal: ctl.signal,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    let body = null;
    try { body = await res.json(); } catch { /* not JSON */ }
    if (res.status === 429) return { error: { code: 429 } };
    if (!body || typeof body !== "object" || !("result" in body || "error" in body)) throw new Error(`The node answered ${res.status}`);
    return body;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

/**
 * Fetches the first transaction in `want` (in the order to read them) that no one has or is fetching, when the pace allows it by
 * `until`. Returns false when it sent nothing (out of time, aborted), "limited" when the node answered 429, else true.
 * A transaction the node did not serve goes into `missed`; a 429 pauses all reads and lowers the pace.
 */
async function fetchOne(want, until, signal, missed) {
  if (!(await turn(until, signal))) return false;
  // another read may have taken some of them while this one waited
  const s = want.find((x) => !txCache.has(x.signature) && !txFetching.has(x.signature));
  if (!s) return true;
  const job = rpc("getTransaction", [s.signature, { commitment: "confirmed", maxSupportedTransactionVersion: 0, encoding: "json" }], signal);
  txFetching.set(s.signature, job);
  let reply;
  try { reply = await job; }
  catch (err) { if (signal?.aborted) return false; throw err; }
  finally { if (txFetching.get(s.signature) === job) txFetching.delete(s.signature); }
  if (reply.error?.code === 429) {
    coolUntil = clock() + windowMs() * 8 / 7;
    pace = Math.max(Math.min(3, paceNow()), paceNow() - 2);   // down by two, to three at the least, never up
    calm = 0;
    return "limited";
  }
  // two windows' worth of calls without a 429: one more call per window, back up to the set pace
  if (paceNow() < paceSet() && ++calm >= 2 * paceNow()) { pace++; calm = 0; }
  if (reply.error) throw new Error(String(reply.error.message ?? `The node refused (${reply.error.code})`));
  const tx = reply.result;
  if (!tx || !tx.meta) { missed.add(s.signature); return true; }   // not served (yet): the next read asks again
  const data = ownLines(tx.meta.logMessages, NET.program);
  txCache.set(s.signature, { time: tx.blockTime ?? s.blockTime ?? null, data });
  return true;
}

/**
 * The "Program data:" lines that `program` itself logged, read off the call stack the logs describe ("Program X
 * invoke [n]" in, "Program X success" or "failed" out). Another program can name a pool in its own transaction and log
 * lines that look like the pool's events; those are not kept. (server/history.mjs does the same.)
 */
function ownLines(logs, program) {
  const ID = "[1-9A-HJ-NP-Za-km-z]{32,44}", inv = new RegExp(`^Program (${ID}) invoke \\[\\d+\\]$`), out = new RegExp(`^Program (${ID}) (success|failed)`);
  const stack = [], lines = [];
  for (const l of Array.isArray(logs) ? logs : []) {
    if (typeof l !== "string") continue;
    if (l.startsWith("Log truncated")) break;
    let m = inv.exec(l);
    if (m) { stack.push(m[1]); continue; }
    m = out.exec(l);
    if (m) { if (stack[stack.length - 1] === m[1]) stack.pop(); continue; }
    if (l.startsWith(PREFIX) && stack[stack.length - 1] === program) lines.push(l.slice(PREFIX.length));
  }
  return lines;
}

/* the kept transactions, per pool in localStorage: { signature: { t, d } }, for the 30 pools read last (version 2:
   only the pool program's own lines; version 1 kept every program's) */
const STORE = "nox.tx.2";
const storeKey = (pool) => `${STORE}.${NET.cluster ?? ""}.${NET.program}.${pool}`;
const loaded = new Set();
function storage() { try { return typeof window !== "undefined" && window.localStorage ? window.localStorage : null; } catch { return null; } }
let swept = false;
function loadStore(pool) {
  if (loaded.has(pool)) return;
  loaded.add(pool);
  if (!swept) {                                          // what version 1 kept is not trusted any more: it goes, once
    swept = true;
    try { const ls = storage(); if (ls) for (const k of Object.keys(ls)) if (k.startsWith("nox.tx.1.")) ls.removeItem(k); } catch { /* blocked */ }
  }
  try {
    const raw = storage()?.getItem(storeKey(pool));
    if (!raw) return;
    for (const [sig, v] of Object.entries(JSON.parse(raw))) {
      if (!txCache.has(sig) && v && Array.isArray(v.d) && v.d.every((x) => typeof x === "string")) {
        txCache.set(sig, { time: typeof v.t === "number" ? v.t : null, data: v.d });
      }
    }
  } catch { /* a broken entry is read again from the chain */ }
}
function saveStore(pool, ok) {
  const ls = storage();
  if (!ls) return;
  try {
    const out = {};
    for (const s of ok) { const v = txCache.get(s.signature); if (v) out[s.signature] = { t: v.time, d: v.data }; }
    const key = storeKey(pool), list = `${STORE}.pools`;
    let pools = [];
    try { pools = JSON.parse(ls.getItem(list) || "[]").filter((k) => typeof k === "string" && k !== key); } catch { /* start again */ }
    pools.push(key);
    while (pools.length > 30) ls.removeItem(pools.shift());
    ls.setItem(key, JSON.stringify(out));
    ls.setItem(list, JSON.stringify(pools));
  } catch { /* full or blocked: memory still has them */ }
}

/** A kept transaction's events, in the order its logs have them. */
async function eventsOf(sig) {
  if (!decoded.has(sig)) {
    const list = [];
    for (const b64 of txCache.get(sig).data) {
      try { const e = await decodeEvent(b64); if (e) list.push(e); } catch { /* not one of ours */ }
    }
    decoded.set(sig, list);
  }
  return decoded.get(sig);
}

/** Settles with `p`, or rejects after `ms` or when `signal` aborts. */
function bounded(p, ms, signal) {
  return new Promise((ok, no) => {
    const stop = (why) => { clearTimeout(t); signal?.removeEventListener("abort", aborted); no(new Error(why)); };
    const aborted = () => stop("Stopped");
    const t = setTimeout(() => stop("The node did not answer in time"), ms);
    p.catch(() => {});                                   // a late failure after the timeout or abort is nobody's
    if (signal?.aborted) return aborted();
    signal?.addEventListener("abort", aborted, { once: true });
    p.then((v) => { clearTimeout(t); signal?.removeEventListener("abort", aborted); ok(v); }, (e) => { clearTimeout(t); signal?.removeEventListener("abort", aborted); no(e); });
  });
}

/* the site's history server (/api/history): the pool's latest transactions with their event lines, in one call */
let historyDownUntil = 0;
async function fromServer(pool, limit, signal, at) {
  const mark = at ? `&at=${encodeURIComponent(String(at).slice(0, 120))}` : "";
  const res = await bounded(fetch(`${NET.historyUrl}&pool=${encodeURIComponent(pool)}&limit=${limit}${mark}`, { signal, cache: "no-store" }), 15_000, signal);
  if (!res.ok) {
    const err = new Error(`The history server answered ${res.status}`);
    // a busy public node: the server asks to be asked again in a few seconds, not to be left for a minute
    if (res.status === 503 && Number(res.headers.get("retry-after")) > 0) err.retryMs = Math.min(15, Number(res.headers.get("retry-after"))) * 1000;
    throw err;
  }
  const body = await res.json();
  if (!body || !Array.isArray(body.signatures) || !body.txs || typeof body.txs !== "object") throw new Error("Not a history");
  const signatures = body.signatures
    .filter((s) => s && typeof s.signature === "string")
    .map((s) => ({ signature: s.signature, blockTime: typeof s.blockTime === "number" ? s.blockTime : null, err: s.err ? true : null }));
  let added = 0;
  for (const s of signatures) {
    const v = body.txs[s.signature];
    if (!txCache.has(s.signature) && v && Array.isArray(v.d) && v.d.every((x) => typeof x === "string")) {
      txCache.set(s.signature, { time: typeof v.t === "number" ? v.t : s.blockTime, data: v.d });
      added++;
    }
  }
  return { signatures, added };
}

/**
 * The pool's recent history, read from the program's own logs (it needs nothing but an RPC), at the pace above.
 * With the site's server (NET.historyUrl) it is one call that brings the signatures and every transaction the server
 * has; without it, or when it fails (then for a minute, or for the few seconds a busy one asks), the signatures and
 * transactions are read here. `at` marks the
 * pool's state as the page last read it (its volume and paid fees, say): the server reads the list again for a new mark.
 * Looks back over the last `limit` transactions on the pool and fetches the ones not kept yet, until all are in,
 * `budgetMs` has passed, or `signal` aborts; `onProgress(result)` hears whenever what it would return changes.
 * The order: a few new transactions above kept ones (up to GAP) from the kept ones up, so the run grows without a
 * break; otherwise newest first, so a page read cold shows the latest trades first.
 *
 * Returns { events, have, total, pending, added, whole, complete, error }:
 *   events    oldest first, each with its time, signature and place in its transaction (n): the unbroken run of
 *             kept transactions from the newest one, or, under a few new ones not read yet, from the first kept one
 *             below them (so a partial read is one stretch, never one with holes)
 *   have      transactions in that run, of `total` that did not fail
 *   pending   new transactions above the run not read yet
 *   added     transactions this read put in (by any reader), a measure of its progress
 *   whole     the look back reached the pool's first transaction (fewer than `limit` on it)
 *   complete  have === total
 *   error     why it stopped early, when the node failed (it is then partial)
 *   waiting   the site's server (NET.historyUrl) gave what it has and is still fetching the rest: ask again shortly
 * Throws when the list of transactions itself cannot be read (in 20 s), or `signal` aborts before it is.
 */
export async function readHistory(mint, { limit = 100, budgetMs = Infinity, signal, onProgress, at } = {}) {
  if (signal?.aborted) throw new Error("Stopped");
  const mintKey = new PublicKey(mint).toBase58(), pool = poolAddress(mint).toBase58();
  loadStore(pool);
  let sigs = null, served = null;
  if (NET.historyUrl && Date.now() >= historyDownUntil) {
    try { served = await fromServer(pool, limit, signal, at); sigs = served.signatures; }
    catch (err) { if (signal?.aborted) throw err; historyDownUntil = Date.now() + (err.retryMs ?? 60_000); }
  }
  if (!sigs) sigs = await bounded(conn().getSignaturesForAddress(new PublicKey(pool), { limit }), 20_000, signal);
  const ok = sigs.filter((s) => !s.err);
  const whole = sigs.length < limit;
  const until = clock() + budgetMs;
  const missed = new Set();
  const kept = () => ok.reduce((n, s) => n + (txCache.has(s.signature) ? 1 : 0), 0), keptBefore = kept();
  let error = null, shown = null, refused = 0, fetched = 0, from = -1;

  // where the run starts: the newest transaction, or, under up to GAP new ones, the kept stretch starting near the top
  // that reaches furthest back. Once this read has a run, its start only moves up, one kept transaction at a time, so
  // what it hands over never shrinks
  function pick() {
    let best = -1, end = -1;
    for (let i = 0; i <= Math.min(GAP, ok.length - 1); i++) {
      if (!txCache.has(ok[i].signature) || (i > 0 && txCache.has(ok[i - 1].signature))) continue;
      let j = i;
      while (j + 1 < ok.length && txCache.has(ok[j + 1].signature)) j++;
      if (j > end) { best = i; end = j; }
    }
    return best;                                         // -1: nothing kept near the top, so newest first
  }
  function start() {
    if (from < 0 || !txCache.has(ok[from].signature)) {
      from = pick();
      if (from < 0) return 0;
    }
    while (from > 0 && txCache.has(ok[from - 1].signature)) from--;
    return from;
  }
  // new ones above the run from the run up, then the rest newest first
  function order() {
    const at = start();
    const list = at > 0 ? [...ok.slice(0, at).reverse(), ...ok.slice(at)] : ok;
    return list.filter((s) => !txCache.has(s.signature) && !missed.has(s.signature));
  }
  async function result() {
    const at = start(), txs = [];
    for (let i = at; i < ok.length && txCache.has(ok[i].signature); i++) txs.push({ s: ok[i], list: await eventsOf(ok[i].signature) });
    const events = [];
    for (let i = txs.length - 1; i >= 0; i--) {
      const { s, list } = txs[i], time = s.blockTime ?? txCache.get(s.signature).time;
      list.forEach((e, n) => { if (String(e.mint) === mintKey) events.push({ ...e, time, signature: s.signature, n }); });
    }
    const complete = txs.length === ok.length;
    return { events, have: txs.length, total: ok.length, pending: at, added: (served ? served.added : 0) + kept() - keptBefore, whole, complete, error,
      waiting: Boolean(served) && !complete };       // the site's server is still fetching the rest
  }

  if (onProgress) {
    // what is kept already shows at once, before the first call
    const r = await result();
    if (r.have) { shown = `${r.pending}:${r.have}`; try { onProgress(r); } catch { /* the page's own problem */ } }
  }
  for (;;) {
    if (served || signal?.aborted) break;              // the site's server fetches them: they are asked of it again later
    const want = order();
    if (!want.length) break;
    const free = want.filter((s) => !txFetching.has(s.signature));
    if (!free.length) {
      // all of them are being fetched by another read: wait for one of those calls
      await Promise.race(want.map((s) => txFetching.get(s.signature)).filter(Boolean).map((p) => p.catch(() => null)));
      continue;
    }
    let went;
    try { went = await fetchOne(free, until, signal, missed); }
    catch (err) { error = String(err?.message ?? err); break; }
    if (!went) break;
    // a node that keeps refusing after the pauses is out of reach for now
    if (went === "limited") { if (++refused >= 5) { error = "The node kept answering 429 (too many requests)"; break; } continue; }
    refused = 0;
    if (++fetched % 6 === 0) saveStore(pool, ok);   // a page closed partway keeps what it read
    if (onProgress) {
      const r = await result(), key = `${r.pending}:${r.have}`;
      if (key !== shown) { shown = key; try { onProgress(r); } catch { /* the page's own problem */ } }
    }
  }
  saveStore(pool, ok);
  return result();
}

/**
 * The whole recent history at once (see readHistory), oldest first. A transaction the node did not serve yet is asked
 * for again, up to three reads; throws if the node failed or the history is still not all in.
 */
export async function history(mint, { limit = 100 } = {}) {
  let r = null;
  for (let i = 0; i < 10 && !(r && r.complete); i++) {
    if (r && r.waiting) await sleep(2000);             // the site's server is still fetching
    else if (i >= 3) break;
    r = await readHistory(mint, { limit });
    if (r.error) throw new Error(r.error);
  }
  if (!r.complete) throw new Error(`The node served ${r.have} of the ${r.total} transactions`);
  return r.events;
}

/**
 * The virtual SOL the curve counted after a trade: the pool's, except after the graduation of a pool that graduated
 * under the first rules (burned > 0), whose virtual SOL went then.
 */
export const tradeVirtual = (e, pool) => (isLegacy(pool) && e.graduated ? 0n : pool.virtualSol);

/** Price points for a chart, from the trades: { time, price } with price in SOL per token. */
export function pricePoints(events, pool) {
  return events.filter((e) => e.kind === "trade").map((e) => {
    const r = { virtualSol: tradeVirtual(e, pool), realSol: e.realSol, tokens: e.tokenReserve };
    return { time: e.time, price: priceOf(r).price, buy: e.buy, sol: e.sol, tokens: e.tokens, trader: e.trader, signature: e.signature };
  });
}

/* ---------------- Building transactions ---------------- */

async function ix(name, keys, ...data) {
  return new TransactionInstruction({ programId: program(), keys, data: Buffer.from(concat(await disc("global", name), ...data)) });
}

function openAccount(payer, owner, mint) {
  return new TransactionInstruction({
    programId: ATA_PROGRAM,
    keys: [
      meta(payer, { signer: true, writable: true }), meta(ata(owner, mint), { writable: true }), meta(owner), meta(mint),
      meta(SystemProgram.programId), meta(TOKEN_2022),
    ],
    data: Buffer.from([1]),
  });
}

/**
 * Jito's "don't front" mark: a bundle holding a transaction that names an account starting with "jitodontfront" is
 * refused by Jito's block engine unless that transaction comes first in it, so nobody can bundle a trade ahead of
 * yours through Jito. It covers Jito's engine only, not every way to order a block: never call it "anti-MEV". The
 * account needn't exist; read-only. The pool ignores accounts after its own when a coin has no hook.
 */
export const DONT_FRONT = new PublicKey("jitodontfront111111111111111111111111111111");

function swapKeys(pool, trader) {
  return [
    meta(trader, { signer: true, writable: true }), meta(pool.address, { writable: true }),
    meta(pool.mint, { writable: true }), meta(pool.vault, { writable: true }),
    meta(ata(trader, pool.mint), { writable: true }), meta(TOKEN_2022), meta(SystemProgram.programId),
    meta(DONT_FRONT),
  ];
}

const minus = (amount, bps) => amount * (10_000n - BigInt(bps)) / 10_000n;
const toLamports = (sol) => BigInt(Math.round(Number(sol) * 1e9));
const toUnits = (tokens) => BigInt(Math.round(Number(tokens) * 1e6));

/** A buy of `sol` SOL (fee included) for `owner`. Returns the transaction and its quote. */
export async function buildBuy({ pool, owner, sol, slippageBps = 100 }) {
  owner = new PublicKey(owner);
  const lamports = toLamports(sol);
  const quote = quoteBuy(pool, lamports, pool.feeBps);
  const minOut = minus(quote.tokensOut, slippageBps);
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 80_000 }),   // a first buy that opens the account took up to 61k (with the first rules' burn)
    openAccount(owner, owner, pool.mint),
    await ix("buy", swapKeys(pool, owner), u64(lamports), u64(minOut)),
  );
  return { tx, signers: [], quote: { ...quote, minOut } };
}

export async function buildSell({ pool, owner, tokens, slippageBps = 100 }) {
  owner = new PublicKey(owner);
  const units = typeof tokens === "bigint" ? tokens : toUnits(tokens);
  const quote = quoteSell(pool, units, pool.feeBps);
  const minOut = minus(quote.solOut, slippageBps);
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 40_000 }),
    await ix("sell", swapKeys(pool, owner), u64(units), u64(minOut)),
  );
  return { tx, signers: [], quote: { ...quote, minOut } };
}

/**
 * A claim of the fees a pool owes. As the creator (`creator: true`, the default): `owner` must be the pool's creator,
 * signs, and is paid. As the platform: the SOL goes to the treasury written into the pool, whoever sends it
 * (`owner` only pays the network fee). Returns the transaction and the lamports it would pay.
 */
export async function buildClaim({ pool, owner, creator = true }) {
  owner = new PublicKey(owner);
  const keys = creator
    ? [meta(owner, { signer: true, writable: true }), meta(pool.address, { writable: true })]
    : [meta(pool.address, { writable: true }), meta(new PublicKey(pool.treasury), { writable: true })];
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 20_000 }),
    await ix(creator ? "claim_creator_fees" : "claim_treasury_fees", keys),
  );
  return { tx, signers: [], amount: creator ? pool.creatorFees : pool.treasuryFees };
}

/* The opening batch: commit SOL to a seat until the last minute, take some back until the window closes, settle once
   it is over (anyone, one buy with all of it), then each seat claims its share of the tokens, or its SOL back. */

const SETTLE_UNITS = 60_000, SEAT_CLAIM_UNITS = 80_000;   // the seat claim's with its token account opened, whose bump search varies by wallet

const commitIx = (pool, owner, lamports) => ix("commit", [
  meta(owner, { signer: true, writable: true }), meta(new PublicKey(pool), { writable: true }),
  meta(seatAddress(pool, owner), { writable: true }), meta(SystemProgram.programId),
], u64(lamports));

/** `sol` SOL into `owner`'s seat in the pool's opening batch. */
export async function buildCommit({ pool, owner, sol }) {
  owner = new PublicKey(owner);
  const lamports = typeof sol === "bigint" ? sol : toLamports(sol);
  // the program looks for the seat's bump on every commit, 1,500 units a try: 50,000 covers 23 tries past the first
  // (30,000 covered 10, and failed every time for about one coin and wallet pair in 2,000)
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 50_000 }), await commitIx(pool.address, owner, lamports));
  return { tx, signers: [], lamports };
}

/** `sol` SOL back out of `owner`'s seat (all of it closes the seat). */
export async function buildWithdraw({ pool, owner, sol }) {
  owner = new PublicKey(owner);
  const lamports = typeof sol === "bigint" ? sol : toLamports(sol);
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: 20_000 }),
    await ix("withdraw", [
      meta(owner, { signer: true, writable: true }), meta(pool.address, { writable: true }), meta(seatAddress(pool.address, owner), { writable: true }),
    ], u64(lamports)),
  );
  return { tx, signers: [], lamports };
}

/**
 * A seat's claim, after its token account is opened (idempotent) when the batch bought (`bought`). On a refund the
 * account is not opened and the program does not touch it, but it is still passed, writable, in its place in the
 * claim's accounts.
 */
async function seatClaimIxs(pool, owner, bought) {
  const claim = await ix("claim_seat", [
    meta(owner, { signer: true, writable: true }), meta(pool.address, { writable: true }),
    meta(seatAddress(pool.address, owner), { writable: true }), meta(pool.mint), meta(pool.vault, { writable: true }),
    meta(ata(owner, pool.mint), { writable: true }), meta(TOKEN_2022),
  ]);
  return bought ? [openAccount(owner, owner, pool.mint), claim] : [claim];
}

/**
 * Whether a settle of the pool is sure to buy nothing, from the pool and the cluster's clock read again together (one
 * call, so one slot): its batch still open with less than OPENING.minBatch in it, read in the window's last minute or
 * after, when SOL only comes out of the seats. Anything else, a failed read included, is not sure.
 */
async function refundsForSure(pool) {
  try {
    const [info, clock] = await conn().getMultipleAccountsInfo([new PublicKey(pool.address), CLOCK]);
    if (!info || !clock || clock.data.length < 40) return false;
    const o = parsePool(new PublicKey(pool.address), info.data).opening, now = Number(new Reader(clock.data, 32).i64());
    return !!o && o.state === "open" && now >= o.opensAt - OPENING.lockSecs && o.sol < OPENING.minBatch;
  } catch { return false; }
}

/**
 * Ends a batch whose window is over; whoever sends it only pays the network fee. With `claimFor` (a wallet with a seat,
 * which then signs), the same transaction claims that seat too, its token account opened first (idempotent) unless the
 * settle is sure to buy nothing (refundsForSure, read here). `pool` does not decide it: it may have been read before
 * the last SOL went in or out. When the read is not sure the account is opened, for nothing on a refund (it stays the
 * owner's).
 */
export async function buildSettle({ pool, claimFor }) {
  const settle = await ix("settle", [
    meta(pool.address, { writable: true }), meta(pool.mint, { writable: true }), meta(pool.vault, { writable: true }), meta(TOKEN_2022),
  ]);
  if (!claimFor) return { tx: new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: SETTLE_UNITS }), settle), signers: [] };
  // the seat claim's units cover its token account's opening, so the sum covers a settle with a claim either way
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: SETTLE_UNITS + SEAT_CLAIM_UNITS }),
    settle,
    ...(await seatClaimIxs(pool, new PublicKey(claimFor), !(await refundsForSure(pool)))),
  );
  return { tx, signers: [] };
}

/** `owner`'s share of the batch's tokens into their account (opened if it is not), or, after a refund, their SOL back. */
export async function buildSeatClaim({ pool, owner }) {
  owner = new PublicKey(owner);
  const tx = new Transaction().add(
    ComputeBudgetProgram.setComputeUnitLimit({ units: SEAT_CLAIM_UNITS }),
    ...(await seatClaimIxs(pool, owner, pool.opening?.state === "settled")),
  );
  return { tx, signers: [] };
}

/** What a seat of `lamports` would get if the batch settled with `total` lamports in it (its own included). */
export function quoteSeat(pool, lamports, total) {
  lamports = BigInt(lamports); total = BigInt(total);
  if (total < OPENING.minBatch || lamports <= 0n) return { tokens: 0n, refund: true };
  const q = quoteBuy({ ...pool, realSol: 0n, tokens: SUPPLY, graduated: false }, total, pool.feeBps);
  return { tokens: q.tokensOut * lamports / total, refund: false, batch: q };
}

/** Lamports as SOL in words: whole SOL with thousands commas, up to 9 decimals, no trailing zeros. */
function solWords(lamports) {
  const whole = (lamports / LAMPORTS).toString().replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const frac = (lamports % LAMPORTS).toString().padStart(9, "0").replace(/0+$/, "");
  return frac ? `${whole}.${frac}` : whole;
}
const pct = (bps) => String(bps / 100);

/**
 * Why the program would refuse these launch settings: one plain sentence per broken bound, as
 * { field, message } (field: virtualSol, graduationMcap or feeBps); empty when they are fine.
 * Lamports as BigInt (a safe whole Number works too), the fee in basis points, and the config's
 * lowest fee (Config.minFeeBps; 0 checks the program's own bounds alone). The graduation market
 * cap is checked against the virtual SOL once that is within its bounds, as the program does.
 */
export function launchProblems({ virtualSol = LAUNCH.virtualSol, graduationMcap = LAUNCH.graduationMcap, feeBps = LAUNCH.feeBps } = {}, minFeeBps = 0) {
  const lam = (x) => (typeof x === "bigint" ? x : Number.isSafeInteger(x) ? BigInt(x) : null);
  const v = lam(virtualSol), m = lam(graduationMcap), fee = feeBps, out = [];
  const add = (field, message) => out.push({ field, message });
  let vOk = false;
  if (v === null) add("virtualSol", "The virtual SOL must be a whole number of lamports");
  else if (v < BOUNDS.minVirtualSol) add("virtualSol", `The virtual SOL must be at least ${solWords(BOUNDS.minVirtualSol)} SOL`);
  else if (v > BOUNDS.maxVirtualSol) add("virtualSol", `The virtual SOL can be at most ${solWords(BOUNDS.maxVirtualSol)} SOL`);
  else vOk = true;
  if (m === null) add("graduationMcap", "The graduation market cap must be a whole number of lamports");
  else if (vOk && m < v * BOUNDS.minMultiple) {
    add("graduationMcap", `The graduation market cap must be at least ${BOUNDS.minMultiple}× the virtual SOL (${solWords(v * BOUNDS.minMultiple)} SOL)`);
  } else if (vOk && m > v * BOUNDS.maxMultiple) {
    add("graduationMcap", `The graduation market cap can be at most ${BOUNDS.maxMultiple}× the virtual SOL (${solWords(v * BOUNDS.maxMultiple)} SOL)`);
  }
  if (!Number.isInteger(fee) || fee < 0) add("feeBps", "The fee must be a whole number of basis points");
  else if (fee < minFeeBps) add("feeBps", `The fee must be at least ${pct(minFeeBps)}%, the lowest the config allows`);
  else if (fee > BOUNDS.maxFeeBps) add("feeBps", `The fee can be at most ${pct(BOUNDS.maxFeeBps)}%`);
  return out;
}

function settingsError(problems) {
  return Object.assign(new Error(problems.map((p) => p.message).join(". ")), { problems });
}

/**
 * A launch, and optionally the creator's first buy in the same transaction. The settings are
 * optional: virtualSol and graduationMcap in lamports (BigInt), feeBps in basis points, each
 * LAUNCH's when left out. Settings outside the program's bounds (launchProblems) throw before
 * anything is built, with one sentence per broken bound in the message and the list in
 * error.problems. The coin's address is the program's for the creator and `salt` (random when left out), so only
 * the creator signs.
 */
export async function buildLaunch({
  creator, name, symbol, uri = "", firstBuySol = 0, maxLaunchFee, salt = randomSalt(), openingSecs = 0,
  virtualSol = LAUNCH.virtualSol, graduationMcap = LAUNCH.graduationMcap, feeBps = LAUNCH.feeBps,
}) {
  openingSecs = Number(openingSecs) || 0;
  if (openingSecs && !(openingSecs >= OPENING.minSecs && openingSecs <= OPENING.maxSecs)) {
    throw new Error("The opening window must be 2 to 15 minutes, or none");
  }
  creator = new PublicKey(creator);
  salt = BigInt(salt);
  const mint = mintAddress(creator, salt);
  const settings = { virtualSol, graduationMcap, feeBps };
  let problems = launchProblems(settings);
  if (problems.length) throw settingsError(problems);
  const config = await readConfig();
  if (!config) throw new Error("The program has no config yet");
  problems = launchProblems(settings, config.minFeeBps);
  if (problems.length) throw settingsError(problems);
  virtualSol = BigInt(virtualSol);
  graduationMcap = BigInt(graduationMcap);
  const pool = poolAddress(mint);
  const vault = ata(pool, mint);
  const gradSol = graduationSol(virtualSol, graduationMcap);
  const args = concat(
    str(name), str(symbol), str(uri), u64(virtualSol), u64(graduationMcap), u16(feeBps),
    u64(maxLaunchFee ?? config.launchFee), u64(salt), u32(openingSecs),
  );
  const launch = await ix("launch", [
    meta(creator, { signer: true, writable: true }), meta(mint, { writable: true }),
    meta(configAddress()), meta(pool, { writable: true }), meta(vault, { writable: true }),
    meta(config.treasury, { writable: true }), meta(TOKEN_2022), meta(ATA_PROGRAM), meta(SystemProgram.programId),
  ], args);
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }), launch);
  let quote = null, opening = null;
  if (openingSecs) {
    // a batch: nobody buys before it settles, the creator's SOL takes a seat like anyone's
    const lamports = toLamports(firstBuySol);
    if (lamports > 0n && lamports < OPENING.minCommit) throw new Error("A seat in the opening batch takes at least 0.001 SOL");
    if (lamports > 0n) tx.add(await commitIx(pool, creator, lamports));
    opening = { secs: openingSecs, commit: lamports };
  } else if (Number(firstBuySol) > 0) {
    const opening = {
      address: pool, mint, vault, feeBps, virtualSol, realSol: 0n, tokens: SUPPLY, graduationSol: gradSol, graduationMcap,
      graduated: false, burned: 0n, poolShareBps: POOL_SHARE_BPS, treasuryShareBps: config.treasuryShareBps,
    };
    const buy = await buildBuy({ pool: opening, owner: creator, sol: firstBuySol });
    tx.add(...buy.tx.instructions.slice(1));
    quote = buy.quote;
  }
  return {
    tx, signers: [], mint, salt, pool, quote, opening,
    settings: { virtualSol, graduationMcap, feeBps, graduationSol: gradSol },
    canLaunch: config.launchesOpen || config.admin.equals(creator) || config.launcher.equals(creator),
  };
}

/* ---------------- Simulating and sending ---------------- */

/**
 * The priority fee, set on every transaction as it is prepared (prepare, below), never in a builder: buildLaunch reuses
 * buildBuy's instructions, and a transaction with two compute unit prices fails. The price is in micro-lamports per
 * compute unit. For each of its recent blocks (up to 150) the node tells one number (getRecentPrioritizationFees): the
 * lowest price paid in the block, or, when higher, the lowest paid by its transactions that wrote one of the accounts
 * asked about (the transaction's writable ones). It is a minimum, not what most paid, and most blocks say 0: some
 * transaction in them paid nothing. So the price is the `percentile`th of the blocks that say more than 0, at least `floor`, and at
 * most what keeps the priority fee, the price times the transaction's compute unit limit, within `maxLamports` (0.0001
 * SOL). When no recent block says more than 0, or the node says nothing within `waitMs`, refuses the call (a server
 * from before it allowed it) or tells of no blocks, the price is the floor: a failed read pays what a quiet one does.
 * On devnet, where nobody competes for a block, the price is 0 and the node is not asked (the devnet checks count fees
 * to the lamport). One reading serves `keepMs`: a simulation and the send after it ask once.
 */
export const PRIORITY = { percentile: 75, floor: 50_000, maxLamports: 100_000, waitMs: 2_000, keepMs: 10_000 };

const BUDGET_LIMIT = 2, BUDGET_PRICE = 3;                // the compute budget program's instruction tags
const isBudget = (ins, tag) => ins.programId.equals(ComputeBudgetProgram.programId) && ins.data[0] === tag;

/** The compute units `tx` asks for: its own limit, or else the most the runtime would give it (200,000 an instruction). */
function unitLimit(tx) {
  const set = tx.instructions.find((ins) => isBudget(ins, BUDGET_LIMIT) && ins.data.length >= 5);
  if (set) return Math.max(1, new DataView(set.data.buffer, set.data.byteOffset, set.data.byteLength).getUint32(1, true));
  const others = tx.instructions.filter((ins) => !ins.programId.equals(ComputeBudgetProgram.programId)).length;
  return Math.min(1_400_000, 200_000 * Math.max(1, others));
}

const feeSeen = new Map();                               // writable accounts -> { at, price }
/**
 * The percentile of the recent blocks that took a price for these accounts (more than 0), in micro-lamports per unit;
 * 0 when none did, or when the node did not say.
 */
async function recentPrice(accounts) {
  const key = accounts.join(" "), kept = feeSeen.get(key);
  if (kept && Date.now() - kept.at < PRIORITY.keepMs) return kept.price;
  const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), PRIORITY.waitMs);
  let price = 0;
  try {
    const { result } = await rpc("getRecentPrioritizationFees", [accounts], ctl.signal);
    const paid = (Array.isArray(result) ? result : []).map((x) => x?.prioritizationFee).filter((x) => typeof x === "number" && x > 0);
    paid.sort((a, b) => a - b);
    if (paid.length) price = paid[Math.ceil(paid.length * PRIORITY.percentile / 100) - 1];
  } catch { /* no answer in time, or not a node's: the floor */ } finally { clearTimeout(timer); }
  for (const [k, v] of feeSeen) if (Date.now() - v.at >= PRIORITY.keepMs) feeSeen.delete(k);
  feeSeen.set(key, { at: Date.now(), price });
  return price;
}

/** The compute unit price for `tx`: 0 on devnet; elsewhere the node's reading, held between the floor and the cap. */
async function priceFor(tx) {
  if (NET?.cluster === "devnet") return 0;
  const writable = new Set([tx.feePayer.toBase58()]);
  for (const ins of tx.instructions) for (const k of ins.keys) if (k.isWritable) writable.add(k.pubkey.toBase58());
  const seen = await recentPrice([...writable].slice(0, 128));   // the node takes 128 accounts at most
  const cap = Math.floor(PRIORITY.maxLamports * 1_000_000 / unitLimit(tx));
  return Math.min(cap, Math.max(PRIORITY.floor, Math.floor(seen)));
}

// the price instructions prepare put in: a transaction prepared again (a simulation, then its send) gets its price read
// again in the same place, not a second one
const ownPrice = new WeakSet();

/**
 * Sets a built transaction's fee payer, blockhash and priority fee (PRIORITY), and its own signers' signatures. A
 * compute unit price its builder or caller put in is kept as it is, and no other is added.
 */
async function prepare(built, feePayer) {
  const tx = built.tx;
  tx.feePayer = new PublicKey(feePayer);
  const at = tx.instructions.findIndex((ins) => isBudget(ins, BUDGET_PRICE));
  const ours = at < 0 || ownPrice.has(tx.instructions[at]);
  const [{ blockhash, lastValidBlockHeight }, price] = await Promise.all([conn().getLatestBlockhash(), ours ? priceFor(tx) : null]);
  if (ours) {
    const ins = ComputeBudgetProgram.setComputeUnitPrice({ microLamports: price });
    ownPrice.add(ins);
    // last, so the other instructions keep their places (a failure on chain names its instruction by its place)
    if (at < 0) tx.instructions.push(ins); else tx.instructions[at] = ins;
  }
  tx.recentBlockhash = blockhash;
  if (built.signers.length) tx.partialSign(...built.signers);
  return lastValidBlockHeight;
}

/** Runs a built transaction without signing for the wallet: { ok, logs, units, error }. */
export async function simulate(built, feePayer) {
  await prepare(built, feePayer);
  // Signatures are not checked in a simulation, so the wallet's missing one does not matter.
  const sim = await conn().simulateTransaction(built.tx);
  return { ok: !sim.value.err, logs: sim.value.logs ?? [], units: sim.value.unitsConsumed, error: sim.value.err && explain(sim.value, built.tx) };
}

/**
 * Has the wallet sign, sends, and waits for confirmation. Returns the signature. `before(raw)`, when given, runs once
 * the wallet has signed and before anything is sent, on the bytes to be sent: if it throws, nothing is.
 */
export async function send(built, wallet, { before } = {}) {
  const height = await prepare(built, wallet.publicKey);
  const signed = await wallet.signTransaction(built.tx);
  const raw = signed.serialize();
  const signature = base58(signed.signature);
  if (before) await before(raw);
  try {
    await conn().sendRawTransaction(raw, { skipPreflight: false });
  } catch (err) {
    const m = String(err?.message ?? err);
    // it was there already (a resend through the public node, say), or the answer was lost on the way and it may well
    // have gone through: either way, wait for it. Anything else is a refusal before it was sent: a failed simulation
    // (the page explains the program's error), a 4xx from the site's server
    if (!/already been processed/i.test(m) && !/^5\d\d\b|fetch|network|timed? ?out|ECONN|socket|aborted/i.test(m)) throw err;
  }
  // explain reads what was sent: a wallet may add instructions as it signs, which moves the failing one's index
  await confirm(signature, height, raw, signed);
  return signature;
}

/**
 * Waits for a sent transaction by asking for its status once a second (no websocket: the site's server is plain HTTP).
 * It is sent again, up to three times, while it has not landed, and given up once its blockhash has expired. One that
 * landed and failed throws with the program's reason in words (`reason`): the node's own check passed it before it was
 * sent, so it lost a race on the way (the batch's clock edges, a settle someone else sent first). Each ask has
 * CONFIRM_ASK_MS, and the whole wait CONFIRM_MS (the blockhash runs out well before): when the node stops answering it
 * throws with the signature and `unconfirmed`, as it may have landed.
 */
const CONFIRM_MS = 120_000, CONFIRM_ASK_MS = 15_000;
async function confirm(signature, lastValidBlockHeight, raw, tx) {
  const failed = (err) => {
    let reason = explain({ err }, tx);
    // explain's last word speaks of a simulation, and this one landed: name the network's own error instead
    if (reason === "The transaction would fail") {
      const name = typeof err === "string" ? err : typeof err?.InstructionError?.[1] === "string" ? err.InstructionError[1] : null;
      reason = name ? `The network refused it (${name})` : "The network refused it";
    }
    return Object.assign(new Error(`The transaction failed on chain: ${reason}`), { signature, reason });
  };
  const landed = (st) => st && (st.confirmationStatus === "confirmed" || st.confirmationStatus === "finalized");
  const ask = (p) => bounded(p, CONFIRM_ASK_MS), until = Date.now() + CONFIRM_MS;
  let resent = 0;
  for (let i = 1; ; i++) {
    await sleep(1000);
    if (Date.now() > until) throw Object.assign(new Error("The transaction was not confirmed in time"), { signature, unconfirmed: true });
    let st = null;
    try { st = (await ask(conn().getSignatureStatuses([signature]))).value[0]; } catch { /* asked again in a second */ }
    if (st?.err) throw failed(st.err);
    if (landed(st)) return;
    if (i % 4 !== 0) continue;
    let height = 0;
    try { height = await ask(conn().getBlockHeight("confirmed")); } catch { /* asked again later */ }
    if (height > lastValidBlockHeight) {
      // one last look, in the node's history too, before calling it lost
      try { st = (await ask(conn().getSignatureStatuses([signature], { searchTransactionHistory: true }))).value[0]; } catch { st = null; }
      if (st?.err) throw failed(st.err);
      if (landed(st)) return;
      throw Object.assign(new Error("The transaction expired before it landed"), { signature });
    }
    if (resent < 3) { resent++; try { await ask(conn().sendRawTransaction(raw, { skipPreflight: true, maxRetries: 0 })); } catch { /* it may have landed */ } }
  }
}

/* ---------------- Errors in plain words ---------------- */

/**
 * The program's errors (PoolError in lib.rs, numbered from 7000), in order, each by its name there and in the site's
 * words. check-opening.mjs holds the names and their order against lib.rs.
 */
export const POOL_ERRORS = [
  ["NotUpgradeAuthority", "Only the program's upgrade authority can create the config"],
  ["LaunchesClosed", "Launches are open to the team only for now"],
  ["OutOfBounds", "A number is outside what the program allows"],
  ["LaunchFeeTooHigh", "The launch fee changed; try again"],
  ["MetadataTooLong", "Name, symbol or link is too long"],
  ["MintTaken", "That coin address is taken; try again"],
  ["MintMismatch", "The new coin did not come out as expected"],
  ["WrongAccount", "An account is not the one this pool expects"],
  ["Slippage", "The price moved past your limit"],
  ["ZeroAmount", "Too small to trade"],
  ["MathOverflow", "Arithmetic overflow"],
  ["PoolAsBuyer", "Tokens can't be bought into the pool's own account"],
  ["NothingToClaim", "Nothing to claim"],
  ["Insolvent", "The pool would hold less SOL than it owes"],
  ["UnsafeBuyerAccount", "That token account can't receive this coin; use a fresh wallet account"],
  ["UnusableTreasury", "The treasury must be a funded wallet"],
  ["BadOpening", "The opening window must be 2 to 15 minutes, or none"],
  // a commit, a withdrawal or a settle after the settle, or any of them on a coin that opened at once
  ["NoOpening", "The opening batch was settled already, or this coin never had one"],
  ["OpeningClosed", "The opening batch has closed"],
  ["OpeningLocked", "Seats close in the opening batch's last minute"],
  ["OpeningNotOver", "The opening batch is still open"],
  ["NotOpenYet", "Buying opens once the opening batch is settled"],
];

/** Whether instruction `i` of `tx` is the pool's sell (its tag is cached once a sell was built). */
function isSell(tx, i) {
  const ins = tx?.instructions?.[i], tag = discCache.get("global:sell");
  try { return !!(ins && tag && ins.programId.equals(program()) && tag.every((x, k) => ins.data[k] === x)); } catch { return false; }
}

/**
 * A failure in plain words: a simulation's value (its err and logs), { err } (a landed transaction's status), or an
 * error's text. `tx`, the transaction that failed, tells what a shortfall was of when no logs say it.
 */
export function explain(errorOrSim, tx) {
  const text = JSON.stringify(errorOrSim?.err ?? errorOrSim ?? "");
  const logs = Array.isArray(errorOrSim?.logs) ? errorOrSim.logs.join("\n") : "";
  const custom = text.match(/"Custom":(\d+)/);
  if (custom) {
    const code = Number(custom[1]), at = Number((text.match(/"InstructionError":\[(\d+)/) ?? [])[1]);
    if (code >= 7000 && code < 7000 + POOL_ERRORS.length) return POOL_ERRORS[code - 7000][1];
    // Anchor's: arguments it could not read (102), a signer or seeds it did not expect (2002, 2006). From this site
    // they mean the page and the program are not the same version (an open tab from before an upgrade, say)
    if (code === 102 || code === 2002 || code === 2006) return "The site and the program are on different versions: reload the page";
    // 1: the System Program ran out of the wallet's lamports, or Token-2022 out of its tokens, inside whichever
    // instruction called it. Of this site's transactions only a sell moves the wallet's own tokens
    if (code === 1) return /insufficient funds/i.test(logs) || (!/insufficient lamports/i.test(logs) && isSell(tx, at)) ? "Not enough tokens" : "Not enough SOL";
    // Anchor's AccountNotInitialized: in this site's transactions only a seat can be missing (a withdrawal or a claim
    // after the seat closed)
    if (code === 3012 && (!/caused by account: /.test(logs) || /caused by account: seat\b/.test(logs))) {
      return "This wallet has no seat in the batch: it was claimed or emptied already, or never taken";
    }
    return `Program error ${code}`;
  }
  if (text.includes("InsufficientFunds") || /insufficient lamports/i.test(text + logs)) return "Not enough SOL";
  if (text.includes("ComputationalBudgetExceeded")) return "It needs more compute than this site set aside for it";
  // a fee payer with no lamports has no account at all
  if (text.includes("AccountNotFound")) return "This wallet has no SOL yet, and it needs a little for the network fee";
  // the transaction's blockhash is read before the wallet opens, and lasts about a minute
  if (/blockhash ?not ?found/i.test(text)) return "The wallet's approval ran out of time (it lasts about a minute), so nothing was sent: try again";
  return "The transaction would fail";
}

/* ---------------- Wallets ---------------- */

/** Injected wallets the page can talk to, by name. */
export function wallets() {
  const w = typeof window !== "undefined" ? window : {};
  const found = [];
  if (w.phantom?.solana?.isPhantom) found.push({ name: "Phantom", provider: w.phantom.solana });
  if (w.solflare?.isSolflare) found.push({ name: "Solflare", provider: w.solflare });
  if (w.backpack?.solana) found.push({ name: "Backpack", provider: w.backpack.solana });
  if (!found.length && w.solana) found.push({ name: "Wallet", provider: w.solana });
  return found;
}

/** Connects to the first wallet found, or the named one. Returns { name, publicKey, signTransaction, disconnect }. */
export async function connect(name) {
  const list = wallets();
  const pick = (name && list.find((w) => w.name === name)) || list[0];
  if (!pick) throw new Error("No Solana wallet found in this browser");
  const res = await pick.provider.connect();
  const publicKey = new PublicKey((res?.publicKey ?? pick.provider.publicKey).toString());
  return {
    name: pick.name,
    publicKey,
    signTransaction: (tx) => pick.provider.signTransaction(tx),
    disconnect: () => pick.provider.disconnect?.(),
  };
}

/* ---------------- Small helpers for pages ---------------- */

const ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
function base58(bytes) {
  let n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  let s = "";
  while (n > 0n) { s = ALPHABET[Number(n % 58n)] + s; n /= 58n; }
  for (const b of bytes) { if (b !== 0) break; s = "1" + s; }
  return s;
}

export const short = (key) => { const s = key.toString(); return `${s.slice(0, 4)}…${s.slice(-4)}`; };
export const sol = (lamports) => Number(lamports) / 1e9;
export const tokens = (units) => Number(units) / 1e6;
export { PublicKey, Keypair, Transaction };
