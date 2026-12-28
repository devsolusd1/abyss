// Checks the site's server (rpc.mjs, history.mjs, price.mjs, birth.mjs, pools.mjs, files.mjs) against fake nodes on this machine.
// Nothing touches a real cluster.
//
//   node server/check.mjs        (from the repo root; site/chain must have its node_modules, for a real transaction)

import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";
import { handleRpc, programsOf } from "./rpc.mjs";
import { handleHistory } from "./history.mjs";
import { CLUSTERS, addressBytes, publicPace, PUBLIC_GAP, base58 as b58 } from "./config.mjs";

let failed = 0;
const line = (ok, text) => { if (!ok) failed++; console.log(`${ok ? "  ok  " : "  FAIL"} ${text}`); };
const PROGRAM = CLUSTERS.devnet.program;
// how much shorter than PUBLIC_GAP two calls to a fake node may arrive apart: a call on a new connection reaches it a
// few ms later than one on an open connection (a call not kept to the pace arrives a few ms after the last)
const PACE_SLACK = 25;
/** The first bytes of one of the program's accounts: Anchor's mark of its kind, then its first field (a pool's mint). */
const accountData = (kind, first = Buffer.alloc(32, 1)) => Buffer.concat([createHash("sha256").update(`account:${kind}`).digest().subarray(0, 8), first]).toString("base64");

/* ---------- the program ids here and in site/net.js agree ---------- */
const netJs = readFileSync(new URL("../site/net.js", import.meta.url), "utf8");
line(netJs.includes(`program: "${PROGRAM}"`), "site/net.js names the same devnet program as server/config.mjs");
line(/mainnet:[\s\S]*?program: "([^"]*)"/.exec(netJs)?.[1] === CLUSTERS.mainnet.program, "and the same mainnet program");

/* ---------- a fake node ---------- */
// limit: getTransaction calls a second, past it each one gets a 429 in its answer (a paid plan's rate). busy: a
// method or a transaction's signature -> how many more requests that ask for it get HTTP 429 (a busy public node).
// asked: the transactions it served or answered null for. noBatch: how it refuses every batch (a plan that takes
// none): "object", one JSON-RPC error with id null; "list", that error in a list; "each", an error for each call, with
// its id; or an HTTP status, with a body that is not JSON.
const node = { calls: [], times: [], batches: 0, sigs: [], txs: new Map(), owner: PROGRAM, data: accountData("Pool"), limit: Infinity, window: [], null: new Set(), busy: new Map(), asked: [], noBatch: null };
/** A refusal of a batch (the calls in `list`), as a plan that takes none answers it; true when it answered. */
function refuseBatch(how, res, list) {
  if (!how) return false;
  const no = (id) => ({ jsonrpc: "2.0", id, error: { code: -32600, message: "Batch requests are not allowed on this plan" } });
  const answer = { object: no(null), list: [no(null)], each: list.map((c) => no(c.id)) }[how];
  if (answer) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(answer));
  else res.writeHead(how, { "content-type": "text/plain" }).end("Request Entity Too Large");
  return true;
}
const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (c) => { body += c; });
  req.on("end", () => {
    const parsed = JSON.parse(body), list = Array.isArray(parsed) ? parsed : [parsed];
    if (Array.isArray(parsed)) node.batches++;
    if (Array.isArray(parsed) && refuseBatch(node.noBatch, res, list)) return;
    const now = Date.now();
    const refuse = list.map((c) => (c.method === "getTransaction" ? c.params?.[0] : c.method)).find((k) => node.busy.get(k) > 0);
    if (refuse) {
      node.busy.set(refuse, node.busy.get(refuse) - 1);
      for (const c of list) { node.calls.push(c.method); node.times.push(now); }
      res.writeHead(429).end();
      return;
    }
    const answer = list.map((c) => {
      node.calls.push(c.method); node.times.push(now);
      if (c.method === "getTransaction") {
        node.window = node.window.filter((t) => t > now - 1000); node.window.push(now);
        if (node.window.length > node.limit) return { jsonrpc: "2.0", id: c.id, error: { code: 429, message: "slow" } };
        const sig = c.params[0];
        node.asked.push(sig);
        if (node.null.has(sig)) return { jsonrpc: "2.0", id: c.id, result: null };
        const tx = node.txs.get(sig);
        // logged as the chain does: inside the pool program's invoke, and a forged line from another program after it
        return { jsonrpc: "2.0", id: c.id, result: tx ? { blockTime: tx.t, meta: { err: null, logMessages: [
          `Program ${PROGRAM} invoke [1]`, "Program log: x", ...tx.d.map((d) => `Program data: ${d}`), `Program ${PROGRAM} success`,
          "Program Evi1111111111111111111111111111111111111111 invoke [1]", "Program data: FORGED", "Program Evi1111111111111111111111111111111111111111 success",
        ] } } : null };
      }
      if (c.method === "getSignaturesForAddress") return { jsonrpc: "2.0", id: c.id, result: node.sigs.slice(0, c.params[1]?.limit ?? 1000) };
      if (c.method === "getAccountInfo") return { jsonrpc: "2.0", id: c.id, result: { context: { slot: 1 }, value: { owner: node.owner, lamports: 1, data: [node.data, "base64"], executable: false, rentEpoch: 0 } } };
      if (c.method === "getRecentPrioritizationFees") return { jsonrpc: "2.0", id: c.id, result: [{ slot: 1, prioritizationFee: 0 }, { slot: 2, prioritizationFee: 1500 }] };
      return { jsonrpc: "2.0", id: c.id, result: `${c.method} answered` };
    });
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(Array.isArray(parsed) ? answer : answer[0]));
  });
});
await new Promise((ok) => fake.listen(0, "127.0.0.1", ok));
const UP = `http://127.0.0.1:${fake.address().port}`;
const ENV = { RPC_URL_DEVNET: UP };
const SITE = "https://nox.example";
let ip = 0;
const rpc = (body, { origin, who, cluster = "devnet", method = "POST", env = ENV } = {}) => {
  const headers = { "content-type": "application/json", "x-forwarded-for": who ?? `10.0.0.${++ip % 250}` };
  if (origin) headers.origin = origin;
  return handleRpc(new Request(`${SITE}/api/rpc?cluster=${cluster}`, { method, headers, body: method === "POST" ? JSON.stringify(body) : undefined }), env);
};
const call = (method, params = [], id = 1) => ({ jsonrpc: "2.0", id, method, params });
/** The pool list as the site asks the door for it (site/chain poolsFromNode, as web3.js 1.99 sends it). */
const listing = (commitment = "confirmed") => call("getProgramAccounts", [PROGRAM, { encoding: "base64", commitment,
  filters: [{ dataSize: 344 }, { memcmp: { offset: 0, bytes: b58(createHash("sha256").update("account:Pool").digest().subarray(0, 8)), encoding: "base58" } }] }]);

/* ---------- the door ---------- */
{
  let r = await rpc(call("getSlot"));
  line(r.status === 200 && (await r.json()).result === "getSlot answered", "a call the site makes is passed to the node");
  r = await rpc(call("requestAirdrop", ["x", 1]));
  line(r.status === 403, `a call it does not make is refused (${r.status})`);
  r = await rpc(call("getProgramAccounts", ["TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"]));
  line(r.status === 403, "getProgramAccounts on another program is refused");
  r = await rpc(call("getSlot"), { origin: "https://elsewhere.example" });
  line(r.status === 403, "a page on another site is refused");
  r = await rpc(call("getSlot"), { origin: SITE });
  line(r.status === 200, "this site's own page passes");
  r = await rpc(null, { method: "GET" });
  line(r.status === 405, "GET is refused");
  r = await rpc(call("getSlot"), { cluster: "testnet" });
  line(r.status === 400, "an unknown cluster is refused");
  r = await rpc(call("getSlot"), { cluster: "mainnet" });
  line(r.status === 503, "mainnet has no node yet (no RPC_URL_MAINNET, no public fallback)");
  r = await rpc(Array.from({ length: 11 }, (_, i) => call("getSlot", [], i)));
  line(r.status === 400, "a batch of 11 is refused");
  node.calls = [];
  r = await rpc([call("getSlot", [], 1), call("getBalance", ["x"], 2)]);
  const b = await r.json();
  line(r.status === 400 && !Array.isArray(b) && b.error?.code === -32600 && node.calls.length === 0, `a batch of 2 is refused too, one call at a time (the site sends none): ${r.status}, "${b.error?.message}", nothing asked`);
  r = await handleRpc(new Request(`${SITE}/api/rpc?cluster=devnet`, { method: "POST", headers: { "content-type": "application/json" }, body: "x".repeat(40_000) }), ENV);
  line(r.status === 413, "a body over 32 KB is refused");
  r = await handleRpc(new Request(`${SITE}/api/rpc?cluster=devnet`, { method: "POST", headers: { "content-type": "application/json" }, body: "{" }), ENV);
  line(r.status === 400, "a body that is not JSON is refused");
}

/* ---------- the recent priority fees, asked before each send ---------- */
{
  const { base58 } = await import("./config.mjs");
  const keys = (n, from = 1) => Array.from({ length: n }, (_, i) => base58(Buffer.alloc(32, from + i)));
  const fees = () => node.calls.filter((m) => m === "getRecentPrioritizationFees").length;
  const accounts = keys(3, 60);
  node.calls = [];
  let r = await rpc(call("getRecentPrioritizationFees", [accounts])), b = await r.json();
  line(r.status === 200 && b.result?.[1]?.prioritizationFee === 1500, "the recent priority fees for a transaction's accounts pass");
  r = await rpc(call("getRecentPrioritizationFees", []));
  line(r.status === 200 && fees() === 2, "and with no accounts (the whole cluster's), as web3.js sends it");
  r = await rpc(call("getRecentPrioritizationFees", [[...accounts].reverse()], 5)); b = await r.json();
  line(r.status === 200 && b.id === 5 && b.result?.length === 2 && fees() === 2, "the same accounts in another order a moment later: from memory, with the page's own id");
  r = await rpc(call("getRecentPrioritizationFees", [keys(2, 60)]));
  line(r.status === 200 && fees() === 3, "another set of accounts is asked for on its own");
  const realNow = Date.now;
  Date.now = () => realNow() + 3100;
  await rpc(call("getRecentPrioritizationFees", [accounts]));
  Date.now = realNow;
  line(fees() === 4, "three seconds on, the node is asked again");
  r = await rpc(call("getRecentPrioritizationFees", [keys(128)]));
  line(r.status === 200, "128 accounts pass");
  r = await rpc(call("getRecentPrioritizationFees", [keys(129)]));
  line(r.status === 403, `129 do not (${r.status})`);
  r = await rpc(call("getRecentPrioritizationFees", [[...accounts, "not an address"]]));
  line(r.status === 403, "nor something that is not an address");
  r = await rpc(call("getRecentPrioritizationFees", [accounts[0]]));
  line(r.status === 403, "nor an address that is not in a list");
  r = await rpc(call("getRecentPrioritizationFees", [accounts, { percentile: 5000 }]));
  line(r.status === 403, "nor a settings object (the site sends none)");
}

/* ---------- transactions: only for the pool program ---------- */
{
  const require = createRequire(new URL("../site/chain/package.json", import.meta.url));
  const Chain = require("../vendor/chain.js");
  const web3 = require("@solana/web3.js");
  Chain.setNet({ cluster: "devnet", rpcUrl: UP, program: PROGRAM });
  const payer = web3.Keypair.generate().publicKey;
  const pool = {
    address: Chain.poolAddress(web3.Keypair.generate().publicKey), mint: web3.Keypair.generate().publicKey, vault: web3.Keypair.generate().publicKey,
    creator: payer, treasury: payer, feeBps: 100, virtualSol: 30_000_000_000n, realSol: 0n, tokens: Chain.SUPPLY, graduationSol: 42_000_000_000n, graduated: false,
  };
  const built = await Chain.buildBuy({ pool, owner: payer, sol: 0.01 });
  built.tx.feePayer = payer; built.tx.recentBlockhash = web3.Keypair.generate().publicKey.toBase58();
  const b64 = built.tx.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  const programs = programsOf(b64);
  line(programs?.join() === ["ComputeBudget111111111111111111111111111111", "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL", PROGRAM].join(), `a buy reads as its three programs (${programs?.length})`);
  let r = await rpc(call("sendTransaction", [b64, { encoding: "base64" }]));
  line(r.status === 200, "a buy may be sent");
  r = await rpc(call("simulateTransaction", [b64, { encoding: "base64", sigVerify: false }]));
  line(r.status === 200, "and simulated");
  const transfer = new web3.Transaction().add(web3.SystemProgram.transfer({ fromPubkey: payer, toPubkey: web3.Keypair.generate().publicKey, lamports: 1 }));
  transfer.feePayer = payer; transfer.recentBlockhash = built.tx.recentBlockhash;
  r = await rpc(call("sendTransaction", [transfer.serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64"), { encoding: "base64" }]));
  line(r.status === 403, "a plain SOL transfer may not be sent through it");
  r = await rpc(call("sendTransaction", [b64]));
  line(r.status === 403, "a transaction without its encoding named is refused");
  r = await rpc(call("sendTransaction", ["AAAA", { encoding: "base64" }]));
  line(r.status === 403, "nonsense is refused");
  // the share of sends counts transactions. Unsigned ones all carry the same signature (zeros), and each still counts
  const blockhash = () => web3.Keypair.generate().publicKey.toBase58();
  const unsigned = () => new web3.Transaction({ feePayer: payer, recentBlockhash: blockhash() }).add(...built.tx.instructions)
    .serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  // the page sends a transaction first with its preflight, then again with none (site/chain's confirm)
  const send = async (tx, who, preflight = false) => (await rpc(call("sendTransaction", [tx, preflight ? { encoding: "base64", skipPreflight: false } : { encoding: "base64", skipPreflight: true, maxRetries: 0 }]), { who })).status;
  let sends = [];
  for (let i = 0; i < 14; i++) sends.push(await send(unsigned(), "9.9.9.9"));
  line(sends.filter((s) => s === 200).length === 12 && sends.at(-1) === 429, `12 transactions a minute from one address, then 429, though their signatures are the same zeros (${sends.join(" ")})`);
  // a signed one sent again three times while the page waits for it, as site/chain's confirm does: one share
  const signer = web3.Keypair.generate(), mine = await Chain.buildBuy({ pool, owner: signer.publicKey, sol: 0.01 });
  const signed = () => { const t = new web3.Transaction({ feePayer: signer.publicKey, recentBlockhash: blockhash() }).add(...mine.tx.instructions); t.sign(signer); return t.serialize().toString("base64"); };
  const first = signed();
  sends = [];
  for (let i = 0; i < 4; i++) sends.push(await send(first, "9.9.9.8", i === 0));
  for (let i = 0; i < 11; i++) sends.push(await send(signed(), "9.9.9.8"));
  line(sends.every((s) => s === 200), `a transaction and three resends of it, then 11 others: all pass, 12 shares (${sends.join(" ")})`);
  line(await send(signed(), "9.9.9.8") === 429 && await send(first, "9.9.9.8") === 200, "a 13th transaction does not, and the first one sent again still does");
  line(await send(first, "9.9.9.8") === 429, "but not a fifth time: past four free resends, each one is a share");
  // the same bytes over and over: four resends are free, then each takes a share, and the shares run out
  const again = signed();
  sends = [];
  for (let i = 0; i < 20; i++) sends.push(await send(again, "9.9.9.7"));
  line(sends.filter((s) => s === 200).length === 16 && sends.at(-1) === 429, `the same transaction 20 times: 16 pass (1 + 4 free + 11), then 429 (${sends.join(" ")})`);
  // a resend with its preflight is a simulation too: it takes a share
  const checked = signed();
  sends = [];
  for (let i = 0; i < 12; i++) sends.push(await send(checked, "9.9.9.6", true));
  line(sends.every((s) => s === 200) && await send(signed(), "9.9.9.6") === 429, `a transaction and 11 resends of it with their preflight take 12 shares: the next transaction gets 429 (${sends.join(" ")})`);
  // ten copies of one transaction in one batch: refused, and no share taken
  const copies = signed(), batch = Array.from({ length: 10 }, (_, i) => call("sendTransaction", [copies, { encoding: "base64", skipPreflight: true, maxRetries: 0 }], i));
  r = await rpc(batch, { who: "9.9.9.5" });
  sends = [];
  for (let i = 0; i < 13; i++) sends.push(await send(signed(), "9.9.9.5"));
  line(r.status === 400 && sends.filter((s) => s === 200).length === 12 && sends.at(-1) === 429, `ten copies in one batch are refused (${r.status}) and take no share: 12 transactions pass after it, then 429 (${sends.join(" ")})`);
}

/* ---------- transactions: what a wallet adds as it signs ---------- */
// Phantom appends Lighthouse assertions to what it signs, and some wallets a memo; the page sends what came back
{
  const require = createRequire(new URL("../site/chain/package.json", import.meta.url));
  const Chain = require("../vendor/chain.js");
  const web3 = require("@solana/web3.js");
  Chain.setNet({ cluster: "devnet", rpcUrl: UP, program: PROGRAM });
  const LIGHTHOUSE = new web3.PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"), MEMO = new web3.PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  const owner = web3.Keypair.generate().publicKey;
  const pool = {
    address: Chain.poolAddress(web3.Keypair.generate().publicKey), mint: web3.Keypair.generate().publicKey, vault: web3.Keypair.generate().publicKey,
    creator: owner, treasury: owner, feeBps: 100, virtualSol: 30_000_000_000n, realSol: 0n, tokens: Chain.SUPPLY, graduationSol: 42_000_000_000n, graduated: false,
  };
  const built = await Chain.buildBuy({ pool, owner, sol: 0.01 });
  // an assertion on the wallet's own account, as Lighthouse's are, and a memo signed by the wallet
  const guard = new web3.TransactionInstruction({ programId: LIGHTHOUSE, keys: [{ pubkey: owner, isSigner: false, isWritable: false }], data: Buffer.from([4, 0, 1, 2, 3]) });
  const memo = new web3.TransactionInstruction({ programId: MEMO, keys: [{ pubkey: owner, isSigner: true, isWritable: false }], data: Buffer.from("nox") });
  const tx = (...ins) => new web3.Transaction({ feePayer: owner, recentBlockhash: web3.Keypair.generate().publicKey.toBase58() }).add(...ins)
    .serialize({ requireAllSignatures: false, verifySignatures: false }).toString("base64");
  const send = async (b64, who) => (await rpc(call("sendTransaction", [b64, { encoding: "base64" }]), { who })).status;
  const sim = async (b64, who) => (await rpc(call("simulateTransaction", [b64, { encoding: "base64", sigVerify: false }]), { who })).status;
  const changed = tx(...built.tx.instructions, guard, memo);
  line(programsOf(changed)?.slice(-2).join() === [LIGHTHOUSE.toBase58(), MEMO.toBase58()].join(), "a buy with a Lighthouse guard and a memo after it reads as those programs last");
  line(await send(changed, "9.9.8.1") === 200 && await sim(changed, "9.9.8.1") === 200, "a buy the wallet added a Lighthouse guard and a memo to may be sent, and simulated");
  line(await send(tx(guard, ...built.tx.instructions), "9.9.8.1") === 200, "and with the guard first");
  line(await send(tx(built.tx.instructions[0], guard, memo), "9.9.8.2") === 403, "a guard and a memo with only a compute budget, no pool instruction, are refused");
  line(await send(tx(memo), "9.9.8.2") === 403, "a memo alone is refused");
  // the site's own programs without the pool's: a compute budget, an account opening, or both (any mint's), are no transaction of the site
  const [budget, opening] = built.tx.instructions;
  line(programsOf(tx(opening))?.join() === "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL" && await send(tx(opening), "9.9.8.5") === 403 && await sim(tx(opening), "9.9.8.5") === 403,
    "an account opening alone is refused, sent or simulated");
  line(await send(tx(budget), "9.9.8.5") === 403 && await send(tx(budget, opening), "9.9.8.5") === 403, "and so are a compute budget alone, and a compute budget with an account opening");
  const transfer = web3.SystemProgram.transfer({ fromPubkey: owner, toPubkey: web3.Keypair.generate().publicKey, lamports: 1 });
  line(await send(tx(...built.tx.instructions, guard, transfer), "9.9.8.3") === 403, "a buy with a guard and a SOL transfer is refused");
  const other = new web3.TransactionInstruction({ programId: web3.Keypair.generate().publicKey, keys: [], data: Buffer.alloc(0) });
  line(await send(tx(...built.tx.instructions, memo, other), "9.9.8.3") === 403, "a buy with a memo and an unknown program is refused");
  line(await send(tx(...built.tx.instructions, new web3.TransactionInstruction({ programId: new web3.PublicKey("Memo1UhkJRfHyvLMcVucJwxXeuD728EqVDDwQDxFMNo"), keys: [], data: Buffer.from("x") })), "9.9.8.4") === 403,
    "the old memo program is not one of them");
}

/* ---------- shared answers ---------- */
{
  node.calls = [];
  const gpa = listing();
  await rpc(gpa); await rpc(gpa); await rpc({ ...gpa, id: 7 });
  line(node.calls.filter((m) => m === "getProgramAccounts").length === 1, "the program's accounts: three pages, one call to the node");
  let r = await rpc({ ...gpa, id: 9 });
  line((await r.json()).id === 9, "and each page gets its own id back");
  // the pool list only as the site asks for it: every other form would be its own read of the whole program
  const [, cfg] = gpa.params, [size, mark] = cfg.filters, other = (c) => call("getProgramAccounts", [PROGRAM, c]);
  const odd = [
    ["no settings", call("getProgramAccounts", [PROGRAM])], ["no filters", other({ encoding: "base64" })],
    ["a slice", other({ ...cfg, dataSlice: { offset: 0, length: 8 } })], ["a context", other({ ...cfg, withContext: true })],
    ["base58", other({ ...cfg, encoding: "base58" })], ["another size", other({ ...cfg, filters: [{ dataSize: 81 }, mark] })],
    ["another mark", other({ ...cfg, filters: [size, { memcmp: { ...mark.memcmp, bytes: "11111111" } }] })],
    ["a third filter", other({ ...cfg, filters: [size, mark, { dataSize: 344 }] })], ["a mark further in", other({ ...cfg, filters: [size, { memcmp: { ...mark.memcmp, offset: 1 } }] })],
  ];
  const codes = [];
  for (const [, c] of odd) codes.push((await rpc(c)).status);
  line(codes.every((s) => s === 403), `getProgramAccounts in any other form is refused: ${odd.map(([w], i) => `${w} ${codes[i]}`).join(", ")}`);
  // the same call from several pages at once, before any answer is kept: one call to the node, each page its own id
  node.calls = [];
  const together = await Promise.all([1, 2, 3].map((id) => rpc({ ...listing("finalized"), id }).then((x) => x.json())));
  line(node.calls.filter((m) => m === "getProgramAccounts").length === 1 && together.map((x) => x.id).join() === "1,2,3" && together.every((x) => x.result === "getProgramAccounts answered"),
    `three pages asking the same at the same moment: ${node.calls.filter((m) => m === "getProgramAccounts").length} call to the node, each its own id`);
  node.calls = [];
  await rpc(call("getAccountInfo", ["x"])); await rpc(call("getAccountInfo", ["x"]));
  line(node.calls.filter((m) => m === "getAccountInfo").length === 2, "a single account is always read fresh (a pool after a trade)");
  // what the node's side sends that is not JSON (an error page, which can name the node's host) is not passed on
  const page = createServer((req, res) => { page.n = (page.n ?? 0) + 1; res.writeHead(page.n === 1 ? 503 : 429, { "content-type": "text/html" }).end("<html>gateway error at node-host.example</html>"); });
  await new Promise((ok) => page.listen(0, "127.0.0.1", ok));
  const penv = { RPC_URL_DEVNET: `http://127.0.0.1:${page.address().port}` };
  r = await rpc(call("getSlot", [], 4), { env: penv });
  let t = await r.text();
  line(r.status === 502 && !t.includes("node-host") && JSON.parse(t).id === 4, `an error page from the node's side: ${r.status}, "${JSON.parse(t).error?.message}", none of its text`);
  r = await rpc(call("getSlot", [], 5), { env: penv });
  t = await r.text();
  line(r.status === 429 && !t.includes("node-host") && JSON.parse(t).error?.code === 429, `a 429 with such a page stays a 429, in JSON (${r.status}, "${JSON.parse(t).error?.message}")`);
  page.close();
}

/* ---------- the history ---------- */
const hist = (pool, { env = ENV, limit, origin } = {}) => {
  const headers = { "x-forwarded-for": `10.1.0.${++ip % 250}` };
  if (origin) headers.origin = origin;
  return handleHistory(new Request(`${SITE}/api/history?cluster=devnet&pool=${pool}${limit ? `&limit=${limit}` : ""}`, { headers }), env);
};
const POOL = "CdQHmxkTu8Byxqy8rsu9mxAGQuAdEdsCT161QPNaRxAH";
function makeSigs(n, tag) {
  node.sigs = []; node.txs = new Map();
  for (let i = 0; i < n; i++) {
    const signature = `${tag}${String(i).padStart(4, "0")}`.padEnd(88, "x");
    node.sigs.unshift({ signature, slot: i, err: i === 3 ? { InstructionError: [0, "x"] } : null, memo: null, blockTime: 1_800_000_000 + i, confirmationStatus: "finalized" });
    node.txs.set(signature, { t: 1_800_000_000 + i, d: [`ZGF0YQ${i}`] });
  }
}
{
  line(addressBytes(POOL) && !addressBytes("xyz") && !addressBytes("0OIl".repeat(10)), "addresses are checked as 32 bytes of base58");
  makeSigs(40, "paid"); node.calls = []; node.batches = 0;
  let r = await hist(POOL);
  let b = await r.json();
  line(r.status === 200 && b.complete && b.total === 39 && b.have === 39 && Object.keys(b.txs).length === 39, `a paid node: all ${b.have} of ${b.total} in one answer (the failed one left out)`);
  line(node.batches === 4 && node.calls.filter((m) => m === "getTransaction").length === 39, `in ${node.batches} batches of up to 10`);
  line(/s-maxage=2/.test(r.headers.get("cache-control")), "and the edge may keep a complete answer 2 s");
  line(b.txs[node.sigs[0].signature]?.d?.[0] === "ZGF0YQ39", "each transaction's event lines come with it");
  node.calls = [];
  r = await hist(POOL); b = await r.json();
  line(b.complete && node.calls.filter((m) => m === "getTransaction").length === 0 && node.calls.filter((m) => m === "getSignaturesForAddress").length === 0, "asked again at once: nothing goes to the node");
  await new Promise((ok) => setTimeout(ok, 2100));
  node.calls = [];
  r = await hist(POOL); b = await r.json();
  line(node.calls.join() === "getSignaturesForAddress", "two seconds later: only the list is read again");
  r = await hist(POOL, { limit: 5 }); b = await r.json();
  line(b.total === 5 && b.signatures.length === 5, "limit=5 gives the latest 5");

  node.owner = "11111111111111111111111111111111";
  r = await hist("7f2MiAuyJ1Aaiheo9ctLgJmzGDWoDceyHEEuVB2mhPAA");
  line(r.status === 404, "an address that is not a pool of the program gets nothing");
  node.owner = PROGRAM;
  const { base58 } = await import("./config.mjs");
  node.data = accountData("Seat", Buffer.alloc(32, 2));
  r = await hist(base58(Buffer.alloc(32, 41)));
  line(r.status === 404, "nor a seat of an opening batch, though the program owns it");
  node.data = accountData("Config", Buffer.alloc(32, 2));
  r = await hist(base58(Buffer.alloc(32, 42)));
  line(r.status === 404, "nor the program's config");
  node.data = accountData("Pool");
  r = await hist("xyz");
  line(r.status === 400, "nor does something that is not an address");
  r = await hist(POOL, { origin: "https://elsewhere.example" });
  line(r.status === 403, "nor a page on another site");
}
{
  // the public node: one call every 1.3 s, so a long history comes over a few answers
  makeSigs(12, "free"); node.calls = []; node.times = [];
  const env = { RPC_URL_DEVNET: "" };
  const POOL2 = "FHfQPN22769p2qFcF6r2YooGnp2SRXmnMEH5cUN1Dny2";
  // the public node is the real one by default: point it at the fake one for this check
  const real = CLUSTERS.devnet.publicRpc;
  CLUSTERS.devnet.publicRpc = UP;
  const t0 = Date.now(), mark = t0 + 1500;
  publicPace.devnet = mark;                              // as if the birth had just taken the node's turn
  let r = await hist(POOL2, { env });
  let b = await r.json();
  const took = Date.now() - t0, first = b.have;
  // 7 s for the whole answer: the wait for the mark, the pool check and the listing, then three transactions
  line(r.status === 200 && !b.complete && b.have >= 2 && b.have <= 4 && took < 7500, `the public node, first answer: ${b.have} of ${b.total} in ${(took / 1000).toFixed(1)} s, not complete`);
  const gaps = node.times.slice(1).map((t, i) => t - node.times[i]);
  line(node.calls[0] === "getAccountInfo" && node.calls[1] === "getSignaturesForAddress" && node.times[0] >= mark - 5 && gaps.every((g) => g >= PUBLIC_GAP - PACE_SLACK),
    `every call takes its turn, the pool check and the listing too: the first at the mark, then ${Math.min(...gaps)} ms apart at least`);
  line(/s-maxage=1/.test(r.headers.get("cache-control")), "an answer still filling is kept only 1 s at the edge");
  line(publicPace.devnet > t0, "and its calls set the public node's one mark, which the birth keeps too");
  const newest = node.sigs.filter((s) => !s.err).slice(0, b.have).map((s) => s.signature);
  line(newest.every((s) => b.txs[s]), "and what it has is the newest");
  r = await hist(POOL2, { env }); b = await r.json();
  line(b.complete || b.have >= first + 3, `the next answer goes on: ${b.have} of ${b.total}`);
  CLUSTERS.devnet.publicRpc = real;
}
{
  // the public node answers 429, or its next turn comes after the answer's time: each answer comes at once with what it
  // has (with no list yet: "ask again shortly", not "the node did not answer"), the next ones make no call until the
  // pause is over, and then the reading goes on from where it stopped
  const { base58 } = await import("./config.mjs");
  const real = CLUSTERS.devnet.publicRpc, realNow = Date.now, env = { RPC_URL_DEVNET: "" };
  CLUSTERS.devnet.publicRpc = UP;
  let ahead = 0;
  Date.now = () => realNow() + ahead;                    // past the 12 s pause without waiting it out
  const P1 = base58(Buffer.alloc(32, 51)), P2 = base58(Buffer.alloc(32, 52));
  const ask = async (pool) => { const t = realNow(), r = await hist(pool, { env }); return { r, b: r.status === 200 ? await r.json() : null, took: realNow() - t }; };
  makeSigs(3, "slow"); node.calls = []; node.asked = [];
  publicPace.devnet = 0;
  node.busy.set("getAccountInfo", 1);
  let { r, b, took } = await ask(P1);
  line(r.status === 503 && r.headers.get("retry-after") && publicPace.devnet >= Date.now() + 11_000 && took < 1000,
    `a 429 on the pool check: "ask again shortly" at once (${r.status}, ${took} ms), and no call to the public node for 12 s`);
  node.calls = [];
  ({ r, took } = await ask(P2));
  line(r.status === 503 && !node.calls.length && took < 1000, `a pool never asked for, during the pause: no call, answered in ${took} ms, not after the pause (${r.status})`);
  ahead += 12_000; node.calls = [];
  node.busy.set("getSignaturesForAddress", 1);
  ({ r } = await ask(P1));
  line(r.status === 503 && node.calls.join() === "getAccountInfo,getSignaturesForAddress" && publicPace.devnet >= Date.now() + 11_000,
    `after the pause: the pool check, then a 429 on its first listing: "ask again shortly" (${r.status})`);
  ahead += 12_000; node.calls = [];
  node.busy.set(node.sigs[1].signature, 1);
  ({ r, b } = await ask(P1));
  line(r.status === 200 && b && !b.complete && b.have === 1 && b.total === 3 && publicPace.devnet >= Date.now() + 11_000,
    `after the pause: a 429 on its second transaction, the answer has the first (${b?.have} of ${b?.total}), not complete`);
  node.calls = [];
  ({ r, b, took } = await ask(P1));
  line(r.status === 200 && b?.have === 1 && !b.complete && !node.calls.length && took < 1000, `asked again during the pause: the same, at once, no call (${took} ms)`);
  ahead += 12_000;
  ({ r, b } = await ask(P1));
  line(b?.complete && node.asked.length === 3 && new Set(node.asked).size === 3, `after the pause: complete, each transaction served once (${node.asked.length})`);
  // ten minutes on the pool check is no longer kept, and the node's turn is late: an account read as a pool stays one,
  // so the answer is the list kept, not "ask again shortly"
  ahead += 10 * 60 * 1000 + 1000; node.calls = [];
  publicPace.devnet = Date.now() + 20_000;
  ({ r, b, took } = await ask(P1));
  line(r.status === 200 && b?.complete && b.have === 3 && !node.calls.length && took < 1000,
    `ten minutes on, with the node's turn late: the list kept, at once, no call (${r.status}, ${took} ms)`);
  publicPace.devnet = 0;
  Date.now = realNow;
  CLUSTERS.devnet.publicRpc = real;
}
{
  // a pool never listed, with the public node's next turn 6 s on (half a pause after a 429): its pool check and its
  // listing may wait past the answer's 7 s, since without a list the answer would be a 503 (the page then reads the
  // node itself for that read). It gets the list, with no transaction yet, under the page's 15 s
  const { base58 } = await import("./config.mjs");
  const real = CLUSTERS.devnet.publicRpc, env = { RPC_URL_DEVNET: "" };
  CLUSTERS.devnet.publicRpc = UP;
  makeSigs(3, "cold"); node.calls = [];
  const t0 = Date.now();
  publicPace.devnet = t0 + 6000;
  const r = await hist(base58(Buffer.alloc(32, 54)), { env }), b = r.status === 200 ? await r.json() : null, took = Date.now() - t0;
  line(r.status === 200 && b?.total === 3 && b.have === 0 && !b.complete && took < 12_000 && node.calls.join() === "getAccountInfo,getSignaturesForAddress",
    `a first list after a long wait for the node's turn: ${r.status}, ${b?.have} of ${b?.total} in ${(took / 1000).toFixed(1)} s, not complete`);
  publicPace.devnet = 0;
  CLUSTERS.devnet.publicRpc = real;
}
{
  // a paid node with a rate: past it some answers in a batch are 429. What was served is kept, the rest is not asked
  // for in a loop, and the next answer goes on
  const { base58 } = await import("./config.mjs");
  makeSigs(15, "rate"); node.calls = []; node.window = []; node.limit = 5;
  const P3 = base58(Buffer.alloc(32, 53));
  let r = await hist(P3), b = await r.json();
  const asked = node.calls.filter((m) => m === "getTransaction").length;
  line(r.status === 200 && !b.complete && b.have === 5 && b.total === 14 && asked <= 20, `a paid node's 429 on part of a batch: ${b.have} of ${b.total} kept, ${asked} asked, not complete`);
  await new Promise((ok) => setTimeout(ok, 1100));
  r = await hist(P3); b = await r.json();
  line(r.status === 200 && b.have === 10, `a second later the next answer goes on: ${b.have} of ${b.total}`);
  node.limit = Infinity;
}
{
  // a transaction the node does not serve (yet): the answer goes on without it, and no call loops on it
  makeSigs(6, "lost"); node.calls = [];
  node.null.add(node.sigs[1].signature);
  let r = await hist("QSj33hfaVGjppx8hxK1Ms6weBSvKdNZCD7Xv3dU8rhf"); let b = await r.json();
  const asked = node.calls.filter((m) => m === "getTransaction").length;
  line(!b.complete && b.have === 4 && b.total === 5 && asked <= 7, `one never served: ${b.have} of ${b.total}, not complete, ${asked} calls (no loop on it)`);
  node.null.clear();
  r = await hist("QSj33hfaVGjppx8hxK1Ms6weBSvKdNZCD7Xv3dU8rhf"); b = await r.json();
  line(b.complete, "once the node serves it, the next answer is complete");
}
{
  // a paid node on a plan that takes no batches: it answers one with a single error (id null), alone or in a list, with
  // an error for each call, or with HTTP 413. The same round goes again as single calls, and for ten minutes it is sent
  // no batch at all. RPC_BATCH=0 sends none
  const { base58 } = await import("./config.mjs");
  const { noBatches = {}, call: nodeCall } = await import("./history.mjs");
  const singles = () => node.calls.filter((m) => m === "getTransaction").length;
  let at = 200;
  const named = { object: "one error, id null", list: "a list with one error, id null", each: "an error for each call" };
  for (const how of ["object", "list", "each", 413]) {
    makeSigs(25, `nb${how}`); node.calls = []; node.batches = 0; node.noBatch = how; delete noBatches.devnet;
    let r = await hist(base58(Buffer.alloc(32, at++))), b = await r.json();
    line(r.status === 200 && b.complete && b.have === 24 && node.batches === 1 && singles() === 24,
      `a paid node that refuses a batch (${named[how] ?? `HTTP ${how}`}): all ${b.have} of ${b.total}, as ${singles()} single calls`);
    makeSigs(12, `nb${how}2`); node.calls = []; node.batches = 0;
    r = await hist(base58(Buffer.alloc(32, at++))); b = await r.json();
    line(b.complete && b.have === 11 && node.batches === 0, `and the next pool's history sends it no batch (${node.batches})`);
  }
  const realNow = Date.now;
  Date.now = () => realNow() + 10 * 60 * 1000 + 1000;
  makeSigs(12, "nbback"); node.calls = []; node.batches = 0; node.noBatch = null;
  let r = await hist(base58(Buffer.alloc(32, at++))), b = await r.json();
  Date.now = realNow;
  line(b.complete && node.batches === 2, `ten minutes on, it is sent batches again (${node.batches})`);
  makeSigs(12, "nbenv"); node.calls = []; node.batches = 0; delete noBatches.devnet;
  r = await hist(base58(Buffer.alloc(32, at++)), { env: { ...ENV, RPC_BATCH: "0" } }); b = await r.json();
  line(b.complete && b.have === 11 && node.batches === 0 && singles() === 11, `RPC_BATCH=0: ${node.batches} batches, ${singles()} transactions asked for one by one, complete`);

  // an HTTP error from the node is an error with its status, and never the node's URL (it can carry the key)
  const shut = createServer((req, res) => res.writeHead(403, { "content-type": "text/plain" }).end("forbidden"));
  await new Promise((ok) => shut.listen(0, "127.0.0.1", ok));
  const err = await nodeCall({ url: `http://127.0.0.1:${shut.address().port}/?api-key=secret-key-here` }, { jsonrpc: "2.0", id: 1, method: "getSlot" }).then(() => null, (e) => e);
  line(err?.status === 403 && /403/.test(err.message) && !/secret/.test(err.message), `an HTTP error from the node names its status, not its URL ("${err?.message}")`);
  shut.close();
}

/* ---------- what the review asked for ---------- */
{
  makeSigs(3, "forg");
  let r = await hist("QSj33hfaVGjppx8hxK1Ms6weBSvKdNZCD7Xv3dU8rhf"); let b = await r.json();
  line(Object.values(b.txs).every((t) => !t.d.includes("FORGED")), "a line another program logged in the same transaction is not passed on");
  r = await rpc(call("getAccountInfo", ["x", { encoding: "base64", sneaky: 1 }]));
  line(r.status === 403, "a setting the site does not send is refused");
  r = await rpc(call("getTransaction", ["sig", { commitment: "confirmed", encoding: "json", maxSupportedTransactionVersion: 0, x: 2 }]));
  line(r.status === 403, "so a cache key cannot be varied with junk settings");
  let deep = "x"; for (let i = 0; i < 3000; i++) deep = [deep];
  r = await handleRpc(new Request(`${SITE}/api/rpc?cluster=devnet`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(call("getMultipleAccounts", [[deep]])) }), ENV);
  line(r.status >= 400 && r.status < 500, `deeply nested params get an answer, not a crash (${r.status})`);
  r = await handleRpc(new Request(`${SITE}/api/rpc?cluster=devnet`, { method: "POST", headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" }, body: JSON.stringify(call("getSlot")) }), ENV);
  line(r.status === 403, "a request a browser marks cross-site is refused, even without an Origin");
  r = await handleHistory(new Request(`${SITE}/api/history?cluster=devnet&pool=${POOL}`, { headers: { "sec-fetch-site": "cross-site" } }), ENV);
  line(r.status === 403, "on the history too (an img tag on another site)");
  r = await rpc(call("sendTransaction", ["A".repeat(1800), { encoding: "base64" }]));
  line(r.status === 403, "an oversized transaction is refused before it is parsed");

  // a node that does not answer: the error names nothing of the node's address
  const gone = { RPC_URL_DEVNET: "http://127.0.0.1:9/secret-key-here" };
  r = await rpc(call("getSlot"), { env: gone }); b = await r.text();
  line(r.status === 502 && !b.includes("secret"), `the rpc door: ${r.status}, "${JSON.parse(b).error.message}"`);
  r = await handleHistory(new Request(`${SITE}/api/history?cluster=devnet&pool=GwfA58i1111111111111111111111111111111111111`, { headers: {} }), gone);
  b = await r.text();
  line(r.status === 502 && !b.includes("secret"), `the history: ${r.status}, "${JSON.parse(b).error}"`);
  r = await rpc(call("getSlot"), { env: { RPC_URL_DEVNET: '"not a url with secret"' } });
  line(r.status !== 500, "a value that is not a URL counts as none (the public node)");
}
{
  // answers too large are not passed on, and big answers are not kept
  const big = createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "x".repeat(5 * 1024 * 1024) })); });
  await new Promise((ok) => big.listen(0, "127.0.0.1", ok));
  const r = await rpc(call("getAccountInfo", ["x"]), { env: { RPC_URL_DEVNET: `http://127.0.0.1:${big.address().port}` } });
  const b = await r.json();
  line(r.status === 502 && /too large/.test(b.error.message), `a 5 MB answer: ${r.status}, "${b.error.message}"`);
  big.close();
  const mid = createServer((req, res) => { mid.n = (mid.n ?? 0) + 1; res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "y".repeat(400 * 1024) })); });
  await new Promise((ok) => mid.listen(0, "127.0.0.1", ok));
  const env = { RPC_URL_DEVNET: `http://127.0.0.1:${mid.address().port}` };
  const gpa = listing("processed");                     // a key no other check has used
  await rpc(gpa, { env }); await rpc(gpa, { env });
  line(mid.n === 2, `a 400 KB account list is passed on but not kept (${mid.n} calls for 2 asks)`);
  mid.close();
}

/* ---------- SOL in dollars ---------- */
{
  const { handlePrice } = await import("./price.mjs");
  const src = createServer((req, res) => {
    src.asked = (src.asked ?? 0) + 1;
    if (req.url.startsWith("/jup")) { res.writeHead(500).end(); return; }      // the first source is down
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ solana: { usd: 123.45 } }));
  });
  await new Promise((ok) => src.listen(0, "127.0.0.1", ok));
  const base = `http://127.0.0.1:${src.address().port}`, env = { PRICE_JUPITER_URL: `${base}/jup`, PRICE_COINGECKO_URL: `${base}/cg` };
  let r = await handlePrice(new Request(`${SITE}/api/price`), env); let b = await r.json();
  line(r.status === 200 && b.usd === 123.45 && b.source === "CoinGecko", `the first source down: the second one's price (${b.usd}, ${b.source})`);
  line(/s-maxage=30/.test(r.headers.get("cache-control")), "kept at the edge for 30 s");
  const asked = src.asked;
  r = await handlePrice(new Request(`${SITE}/api/price`), env); b = await r.json();
  line(b.usd === 123.45 && src.asked === asked, "asked again at once: from memory, no source asked");
  r = await handlePrice(new Request(`${SITE}/api/price`, { headers: { origin: "https://elsewhere.example" } }), env);
  line(r.status === 403, "a page on another site is refused");
  src.close();
}

/* ---------- a coin's birth ---------- */
{
  const { handleBirth, events, funder } = await import("./birth.mjs");
  const { base58 } = await import("./config.mjs");
  const tagOf = (name) => createHash("sha256").update(`event:${name}`).digest().subarray(0, 8);
  const keyOf = (n) => Buffer.alloc(32, n);
  const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64LE(BigInt(n)); return b; };
  const trade = (mint, trader, buy, sol) => Buffer.concat([tagOf("TradeEvent"), mint, trader, trader, Buffer.from([buy ? 1 : 0]), u64(sol), u64(sol * 30), u64(1), u64(1), u64(1), Buffer.from([0, 0])]).toString("base64");
  const launched = (mint, creator) => Buffer.concat([tagOf("Launched"), mint, creator, keyOf(0), u64(30e9), u64(52e9), Buffer.from([100, 0]), u64(0)]).toString("base64");
  const seatEvent = (name, mint, owner, sol, seatSol, total = 0) => Buffer.concat([tagOf(name), mint, owner, u64(sol), u64(seatSol), u64(total)]).toString("base64");
  const settled = (mint, sol, tokens, seats, refund = false) => { const n = Buffer.alloc(4); n.writeUInt32LE(seats); return Buffer.concat([tagOf("Settled"), mint, u64(sol), u64(tokens), n, Buffer.from([refund ? 1 : 0])]).toString("base64"); };
  const claimed = (mint, owner, sol, refund) => Buffer.concat([tagOf("SeatClaimed"), mint, owner, u64(sol), u64(0), Buffer.from([refund ? 1 : 0])]).toString("base64");
  const MINT = keyOf(5), CREATOR = keyOf(7), A = keyOf(8), B = keyOf(9), C = keyOf(10), FUNDER = keyOf(11);
  const [creator, a, b, c, funderKey] = [CREATOR, A, B, C, FUNDER].map(base58);

  // the decoders
  const ev = events([launched(MINT, CREATOR), trade(MINT, CREATOR, true, 2.5e8)]);
  line(ev.length === 2 && ev[0].kind === "launch" && ev[0].creator === creator && ev[1].trader === creator && ev[1].buy && ev[1].sol === 250000000n, "the launch and trade events decode");
  const cv = events([seatEvent("Committed", MINT, A, 5e8, 5e8, 7e8)]);
  line(cv.length === 1 && cv[0].kind === "commit" && cv[0].owner === a && cv[0].sol === 500000000n && cv[0].seatSol === 500000000n, "a seat taken in an opening batch decodes");
  const wv = events([seatEvent("Withdrawn", MINT, A, 2e8, 3e8, 4e8), settled(MINT, 9e8, 123, 4)]);
  line(wv[0]?.kind === "withdraw" && wv[0].seatSol === 300000000n && wv[0].total === 400000000n && wv[1]?.kind === "settled" && wv[1].sol === 900000000n && wv[1].tokens === 123n && wv[1].seats === 4 && !wv[1].refund,
    "a withdrawal and the batch's settle decode");
  const rv = events([settled(MINT, 6e6, 0, 3, true), claimed(MINT, A, 1e6, true)]);
  line(rv[0]?.kind === "settled" && rv[0].refund === true && rv[0].tokens === 0n && rv[1]?.kind === "other", "a refunded settle decodes as one, and a seat's claim counts as the pool's");
  const f = funder({ transaction: { message: { accountKeys: [funderKey, a, "11111111111111111111111111111111"] } }, meta: { preBalances: [5e9, 0, 1], postBalances: [3.99e9, 1e9, 1] } }, a);
  line(f && f.by === funderKey && f.sol === 1, `the funder is the account whose balance fell most (${f && f.by.slice(0, 4)}, ${f && f.sol} SOL)`);
  line(funder({ transaction: { message: { accountKeys: [a] } }, meta: { preBalances: [5], postBalances: [4] } }, a) === null, "a transaction where the wallet only spent gives no funder");

  // a fake chain: each address's signatures (newest first, with before/until/limit as the node reads them), the
  // transactions, the program's accounts, node errors still to give for a transaction, and every call made (with when).
  // delay: how long it takes to answer a request with a getTransaction in it. busy: a method or a transaction's
  // signature -> how many more requests that ask for it get HTTP 429 (their calls are marked refused). limit:
  // getTransaction calls a second, past it each one gets a 429 in its answer (a paid plan's rate). noBatch: how it
  // refuses every batch, as the history's fake node does (batches: how many it was sent). http: a transaction's
  // signature -> how many more requests that ask for it get HTTP 500 (with a JSON-RPC error)
  const chain = { sigs: new Map(), txs: new Map(), accounts: new Map(), errs: new Map(), calls: [], delay: 0, busy: new Map(), limit: Infinity, window: [], noBatch: null, batches: 0, http: new Map() };
  const sigOf = (name) => name.padEnd(88, "x");
  let slot = 100;
  const listed = (who, signature, s, err) => {
    if (!chain.sigs.has(who)) chain.sigs.set(who, []);
    chain.sigs.get(who).unshift({ signature, slot: s, blockTime: 1_800_000_000 + s, err, memo: null, confirmationStatus: "finalized" });
  };
  /** A pool's next transaction, with these event lines logged by the program. */
  const poolTx = (pool, name, lines, err = null) => {
    const signature = sigOf(name), s = slot++;
    listed(pool, signature, s, err);
    chain.txs.set(signature, { blockTime: 1_800_000_000 + s, slot: s, transaction: { message: { accountKeys: [] } }, meta: { err, logMessages: [`Program ${PROGRAM} invoke [1]`, ...lines.map((d) => `Program data: ${d}`), `Program ${PROGRAM} success`] } });
    return signature;
  };
  /** A wallet's own transaction before its buys: `from` sent it `gain` lamports (no `from`: it only spent). */
  const walletTx = (wallet, name, { from, gain = 1e9, err = null } = {}) => {
    const signature = sigOf(name), s = slot++;
    listed(wallet, signature, s, err);
    chain.txs.set(signature, from
      ? { blockTime: 1_800_000_000 + s, slot: s, transaction: { message: { accountKeys: [from, wallet] } }, meta: { err, preBalances: [9e9, 0], postBalances: [9e9 - gain - 5000, gain], logMessages: [] } }
      : { blockTime: 1_800_000_000 + s, slot: s, transaction: { message: { accountKeys: [wallet, base58(keyOf(99))] } }, meta: { err, preBalances: [1e9, 0], postBalances: [5e8, 4.99e8], logMessages: [] } });
    return signature;
  };
  const spam = (pool, n) => { for (let i = 0; i < n; i++) listed(pool, sigOf(`spam${pool.slice(0, 6)}${i}`), slot++, null); };
  const isPoolOf = (mint) => ({ owner: PROGRAM, data: accountData("Pool", mint) });
  const chainNode = createServer((req, res) => {
    let body = ""; req.on("data", (d) => { body += d; });
    req.on("end", () => {
      const parsed = JSON.parse(body), list = Array.isArray(parsed) ? parsed : [parsed];
      if (Array.isArray(parsed)) chain.batches++;
      if (Array.isArray(parsed) && refuseBatch(chain.noBatch, res, list)) return;
      const broken = list.map((cl) => cl.params?.[0]).find((k) => chain.http.get(k) > 0);
      if (broken) {
        chain.http.set(broken, chain.http.get(broken) - 1);
        for (const cl of list) chain.calls.push({ method: cl.method, params: cl.params ?? [], t: Date.now(), refused: true });
        res.writeHead(500, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: list[0].id ?? null, error: { code: -32603, message: "Internal error" } }));
        return;
      }
      const refuse = list.map((cl) => (cl.method === "getTransaction" ? cl.params?.[0] : cl.method)).find((k) => chain.busy.get(k) > 0);
      if (refuse) {
        chain.busy.set(refuse, chain.busy.get(refuse) - 1);
        for (const cl of list) chain.calls.push({ method: cl.method, params: cl.params ?? [], t: Date.now(), refused: true });
        res.writeHead(429).end();
        return;
      }
      const answer = list.map((cl) => {
        const p = cl.params ?? [], ok = (result) => ({ jsonrpc: "2.0", id: cl.id, result });
        chain.calls.push({ method: cl.method, params: p, t: Date.now() });
        if (cl.method === "getAccountInfo") {
          const acc = chain.accounts.get(p[0]);
          return ok({ context: { slot: 1 }, value: acc ? { owner: acc.owner, lamports: 1, data: [acc.data, "base64"], executable: false, rentEpoch: 0 } : null });
        }
        if (cl.method === "getSignaturesForAddress") {
          const all = chain.sigs.get(p[0]) ?? [], o = p[1] ?? {};
          const from = (o.before ? all.findIndex((s) => s.signature === o.before) : -1) + 1;   // a signature it does not list: from the newest
          const u = o.until ? all.findIndex((s) => s.signature === o.until) : -1;
          return ok(all.slice(from, Math.min(u < 0 ? all.length : u, from + (o.limit ?? 1000))));
        }
        if (cl.method === "getTransaction") {
          const now = Date.now();
          chain.window = chain.window.filter((t) => t > now - 1000); chain.window.push(now);
          if (chain.window.length > chain.limit) return { jsonrpc: "2.0", id: cl.id, error: { code: 429, message: "slow" } };
          const errs = chain.errs.get(p[0]) ?? 0;
          if (errs > 0) { chain.errs.set(p[0], errs - 1); return { jsonrpc: "2.0", id: cl.id, error: { code: -32005, message: "Node is behind" } }; }
          return ok(chain.txs.get(p[0]) ?? (p[0].startsWith("spam") ? { blockTime: 1, slot: 1, transaction: { message: { accountKeys: [] } }, meta: { err: null, logMessages: [] } } : null));
        }
        return { jsonrpc: "2.0", id: cl.id, error: { code: -32601, message: "no" } };
      });
      const send = () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(Array.isArray(parsed) ? answer : answer[0])); };
      if (chain.delay && list.some((cl) => cl.method === "getTransaction")) setTimeout(send, chain.delay); else send();
    });
  });
  await new Promise((ok) => chainNode.listen(0, "127.0.0.1", ok));
  const CHAIN = `http://127.0.0.1:${chainNode.address().port}`, env = { RPC_URL_DEVNET: CHAIN };
  let asker = 0;
  const birth = async (pool, e = env) => {
    const r = await handleBirth(new Request(`${SITE}/api/birth?cluster=devnet&pool=${pool}`, { headers: { "x-forwarded-for": `10.9.${++asker % 250}.9` } }), e);
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* not JSON: j stays null */ }
    return { r, j, text };
  };
  const calls = (method, who) => chain.calls.filter((x) => x.method === method && (!who || x.params[0] === who));
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;                    // later asks, a minute or hours on

  // a small chain: the launch with the creator's buy, then buys by A (funded by the creator), B (an older wallet),
  // C (no earlier transaction), and A again (not a new buyer); between them a transaction that names the pool and
  // carries another pool's launch and buy, and a failed one
  const POOL3 = base58(keyOf(30));
  chain.accounts.set(POOL3, isPoolOf(MINT));
  const D = keyOf(12), OTHER = keyOf(6);
  const fundA = walletTx(a, "fundA", { from: creator, gain: 2e9 });
  for (let i = 0; i < 1000; i++) listed(b, sigOf(`old${i}`), i, null);
  const launchSlot = slot;
  poolTx(POOL3, "launchsig", [launched(MINT, CREATOR), trade(MINT, CREATOR, true, 2.5e8)]);
  poolTx(POOL3, "buyA", [trade(MINT, A, true, 1e8)]);
  poolTx(POOL3, "elsewhere", [launched(OTHER, D), trade(OTHER, D, true, 5e8)]);
  poolTx(POOL3, "buyB", [trade(MINT, B, true, 2e8)]);
  const failedSig = poolTx(POOL3, "failed", [trade(MINT, D, true, 1e8)], { InstructionError: [0, "x"] });
  poolTx(POOL3, "buyC", [trade(MINT, C, true, 3e8)]);
  poolTx(POOL3, "buyA2", [trade(MINT, A, true, 4e8)]);
  {
    const { r, j } = await birth(POOL3);
    line(r.status === 200 && j.complete && j.launch?.creator === creator && j.launch.slot === launchSlot, `the launch: slot ${j.launch?.slot}, by ${j.launch?.creator.slice(0, 4)}`);
    line(j.launch?.firstBuy?.sol === 0.25 && j.launch.firstBuy.tokens === 7.5e3, `the creator's buy in the launch: ${j.launch?.firstBuy?.sol} SOL`);
    const byW = Object.fromEntries((j.buyers ?? []).map((x) => [x.wallet, x]));
    line(j.buyers?.length === 4 && byW[creator]?.creator && !byW[a]?.creator, `four first buyers, each once, the creator marked (${j.buyers?.length})`);
    line(!byW[base58(D)], "a buy in another pool, in a transaction that names this one, is not this pool's");
    line(!calls("getTransaction").some((x) => x.params[0] === failedSig), "a failed transaction is not fetched");
    line(j.read === 5 && j.more === false, `read: the 5 transactions with this pool's events, nothing after them (${j.read}, more: ${j.more})`);
    line(byW[a]?.funding?.by === creator && byW[a].funding.sol === 2 && byW[a].funding.signature === fundA, "A's SOL came from the creator's wallet, 2 SOL, with its transaction");
    line(byW[b]?.funding?.older === true, "B is an older wallet (1,000 transactions before)");
    line(byW[c]?.funding?.none === true, "C has no transfer before its buy");
    line(/s-maxage=60/.test(r.headers.get("cache-control")), "fewer than ten buyers: cached a minute at the edge");
  }

  // read on, not again: a young coin gets only its new transactions read a minute later; and a buyer's funding skips
  // its failed transactions and tries its oldest three
  const POOL5 = base58(keyOf(32)), MINT5 = keyOf(13), E1 = base58(keyOf(14)), E2 = base58(keyOf(15)), E3 = keyOf(17), E4 = keyOf(18);
  chain.accounts.set(POOL5, isPoolOf(MINT5));
  const e1Fail = walletTx(E1, "e1Fail", { from: base58(keyOf(16)), err: { InstructionError: [0, "x"] } });
  walletTx(E1, "e1Spend");
  const e1Fund = walletTx(E1, "e1Fund", { from: funderKey });
  const e2Spends = [walletTx(E2, "e2Spend1"), walletTx(E2, "e2Spend2"), walletTx(E2, "e2Spend3")];
  walletTx(E2, "e2Fund", { from: funderKey });
  poolTx(POOL5, "launch5", [launched(MINT5, CREATOR), trade(MINT5, CREATOR, true, 1e8)]);
  poolTx(POOL5, "buyE1", [trade(MINT5, keyOf(14), true, 1e8)]);
  const lastSeen = poolTx(POOL5, "buyE2", [trade(MINT5, keyOf(15), true, 1e8)]);
  {
    chain.calls = [];
    let { j } = await birth(POOL5);
    const byW = Object.fromEntries((j.buyers ?? []).map((x) => [x.wallet, x]));
    line(j.complete && j.buyers.length === 3, `a young coin: ${j.buyers?.length} buyers, complete`);
    line(byW[E1]?.funding?.by === funderKey && byW[E1].funding.signature === e1Fund && !calls("getTransaction").some((x) => x.params[0] === e1Fail),
      "a buyer's failed oldest transaction is skipped, one that only spent is passed, the next one funded it");
    const e2Read = calls("getTransaction").filter((x) => x.params[0].startsWith("e2")).map((x) => x.params[0]);
    line(byW[E2]?.funding?.none === true && e2Read.length === 3 && e2Spends.every((s) => e2Read.includes(s)), `none of a buyer's oldest three gave it SOL: none (${e2Read.length} read)`);
    chain.calls = [];
    ({ j } = await birth(POOL5));
    line(j.complete && chain.calls.length === 0, "asked again within the minute: nothing goes to the node");
    const newSigs = [poolTx(POOL5, "buyE3", [trade(MINT5, E3, true, 1e8)]), poolTx(POOL5, "buyE4", [trade(MINT5, E4, true, 1e8)])];
    shift += 61_000;
    chain.calls = [];
    ({ j } = await birth(POOL5));
    const listedPool = calls("getSignaturesForAddress", POOL5), fetched = calls("getTransaction").map((x) => x.params[0]);
    line(listedPool.length === 1 && listedPool[0].params[1].until === lastSeen, "a minute later: one listing, of the signatures after the newest seen");
    line(fetched.length === 2 && newSigs.every((s) => fetched.includes(s)) && !calls("getAccountInfo").length, `and only the two new transactions are fetched (${fetched.length})`);
    line(j.buyers.length === 5 && j.read === 5 && j.buyers[3].wallet === base58(E3) && j.buyers[1].funding?.by === funderKey, `five buyers now, the first three as they were (${j.buyers.length}, read ${j.read})`);
  }

  // an opening batch: the creator's seat taken in the launch, seats in and out, and more than ten wallets; after the
  // tenth the reading goes on to the settle, for the seats' last SOL
  const POOL4 = base58(keyOf(31)), MINT4 = keyOf(20), W = Array.from({ length: 11 }, (_, i) => keyOf(50 + i)), w = W.map(base58);
  chain.accounts.set(POOL4, isPoolOf(MINT4));
  poolTx(POOL4, "launch4", [launched(MINT4, CREATOR), seatEvent("Committed", MINT4, CREATOR, 5e8, 5e8)]);
  poolTx(POOL4, "w0in", [seatEvent("Committed", MINT4, W[0], 2e8, 2e8)]);
  poolTx(POOL4, "w0more", [seatEvent("Committed", MINT4, W[0], 1e8, 3e8)]);
  poolTx(POOL4, "w1in", [seatEvent("Committed", MINT4, W[1], 4e8, 4e8)]);
  poolTx(POOL4, "w1out", [seatEvent("Withdrawn", MINT4, W[1], 4e8, 0)]);
  for (let i = 2; i < 10; i++) poolTx(POOL4, `w${i}in`, [seatEvent("Committed", MINT4, W[i], 1e8, 1e8)]);
  poolTx(POOL4, "w0less", [seatEvent("Withdrawn", MINT4, W[0], 1e8, 2e8)]);
  poolTx(POOL4, "settle4", [settled(MINT4, 1.5e9, 4e13, 10), trade(MINT4, keyOf(31), true, 1.5e9)]);
  poolTx(POOL4, "w10buy", [trade(MINT4, W[10], true, 1e8)]);
  let finalText;
  {
    chain.calls = [];
    const { r, j, text } = await birth(POOL4);
    finalText = text;
    const byW = Object.fromEntries((j.buyers ?? []).map((x) => [x.wallet, x]));
    line(j.launch?.firstBuy?.batch === true && j.launch.firstBuy.sol === 0.5 && !("tokens" in j.launch.firstBuy), "the creator's seat in the launch is its first buy, batch: true");
    line(j.buyers?.length === 10 && !byW[w[9]] && !byW[POOL4] && !byW[w[10]], "ten first wallets: the eleventh seat, the batch's own buy and a later buyer are not among them");
    line(byW[creator]?.creator && byW[creator].batch && byW[creator].seat?.sol === 0.5 && byW[creator].seat.settled, "the creator's seat: 0.5 SOL, settled");
    line(byW[w[0]]?.sol === 0.2 && byW[w[0]].seat?.sol === 0.2 && byW[w[0]].seat.settled && !byW[w[0]].seat.out,
      `a seat followed past the tenth wallet to the settle: first 0.2, then 0.3, at the settle ${byW[w[0]]?.seat?.sol} SOL`);
    line(byW[w[1]]?.seat?.sol === 0 && byW[w[1]].seat.out === true && byW[w[1]].seat.settled, "a seat emptied before the settle: 0 SOL, out");
    line(j.read === 15 && j.more === true, `the reading stops at the settle, with a transaction after it (read ${j.read}, more: ${j.more})`);
    line(j.complete && /s-maxage=3600/.test(r.headers.get("cache-control")), "final: cached at the edge for an hour");
  }
  {
    shift += 2 * 60 * 60 * 1000;
    chain.calls = [];
    const { r, text } = await birth(POOL4);
    line(r.status === 200 && text === finalText && chain.calls.length === 0, `two hours later: the same answer, from memory, no call to the node (${chain.calls.length})`);
    const { j } = await birth(POOL5);
    line(j.complete && calls("getSignaturesForAddress").length === 1 && !calls("getTransaction").length && !calls("getAccountInfo").length,
      "a coin that is not final is still kept: only a listing of what is new");
  }

  // a batch of fewer than ten seats: the settle's buy, by the pool itself, is not a buyer; a buy after the settle is
  const POOL9 = base58(keyOf(39)), MINT9 = keyOf(24), S1 = keyOf(25), L1 = keyOf(26);
  chain.accounts.set(POOL9, isPoolOf(MINT9));
  poolTx(POOL9, "launch9", [launched(MINT9, CREATOR), seatEvent("Committed", MINT9, CREATOR, 3e8, 3e8)]);
  poolTx(POOL9, "s1in", [seatEvent("Committed", MINT9, S1, 2e8, 2e8)]);
  poolTx(POOL9, "settle9", [settled(MINT9, 5e8, 1e13, 2), trade(MINT9, keyOf(39), true, 5e8)]);
  poolTx(POOL9, "l1buy", [trade(MINT9, L1, true, 1e8)]);
  {
    const { j } = await birth(POOL9);
    const order = (j.buyers ?? []).map((x) => x.wallet), last = j.buyers?.[2];
    line(j.complete && order.join() === [creator, base58(S1), base58(L1)].join() && !order.includes(POOL9),
      `two seats and the settle: the pool's own buy in it is not a buyer (${order.length} wallets)`);
    line(j.buyers?.[1]?.seat?.sol === 0.2 && j.buyers[1].seat.settled && last && !last.batch && !("seat" in last) && last.sol === 0.1,
      "and a buy after the settle is one, without a seat");
  }

  // a node error on a buyer's funding transaction: it is not read, so no later sender and no "none" stand for it; the
  // other buyers go on, the answer stays incomplete, and the next ask tries the same transaction again
  const POOL10 = base58(keyOf(40)), MINT10 = keyOf(27), [X, Y, Z, F1, F2] = [41, 42, 43, 44, 45].map((n) => base58(keyOf(n)));
  chain.accounts.set(POOL10, isPoolOf(MINT10));
  const xFund = walletTx(X, "xFund", { from: F1 });
  walletTx(X, "xLater", { from: F2 });
  walletTx(Y, "yFund", { from: F2 });
  const zSpends = [walletTx(Z, "zSpend1"), walletTx(Z, "zSpend2"), walletTx(Z, "zSpend3")];
  poolTx(POOL10, "launch10", [launched(MINT10, CREATOR)]);
  poolTx(POOL10, "buyX", [trade(MINT10, keyOf(41), true, 1e8)]);
  poolTx(POOL10, "buyZ", [trade(MINT10, keyOf(43), true, 1e8)]);
  poolTx(POOL10, "buyY", [trade(MINT10, keyOf(42), true, 1e8)]);
  chain.errs.set(xFund, 1); chain.errs.set(zSpends[0], 2);
  {
    chain.calls = [];
    let { r, j } = await birth(POOL10);
    let byW = Object.fromEntries((j.buyers ?? []).map((x) => [x.wallet, x]));
    line(!j.complete && byW[X]?.funding === null && byW[Y]?.funding?.by === F2 && calls("getTransaction", xFund).length === 1 && /s-maxage=1\b/.test(r.headers.get("cache-control")),
      "a node error on a buyer's oldest transaction: no later sender for it, the next buyers go on, not complete");
    line(byW[Z]?.funding === null && calls("getTransaction", zSpends[0]).length === 1 && !calls("getTransaction", zSpends[1]).length, "and no \"none\" for one whose oldest was not read");
    ({ j } = await birth(POOL10));
    byW = Object.fromEntries((j.buyers ?? []).map((x) => [x.wallet, x]));
    line(!j.complete && byW[X]?.funding?.by === F1 && byW[X].funding.signature === xFund && byW[Z]?.funding === null,
      "asked again: the same transaction is read and its sender is the funder; one still failing stays unread");
    ({ j } = await birth(POOL10));
    byW = Object.fromEntries((j.buyers ?? []).map((x) => [x.wallet, x]));
    const zAsked = zSpends.map((s) => calls("getTransaction", s).length);
    line(j.complete && byW[Z]?.funding?.none === true && zAsked.join() === "3,1,1", `none once its oldest three were all served (asked ${zAsked.join(", ")} times)`);
  }

  // two asks at once: the first one did not list (its last listing was 59 s before) and is on its last call when a
  // second one comes, a minute after that listing. The second may not open a listing under the first, which is past
  // its own listing and would end done with that one unread: the next ask a minute on lists what is new
  const POOLR = base58(keyOf(61)), MINTR = keyOf(62), [G1, G2, G3, GF] = [63, 64, 65, 66].map((n) => base58(keyOf(n)));
  chain.accounts.set(POOLR, isPoolOf(MINTR));
  walletTx(G1, "g1Fund", { from: GF });
  const g2Fund = walletTx(G2, "g2Fund", { from: GF });
  poolTx(POOLR, "launchR", [launched(MINTR, CREATOR)]);
  poolTx(POOLR, "buyG1", [trade(MINTR, keyOf(63), true, 1e8)]);
  const lastR = poolTx(POOLR, "buyG2", [trade(MINTR, keyOf(64), true, 1e8)]);
  chain.errs.set(g2Fund, 1);
  {
    chain.calls = [];
    let { j } = await birth(POOLR);                      // G2's funding is not served: not complete
    shift += 59_000; chain.delay = 300;
    const runA = birth(POOLR);                           // reads it again, slowly
    for (let k = 0; k < 400 && calls("getTransaction", g2Fund).length < 2; k++) await new Promise((ok) => setTimeout(ok, 5));
    shift += 2_000;
    const runB = birth(POOLR);
    const [a1, b1] = await Promise.all([runA, runB]);
    chain.delay = 0;
    line(a1.r.status === 200 && b1.r.status === 200 && a1.j.complete && b1.j.buyers.find((x) => x.wallet === G2)?.funding?.by === GF,
      "an ask that comes while another is on its last call gets that one's answer");
    const newer = poolTx(POOLR, "buyG3", [trade(MINTR, keyOf(65), true, 1e8)]);
    shift += 61_000; chain.calls = [];
    ({ j } = await birth(POOLR));
    const listedR = calls("getSignaturesForAddress", POOLR);
    line(j.complete && j.buyers.some((x) => x.wallet === G3 && x.signature === newer) && listedR.length === 1 && listedR[0].params[1].until === lastR,
      `and a minute on, what is new is listed and read: ${j.buyers.length} buyers (${listedR.length} listing, after the newest seen)`);
  }

  // a long batch: 61 transactions with its events before the settle (one wallet in and out 25 times, not one of the
  // first ten). The window does not stop the reading while the first seats wait on the settle
  const POOLL = base58(keyOf(67)), MINTL = keyOf(68), V = Array.from({ length: 9 }, (_, i) => keyOf(69 + i)), v = V.map(base58);
  chain.accounts.set(POOLL, isPoolOf(MINTL));
  poolTx(POOLL, "launchL", [launched(MINTL, CREATOR), seatEvent("Committed", MINTL, CREATOR, 1e8, 1e8)]);
  for (let i = 0; i < 9; i++) poolTx(POOLL, `v${i}in`, [seatEvent("Committed", MINTL, V[i], 2e8, 2e8)]);
  for (let i = 0; i < 25; i++) {
    poolTx(POOLL, `cyc${i}in`, [seatEvent("Committed", MINTL, keyOf(78), 1e6, 1e6)]);
    poolTx(POOLL, `cyc${i}out`, [seatEvent("Withdrawn", MINTL, keyOf(78), 1e6, 0)]);
  }
  poolTx(POOLL, "v0more", [seatEvent("Committed", MINTL, V[0], 1e8, 3e8)]);
  poolTx(POOLL, "settleL", [settled(MINTL, 2e9, 6e13, 10), trade(MINTL, keyOf(67), true, 2e9)]);
  poolTx(POOLL, "lateL", [trade(MINTL, keyOf(79), true, 1e8)]);
  {
    const { r, j } = await birth(POOLL);
    const seat0 = j.buyers?.find((x) => x.wallet === v[0])?.seat;
    line(j.buyers?.length === 10 && !j.buyers.some((x) => x.wallet === base58(keyOf(78))) && seat0?.sol === 0.3 && seat0.settled && j.buyers.every((x) => x.seat?.settled),
      `a batch past the window of 60 before its settle: the first seats followed on to it (${seat0?.sol} SOL, settled: ${seat0?.settled})`);
    line(j.complete && j.read === 62 && j.more && /s-maxage=3600/.test(r.headers.get("cache-control")), `and the reading stops at the settle, final (read ${j.read}, more: ${j.more})`);
  }

  // only FETCH stops it: a settle after 200 transactions that only name the pool is not reached, and the birth is final
  // with its seat not settled
  const POOLF = base58(keyOf(80)), MINTF = keyOf(81);
  chain.accounts.set(POOLF, isPoolOf(MINTF));
  poolTx(POOLF, "launchF", [launched(MINTF, CREATOR), seatEvent("Committed", MINTF, CREATOR, 1e8, 1e8)]);
  spam(POOLF, 200);
  poolTx(POOLF, "settleF", [settled(MINTF, 1e8, 3e12, 1), trade(MINTF, keyOf(80), true, 1e8)]);
  {
    chain.calls = [];
    const { r, j } = await birth(POOLF);
    line(j.complete && j.more && j.buyers[0]?.seat?.settled === false && j.buyers[0].seat.sol === 0.1 && calls("getTransaction").length === 200 && /s-maxage=3600/.test(r.headers.get("cache-control")),
      `a settle past FETCH: ${calls("getTransaction").length} fetched, final, the seat not settled`);
  }

  // a refunded batch (under 0.01 SOL) with three seats: one left all of it and came back, and a transaction carries
  // another pool's seat events and settle before this pool's own commit. Only this pool's events count
  const POOLRF = base58(keyOf(82)), MINTRF = keyOf(83), [R1, R2, R3, OTHERRF, LATE] = [84, 85, 86, 87, 88].map(keyOf);
  chain.accounts.set(POOLRF, isPoolOf(MINTRF));
  poolTx(POOLRF, "launchRF", [launched(MINTRF, CREATOR), seatEvent("Committed", MINTRF, CREATOR, 3e6, 3e6, 3e6)]);
  poolTx(POOLRF, "r1in", [seatEvent("Committed", MINTRF, R1, 1e6, 1e6, 4e6)]);
  poolTx(POOLRF, "r2in", [seatEvent("Committed", MINTRF, R2, 2e6, 2e6, 6e6)]);
  poolTx(POOLRF, "r2out", [seatEvent("Withdrawn", MINTRF, R2, 2e6, 0, 4e6)]);
  // the other pool's withdrawal comes after this pool's commit, so it would leave R1's seat empty if it counted
  poolTx(POOLRF, "mixedRF", [seatEvent("Committed", OTHERRF, R3, 5e8, 5e8, 5e8), settled(OTHERRF, 5e8, 1e13, 1),
    seatEvent("Committed", MINTRF, R1, 1e6, 2e6, 5e6), seatEvent("Withdrawn", OTHERRF, R1, 1e6, 0, 0)]);
  poolTx(POOLRF, "r2back", [seatEvent("Committed", MINTRF, R2, 1e6, 1e6, 6e6)]);
  poolTx(POOLRF, "settleRF", [settled(MINTRF, 6e6, 0, 3, true)]);
  poolTx(POOLRF, "claimRF", [claimed(MINTRF, R1, 2e6, true)]);
  poolTx(POOLRF, "lateRF", [trade(MINTRF, LATE, true, 1e8)]);
  {
    const { j } = await birth(POOLRF);
    const byW = Object.fromEntries((j.buyers ?? []).map((x) => [x.wallet, x]));
    const [r1, r2] = [byW[base58(R1)], byW[base58(R2)]];
    line(j.complete && !j.more && j.read === 9 && (j.buyers ?? []).map((x) => x.wallet).join() === [creator, base58(R1), base58(R2), base58(LATE)].join()
      && j.buyers.slice(0, 3).every((x) => x.batch && x.seat.settled) && byW[creator].seat.sol === 0.003 && !byW[base58(LATE)].batch,
      `a refunded batch: three seats settled with the SOL in them, and a buy after it (${j.buyers?.length} buyers, read ${j.read})`);
    line(r2?.sol === 0.002 && r2.seat?.sol === 0.001 && r2.seat.out === false, `a seat that left all of it and came back: ${r2?.seat?.sol} SOL at the settle, out: ${r2?.seat?.out}`);
    line(!byW[base58(R3)] && r1?.seat?.sol === 0.002 && r1.seat.out === false,
      `another pool's seat events and settle in the same transaction are not this pool's (R1's seat ${r1?.seat?.sol} SOL, out: ${r1?.seat?.out})`);
  }

  // a paid node that refuses a whole batch of transactions (HTTP 429): an answer with what it read before it (nothing
  // here), and the next ask reads on from there
  const POOLP = base58(keyOf(92)), MINTP = keyOf(93);
  chain.accounts.set(POOLP, isPoolOf(MINTP));
  const launchP = poolTx(POOLP, "launchP", [launched(MINTP, CREATOR)]);
  poolTx(POOLP, "buyP", [trade(MINTP, keyOf(94), true, 1e8)]);
  {
    chain.calls = []; chain.busy.set(launchP, 1);
    let { r, j } = await birth(POOLP);
    line(r.status === 200 && j && !j.complete && j.read === 0 && /s-maxage=1\b/.test(r.headers.get("cache-control")), `a paid node's 429 on a batch: ${r.status}, not complete`);
    chain.calls = [];
    ({ r, j } = await birth(POOLP));
    line(j.complete && j.read === 2 && j.buyers.length === 1 && !calls("getAccountInfo").length && !calls("getSignaturesForAddress", POOLP).length,
      "the next ask reads on from there: no pool check, no listing again");
  }

  // a paid node with a rate of 5 transactions a second: each batch of 10 gets 5 served and 5 refused (429 in its
  // answer). What was served is read, nothing is asked again in a loop, and each ask a second on reads on
  const POOLT = base58(keyOf(95)), MINTT = keyOf(96);
  chain.accounts.set(POOLT, isPoolOf(MINTT));
  poolTx(POOLT, "launchT", [launched(MINTT, CREATOR)]);
  for (let i = 0; i < 12; i++) poolTx(POOLT, `buyT${i}`, [trade(MINTT, keyOf(110 + i), true, 1e8)]);
  {
    chain.limit = 5; chain.window = []; chain.calls = [];
    let { r, j } = await birth(POOLT);
    line(r.status === 200 && j && !j.complete && j.read === 5 && j.buyers.length === 4 && calls("getTransaction").length === 10,
      `a paid node's 429 on part of a batch: the 5 served are read (read ${j?.read}, ${calls("getTransaction").length} asked), not complete`);
    shift += 1100;
    ({ j } = await birth(POOLT));
    line(!j.complete && j.read === 10, `a second later the next ask reads on (read ${j.read})`);
    shift += 1100;
    ({ r, j } = await birth(POOLT));
    line(j.complete && j.read === 11 && j.buyers.length === 10 && j.buyers.every((x) => x.funding?.none) && /s-maxage=3600/.test(r.headers.get("cache-control")),
      `and a second after that the birth is whole: ${j.buyers.length} buyers, read ${j.read}, final`);
    chain.limit = Infinity;
  }

  // a paid node on a plan that takes no batches (one error with id null, alone or in a list, an error for each call, or
  // HTTP 413): the birth reads the same transactions as single calls, whole in one ask. RPC_BATCH=0 sends it none from
  // the start
  {
    const { noBatches = {} } = await import("./history.mjs");
    let n = 170;
    const named = { object: "one error (id null)", list: "a list with one error (id null)", each: "an error for each call" };
    for (const how of ["object", "list", "each", 413, "RPC_BATCH=0"]) {
      const POOLN = base58(keyOf(n++)), MINTN = keyOf(n++);
      chain.accounts.set(POOLN, isPoolOf(MINTN));
      poolTx(POOLN, `launchN${how}`, [launched(MINTN, CREATOR), trade(MINTN, CREATOR, true, 1e8)]);
      for (let i = 0; i < 11; i++) poolTx(POOLN, `buyN${how}${i}`, [trade(MINTN, keyOf(150 + i), true, 1e8)]);
      delete noBatches.devnet; chain.noBatch = how === "RPC_BATCH=0" ? null : how; chain.batches = 0; chain.calls = [];
      const { r, j } = await birth(POOLN, how === "RPC_BATCH=0" ? { ...env, RPC_BATCH: "0" } : env);
      const singles = calls("getTransaction").length;
      line(r.status === 200 && j?.complete && j.read === 10 && j.buyers.length === 10 && j.buyers.every((x) => x.funding?.none) && chain.batches === (chain.noBatch ? 1 : 0) && singles === 10,
        `a birth with ${named[how] ? `a node that answers a batch with ${named[how]}` : typeof how === "number" ? `a node that answers a batch with HTTP ${how}` : how}: whole in one ask, ${chain.batches} batch(es) sent, ${singles} transactions asked for (read ${j?.read}, ${j?.buyers?.length} buyers)`);
    }
    chain.noBatch = null; delete noBatches.devnet;
  }

  // an HTTP error on a buyer's funding transaction (500, with a JSON-RPC error in it) is that transaction not served:
  // the other buyers go on, and the next ask reads it
  {
    const POOLH = base58(keyOf(136)), MINTH = keyOf(137), [H1, H2, HF] = [138, 139, 141].map((k) => base58(keyOf(k)));
    chain.accounts.set(POOLH, isPoolOf(MINTH));
    const h1Fund = walletTx(H1, "h1Fund", { from: HF });
    walletTx(H2, "h2Fund", { from: HF });
    poolTx(POOLH, "launchH", [launched(MINTH, CREATOR)]);
    poolTx(POOLH, "buyH1", [trade(MINTH, keyOf(138), true, 1e8)]);
    poolTx(POOLH, "buyH2", [trade(MINTH, keyOf(139), true, 1e8)]);
    chain.http.set(h1Fund, 1); chain.calls = [];
    let { r, j } = await birth(POOLH);
    let byW = Object.fromEntries((j?.buyers ?? []).map((x) => [x.wallet, x]));
    line(r.status === 200 && j && !j.complete && byW[H1]?.funding === null && byW[H2]?.funding?.by === HF,
      "an HTTP 500 on a buyer's funding transaction: not read, the next buyer goes on, not complete");
    ({ j } = await birth(POOLH));
    byW = Object.fromEntries((j?.buyers ?? []).map((x) => [x.wallet, x]));
    line(j?.complete && byW[H1]?.funding?.signature === h1Fund, "and the next ask reads it");
  }

  // 5,000 transactions exactly: the start is in them (not tooOld); spam that only names the pool stops at 200 fetched.
  // 5,001: its start is further back than this pages.
  const POOL6 = base58(keyOf(33)), MINT6 = keyOf(21), POOL7 = base58(keyOf(34));
  chain.accounts.set(POOL6, isPoolOf(MINT6)); chain.accounts.set(POOL7, isPoolOf(keyOf(22)));
  poolTx(POOL6, "launch6", [launched(MINT6, CREATOR)]);
  spam(POOL6, 4999);
  poolTx(POOL7, "launch7", [launched(keyOf(22), CREATOR)]);
  spam(POOL7, 5000);
  {
    chain.calls = [];
    let { r, j } = await birth(POOL6);
    line(!j.tooOld && j.launch?.signature === sigOf("launch6") && calls("getSignaturesForAddress", POOL6).length === 6, `exactly 5,000: five pages and one more look, the start found (tooOld: ${j.tooOld})`);
    line(j.complete && j.read === 1 && j.more === true && calls("getTransaction").length === 200 && /s-maxage=3600/.test(r.headers.get("cache-control")),
      `spam after the launch: ${calls("getTransaction").length} fetched, read ${j.read}, more: ${j.more}, final`);
    chain.calls = [];
    ({ r, j } = await birth(POOL7));
    line(j.tooOld && j.complete && j.more && !j.buyers.length && !calls("getTransaction").length, `5,001: tooOld, nothing fetched (${calls("getSignaturesForAddress").length} listings)`);
  }

  // what the program owns and is not a pool: a seat, the config
  {
    const SEAT = base58(keyOf(35)), CONF = base58(keyOf(36)), ELSE = base58(keyOf(37));
    chain.accounts.set(SEAT, { owner: PROGRAM, data: accountData("Seat", keyOf(9)) });
    chain.accounts.set(CONF, { owner: PROGRAM, data: accountData("Config", keyOf(9)) });
    chain.accounts.set(ELSE, { owner: "11111111111111111111111111111111", data: accountData("Pool", MINT) });
    const seat = await birth(SEAT), conf = await birth(CONF), other = await birth(ELSE);
    line(seat.r.status === 404 && conf.r.status === 404 && other.r.status === 404, `a seat, the config, a Pool-like account of another program: not pools (${seat.r.status} ${conf.r.status} ${other.r.status})`);
  }

  // the public node: the birth waits on the mark the history sets
  {
    const real = CLUSTERS.devnet.publicRpc;
    CLUSTERS.devnet.publicRpc = CHAIN;
    const POOL8 = base58(keyOf(38));
    chain.accounts.set(POOL8, isPoolOf(keyOf(23)));
    poolTx(POOL8, "launch8", [launched(keyOf(23), CREATOR)]);
    publicPace.devnet = Date.now() + 30_000;             // as if the history had just taken the node's turns
    chain.calls = [];
    const t0 = realNow();
    let { j } = await birth(POOL8, { RPC_URL_DEVNET: "" });
    line(j && !j.complete && !j.buyers.length && !chain.calls.length && realNow() - t0 < 3000, "on the public node a birth keeps the history's pace: no call before the mark, the pool check included");
    const mark = Date.now() + 500;
    publicPace.devnet = mark;
    ({ j } = await birth(POOL8, { RPC_URL_DEVNET: "" }));
    const gaps = chain.calls.slice(1).map((x, i) => x.t - chain.calls[i].t);
    line(j.complete && chain.calls[0]?.method === "getAccountInfo" && chain.calls[0].t >= mark - 5 && chain.calls.length === 3 && gaps.every((g) => g >= PUBLIC_GAP - PACE_SLACK),
      `and with the mark near: its ${chain.calls.length} calls, the first at the mark, then ${Math.min(...gaps)} ms apart at least`);
    publicPace.devnet = 0;
    CLUSTERS.devnet.publicRpc = real;
  }

  // the public node answers 429: on the pool check, then on a transaction. Each answer is a 200 with what it has, not
  // complete; nothing in this instance calls the node for 12 s (an ask then comes back at once); after that the
  // reading goes on from where it stopped, with nothing read again
  {
    const real = CLUSTERS.devnet.publicRpc;
    CLUSTERS.devnet.publicRpc = CHAIN;
    const POOLB = base58(keyOf(89)), MINTB = keyOf(90), Q = base58(keyOf(91)), pub = { RPC_URL_DEVNET: "" };
    chain.accounts.set(POOLB, isPoolOf(MINTB));
    const launchB = poolTx(POOLB, "launchB", [launched(MINTB, CREATOR)]);
    const buyQ = poolTx(POOLB, "buyQ", [trade(MINTB, keyOf(91), true, 1e8)]);
    publicPace.devnet = 0; chain.calls = [];
    chain.busy.set("getAccountInfo", 1);
    let { r, j } = await birth(POOLB, pub);
    line(r.status === 200 && j && !j.complete && !j.launch && publicPace.devnet >= Date.now() + 11_000 && /s-maxage=1\b/.test(r.headers.get("cache-control")),
      `a 429 on the pool check: ${r.status}, not complete (ask again), and no call to the public node for 12 s`);
    shift += 12_000; chain.calls = [];
    chain.busy.set(buyQ, 1);
    ({ r, j } = await birth(POOLB, pub));
    line(r.status === 200 && !j.complete && j.read === 1 && j.launch?.signature === launchB && !j.buyers.length && publicPace.devnet >= Date.now() + 11_000,
      `after the pause: a 429 on its second transaction, the answer has the launch before it (read ${j.read}), not complete`);
    chain.calls = [];
    const t0 = realNow();
    ({ r, j } = await birth(POOLB, pub));
    line(r.status === 200 && !j.complete && j.read === 1 && !chain.calls.length && realNow() - t0 < 1000, `asked again during the pause: what it has, at once (${realNow() - t0} ms), no call`);
    shift += 12_000; chain.calls = [];
    ({ r, j } = await birth(POOLB, pub));
    line(j.complete && j.buyers[0]?.wallet === Q && j.buyers[0].funding?.none && chain.calls.map((x) => x.method).join() === "getTransaction,getSignaturesForAddress" && chain.calls[0].params[0] === buyQ,
      `after the pause: on from the refused transaction, nothing read again (${chain.calls.length} calls)`);
    publicPace.devnet = 0;
    CLUSTERS.devnet.publicRpc = real;
  }
  Date.now = realNow;
  chainNode.close();
}

/* ---------- the pool list: every pool for every visitor at once ---------- */
{
  const { handlePools, mintMetadata } = await import("./pools.mjs");
  const { noBatches = {} } = await import("./history.mjs");
  const { base58 } = await import("./config.mjs");
  delete noBatches.devnet;
  const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb", TAG = createHash("sha256").update("account:Pool").digest().subarray(0, 8);
  const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
  const key = (kind, n) => { const b = Buffer.alloc(32, kind); b.writeUInt32LE(n + 1, 0); return b; };
  const str = (s) => { const v = Buffer.from(s, "utf8"), n = Buffer.alloc(4); n.writeUInt32LE(v.length); return Buffer.concat([n, v]); };
  const tlv = (type, body) => { const h = Buffer.alloc(4); h.writeUInt16LE(type, 0); h.writeUInt16LE(body.length, 2); return Buffer.concat([h, body]); };
  /** A Token-2022 mint as the launch leaves it: its metadata pointer, then its metadata. */
  const mintOf = (mint, name, symbol, uri) => Buffer.concat([Buffer.alloc(166, 0), tlv(18, Buffer.concat([Buffer.alloc(32), mint])),
    tlv(19, Buffer.concat([Buffer.alloc(32), mint, str(name), str(symbol), str(uri), Buffer.alloc(4)]))]).toString("base64");
  const account = (data, owner) => ({ data: [data.toString("base64"), "base64"], executable: false, lamports: 3_285_120, owner, rentEpoch: 18446744073709551615, space: data.length });

  // a node with n pools (the newest the last made) and their mints, plus four accounts that are not pools, as a node
  // that ignores the filters would send them: a seat and the config (the program's), a Pool-like account of another
  // program, and a Pool's mark on an account of another size. It counts requests, account lists, mint calls and mints.
  // delay: each call of mints that long; listDelay: the account list that long; refuse: the account list answered 429
  const ln = { text: "", mints: new Map(), requests: 0, gpa: 0, gma: 0, asked: [], delay: 0, listDelay: 0, refuse: false, down: false, times: [] };
  const NOT_POOLS = [];
  // a coin's metadata; `long`: as long as the program allows (a name of 32 bytes, a symbol of 10, a link of 200)
  const meta = (n, long) => (long ? [`Coin ${n}`.padEnd(32, "x"), `C${n}`.padEnd(10, "x"), `https://nox.example/c/${n}.json`.padEnd(200, "x")] : [`Coin ${n}`, `C${n}`, `https://nox.example/c/${n}.json`]);
  // volume: pool i's volume (the last amount), the newest the most traded unless said
  function makeChain(n, from, long = false, volume = (i) => 5e8 + i) {
    const list = [];
    ln.mints = new Map();
    for (let i = 0; i < n; i++) {
      const d = Buffer.alloc(344), mint = key(7, from + i);
      TAG.copy(d, 0); mint.copy(d, 8);
      for (let k = 0; k < 4; k++) key(20 + k, from + i).copy(d, 40 + 32 * k);
      [30e9, 1e6 * i, 1e15 - i, 42e9, 420e9, 0, i, i, 0, 0, volume(i)].forEach((v, k) => d.writeBigUInt64LE(BigInt(v), 168 + 8 * k));
      d.writeBigInt64LE(BigInt(1_800_000_000 + i), 256); d.writeUInt16LE(100, 272); d.writeUInt16LE(5000, 274);
      list.push({ pubkey: base58(key(9, from + i)), account: account(d, PROGRAM) });
      ln.mints.set(base58(mint), mintOf(mint, ...meta(from + i, long)));
    }
    const odd = (tag, size, owner, k) => { const d = Buffer.alloc(size); tag.copy(d, 0); key(8, from + k).copy(d, 8); d.writeBigInt64LE(9_000_000_000n, Math.min(256, size - 8)); return { pubkey: base58(key(10, from + k)), account: account(d, owner) }; };
    const mark = (name) => createHash("sha256").update(`account:${name}`).digest().subarray(0, 8);
    const others = [odd(mark("Seat"), 344, PROGRAM, 0), odd(mark("Config"), 344, PROGRAM, 1), odd(TAG, 344, "11111111111111111111111111111111", 2), odd(TAG, 120, PROGRAM, 3)];
    NOT_POOLS.length = 0; NOT_POOLS.push(...others.map((a) => a.pubkey));
    list.splice(Math.floor(n / 2), 0, ...others);
    ln.text = JSON.stringify(list);
  }
  const listNode = createServer((req, res) => {
    let body = ""; req.on("data", (c) => { body += c; });
    req.on("end", async () => {
      ln.requests++; ln.times.push(Date.now());
      if (ln.down) { res.writeHead(500, { "content-type": "text/plain" }).end("down"); return; }
      const parsed = JSON.parse(body), list = Array.isArray(parsed) ? parsed : [parsed];
      if (!Array.isArray(parsed) && parsed.method === "getProgramAccounts") {
        ln.gpa++;
        if (ln.refuse) { res.writeHead(429, { "content-type": "text/plain" }).end("slow down"); return; }
        if (ln.listDelay) await sleep(ln.listDelay);
        res.writeHead(200, { "content-type": "application/json" }).end(`{"jsonrpc":"2.0","id":${JSON.stringify(parsed.id)},"result":${ln.text}}`);
        return;
      }
      if (ln.delay) await sleep(ln.delay);
      const out = list.map((c) => {
        if (c.method !== "getMultipleAccounts") return { jsonrpc: "2.0", id: c.id, error: { code: -32601, message: "no" } };
        ln.gma++; ln.asked.push(...c.params[0]);
        return { jsonrpc: "2.0", id: c.id, result: { context: { slot: 1 }, value: c.params[0].map((m) => (ln.mints.has(m) ? { data: [ln.mints.get(m), "base64"], executable: false, lamports: 1, owner: TOKEN_2022, rentEpoch: 0, space: 400 } : null)) } };
      });
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(Array.isArray(parsed) ? out : out[0]));
    });
  });
  await new Promise((ok) => listNode.listen(0, "127.0.0.1", ok));
  const LIST_UP = `http://127.0.0.1:${listNode.address().port}`, env = { RPC_URL_DEVNET: LIST_UP };
  const ask = async (q = "", e = env, headers = {}) => {
    const r = await handlePools(new Request(`${SITE}/api/pools?cluster=devnet${q}`, { headers: { "x-forwarded-for": `10.4.${++ip % 250}.${ip % 7}`, ...headers } }), e);
    const text = await r.text();
    let j = null;
    try { j = JSON.parse(text); } catch { /* not JSON: j stays null */ }
    return { r, text, j };
  };
  const counts = () => ({ requests: ln.requests, gpa: ln.gpa, gma: ln.gma });
  const zero = () => { ln.requests = 0; ln.gpa = 0; ln.gma = 0; ln.asked = []; ln.times = []; };
  const realNow = Date.now;
  let shift = 0;
  Date.now = () => realNow() + shift;
  const KB = (n) => `${Math.floor(n / 1024)} KB`;

  const mm = mintMetadata(Buffer.from(mintOf(key(7, 1), "Nox ✶", "NOX", "https://nox.example/x.json"), "base64"));
  line(mm.join("|") === "Nox ✶|NOX|https://nox.example/x.json" && mintMetadata(Buffer.alloc(200)).join("") === "", `a mint's metadata decode (${mm.join(", ")}); a mint without them gives none`);
  const away = await ask("", env, { origin: "https://elsewhere.example" });
  line(away.r.status === 403, "a page on another site is refused");
  const post = await handlePools(new Request(`${SITE}/api/pools?cluster=devnet`, { method: "POST", body: "{}" }), env);
  line(post.status === 405, "POST is refused");
  const main = await handlePools(new Request(`${SITE}/api/pools?cluster=mainnet`), env), other = await handlePools(new Request(`${SITE}/api/pools?cluster=testnet`), env);
  line(main.status === 503 && other.status === 400, `mainnet without a node here: ${main.status}; an unknown cluster is refused (${other.status})`);

  let from = 100_000;
  // mainnet: the list is read at most every 15 s (each read is a getProgramAccounts on the paid node), and the edge
  // keeps a whole answer as long. These pools are the devnet program's, so mainnet's list is empty
  {
    const menv = { RPC_URL_MAINNET: LIST_UP };
    const askMain = async () => { const r = await handlePools(new Request(`${SITE}/api/pools?cluster=mainnet&board=1`, { headers: { "x-forwarded-for": `10.5.${++ip % 250}.1` } }), menv); return { r, j: await r.json() }; };
    makeChain(3, from); from += 13; zero();
    const a = await askMain(); shift += 14_000;
    const b = await askMain(); shift += 1100;
    const c = await askMain();
    line(a.r.status === 200 && a.j.total === 0 && /s-maxage=15\b/.test(a.r.headers.get("cache-control")) && b.j.at === a.j.at && c.j.at > a.j.at && ln.gpa === 2,
      `mainnet: ${a.r.headers.get("cache-control")}; 14 s on the same list, 15.1 s on a new one (${ln.gpa} account lists for 3 asks)`);
  }
  for (const n of [400, 2000, 7000]) {
    const long = n === 7000;                             // the largest list with the longest metadata
    makeChain(n, from, long); from += n + 10;
    shift += 61_000; zero();                             // past the list read for the last size, and past giving it when the node fails
    // fifty visitors open the board at once
    const t0 = realNow();
    const board = await Promise.all(Array.from({ length: 50 }, () => ask("&board=1")));
    const took = realNow() - t0, b = board[0], size = Buffer.byteLength(b.text), per = (size - 60) / n, first = counts();
    const names = b.j?.pools?.every((row, k) => { const [name, symbol] = meta(from - 11 - k, long); return row[1] === name && row[2] === symbol; });
    line(board.every((x) => x.r.status === 200 && x.text === b.text) && b.j.total === n && b.j.pools.length === n && !b.j.cut && names && took < 5000,
      `${n} pools${long ? " (with the longest metadata)" : ""}: 50 visitors at once get the same board, all ${b.j?.pools?.length} named, newest first, in ${took} ms`);
    line(first.gpa === 1 && first.gma === Math.ceil(n / 100) && first.requests === 1 + Math.ceil(n / 1000) && new Set(ln.asked).size === n && ln.asked.length === n,
      `the node: ${first.gpa} account list and each mint once (${first.gma} calls of 100 in ${first.requests - 1} batch${first.requests === 2 ? "" : "es"}), for all 50: ${(first.requests / 50).toFixed(2)} requests a visitor`);
    line(size < 4 * 1024 * 1024 && /s-maxage=4\b/.test(b.r.headers.get("cache-control")) && /stale-while-revalidate=\d+/.test(b.r.headers.get("cache-control")),
      `the board's answer: ${KB(size)}, ${per.toFixed(0)} bytes a pool (about ${Math.floor((4 * 1024 * 1024 - 60) / per).toLocaleString("en-US")} pools under 4 MB), cached at the edge: ${b.r.headers.get("cache-control")}`);
    // the landing's 12 and a whole list, from the same read
    zero();
    const t1 = realNow();
    const [land, whole] = await Promise.all([Promise.all(Array.from({ length: 50 }, () => ask("&limit=12"))), ask("")]);
    const took2 = realNow() - t1, l = land[0].j, w = whole.j, wsize = Buffer.byteLength(whole.text);
    line(land.every((x) => x.r.status === 200) && l.pools.length === 12 && l.total === n && l.pools.every((row) => row.length === 5 && Buffer.from(row[1], "base64").length === 344) && ln.requests === 0 && took2 < 1000,
      `50 landings and a whole list a moment later: nothing asked of the node, 12 whole pools each (${KB(Buffer.byteLength(land[0].text))}), in ${took2} ms`);
    const fits = Math.floor((4 * 1024 * 1024) / ((wsize - 60) / w.pools.length));
    line(w.total === n && !w.pools.some((row) => NOT_POOLS.includes(row[0])) && w.pools.every((row) => Buffer.from(row[1], "base64").length === 344),
      "only Pool accounts of the program: the seat, the config, another program's account and a smaller one are left out");
    line(whole.r.status === 200 && wsize < 4 * 1024 * 1024 && w.total === n && (!long ? !w.cut && w.pools.length === n : w.cut && w.pools.length < n && w.pools[0][0] === b58Of(from - 11)),
      `the whole list (listPools() with no option): ${KB(wsize)}, ${w.pools.length} of ${n}${w.cut ? ", the newest that fit, cut: true" : ""} (about ${fits.toLocaleString("en-US")} pools fit${long ? " with the longest metadata" : ""})`);
    if (w.cut) {
      // the next page: the pools after the last one sent, by its openedAt and mint
      const last = Buffer.from(w.pools.at(-1)[1], "base64"), rest = await ask(`&after=${last.readBigInt64LE(256)}.${base58(last.subarray(8, 40))}`);
      const all = [...w.pools, ...(rest.j?.pools ?? [])].map((row) => row[0]);
      line(rest.r.status === 200 && rest.j.cut === false && all.length === n && all.every((a, k) => a === b58Of(from - 11 - k)),
        `and after=<openedAt>.<mint> of its last pool: the other ${rest.j?.pools?.length}, so the ${all.length} come newest first, none twice, none missed`);
      const bad = await ask("&after=yesterday");
      line(bad.r.status === 400, `an after= that does not name a pool is refused (${bad.r.status})`);
    }
    // the edge's copy runs out: one more read of the list, no mint again
    shift += 4100; zero();
    await Promise.all(Array.from({ length: 50 }, () => ask("&board=1")));
    line(ln.gpa === 1 && ln.gma === 0, `4 s on, 50 more visitors: ${ln.gpa} account list, ${ln.gma} mint calls`);
    // the door, as the board read it before: the whole account list for each visitor, shared only under 256 KB
    zero();
    const gpa = call("getProgramAccounts", [PROGRAM, { encoding: "base64", filters: [{ dataSize: 344 }, { memcmp: { offset: 0, bytes: base58(TAG) } }] }]);
    const d1 = await rpc(gpa, { env }), d2 = await rpc(gpa, { env }), dsize = Buffer.byteLength(await d1.text());
    line(n < 7000 ? d1.status === 200 && ln.gpa === (dsize > 256 * 1024 ? 2 : 1) : d1.status === 502 && d2.status === 502,
      `the old way, through /api/rpc: ${d1.status === 200 ? `${KB(dsize)} for each visitor, ${ln.gpa} reads for 2 visitors` : `${d1.status}, too large`}`);
  }
  function b58Of(n) { return base58(key(9, n)); }

  // metadata slow to come (2.2 s a batch): the answer gives what is in after 5 s, with null for the rest, kept 1 s at
  // the edge; the next answer waits for the batch under way and is whole. No mint is read twice
  {
    makeChain(2500, from); from += 2510;
    shift += 61_000; zero(); ln.delay = 2200;
    const t0 = realNow();
    let a = await ask("&board=1");
    const took = realNow() - t0, unnamed = a.j?.pools?.filter((row) => row[1] === null).length;
    line(a.r.status === 200 && a.j.pools.length === 2500 && unnamed === 500 && /s-maxage=1\b/.test(a.r.headers.get("cache-control")) && took < 6000,
      `metadata slow to come: an answer in ${(took / 1000).toFixed(1)} s, ${unnamed} of 2,500 without names (null), kept 1 s at the edge`);
    a = await ask("&board=1");
    ln.delay = 0;
    line(a.j?.pools?.every((row) => typeof row[1] === "string") && /s-maxage=4\b/.test(a.r.headers.get("cache-control")) && ln.asked.length === 2500 && new Set(ln.asked).size === 2500,
      `the next answer is whole, and each mint was read once (${ln.asked.length})`);
  }

  // the node fails: the list read last is given for a minute, then 502 (the page then reads the node itself)
  {
    shift += 4100; ln.down = true;
    let a = await ask("&board=1");
    const at = a.j?.at;
    line(a.r.status === 200 && a.j.pools.length === 2500, `the node down: the list read ${Math.round((Date.now() - at) / 1000)} s ago is given`);
    shift += 61_000;
    a = await ask("&board=1");
    line(a.r.status === 502 && !/127\.0\.0\.1/.test(a.text), `a minute on: ${a.r.status}, "${a.j?.error}"`);
    const before = ln.requests;
    a = await ask("&board=1");
    line(a.r.status === 502 && ln.requests === before, `asked again at once: ${a.r.status}, and no new read of the node for 3 s after a failed one (${ln.requests - before} requests)`);
    ln.down = false;
  }

  // the public node: every call at its turn, the list and each 100 mints
  {
    const real = CLUSTERS.devnet.publicRpc;
    CLUSTERS.devnet.publicRpc = LIST_UP;
    makeChain(150, from); from += 160;
    shift += 61_000; zero(); publicPace.devnet = 0;
    const a = await ask("&board=1", { RPC_URL_DEVNET: "" });
    const gaps = ln.times.slice(1).map((t, i) => t - ln.times[i]);
    line(a.r.status === 200 && a.j.pools.length === 150 && a.j.pools.every((row) => typeof row[1] === "string") && ln.requests === 3 && gaps.every((g) => g >= PUBLIC_GAP - PACE_SLACK),
      `the public node: the list and 2 calls of mints, ${Math.min(...gaps)} ms apart at least, all named`);
    publicPace.devnet = 0;
    CLUSTERS.devnet.publicRpc = real;
  }

  // no list kept (a new instance, or one a minute without a read) and the account list slow (6 s): a slice answers in
  // its 3 s and the whole board in its 5 s, a 503 with a retry-after; the read goes on, and the next answers get it
  {
    shift += 61_000; zero(); ln.listDelay = 6000;
    const t0 = realNow(), timed = (q) => ask(q).then((x) => Object.assign(x, { took: realNow() - t0 }));
    const [slice, board] = await Promise.all([timed("&limit=12"), timed("&board=1")]);
    line(slice.r.status === 503 && slice.r.headers.get("retry-after") === "3" && slice.took >= 2900 && slice.took < 3600,
      `a slow account list and nothing kept: the landing's slice gets ${slice.r.status} (retry-after ${slice.r.headers.get("retry-after")}) in ${(slice.took / 1000).toFixed(1)} s, before the page's 5 s`);
    line(board.r.status === 503 && board.took >= 4900 && board.took < 5600 && ln.gpa === 1,
      `and the whole board ${board.r.status} in ${(board.took / 1000).toFixed(1)} s, from the same read (${ln.gpa} account list)`);
    await sleep(Math.max(0, 6300 - (realNow() - t0)));
    ln.listDelay = 0;
    const after = await ask("&board=1");
    line(after.r.status === 200 && after.j.pools.length === after.j.total && ln.gpa === 1, `once that read is in: 200, all ${after.j?.pools?.length} pools, no new read`);
  }

  // a paid node that refuses the account list (429) and nothing kept: 503 with a retry-after, and no new read for 3 s
  {
    shift += 61_000; zero(); ln.refuse = true;
    const first = await ask("&board=1"), more = [];
    for (let k = 0; k < 10; k++) more.push(await ask(k % 2 ? "&board=1" : "&limit=12"));
    line(first.r.status === 503 && first.r.headers.get("retry-after") === "3" && more.every((x) => x.r.status === 503) && ln.gpa === 1,
      `the node refuses the account list: ${first.r.status} (retry-after ${first.r.headers.get("retry-after")}), and 10 asks after it read nothing more (${ln.gpa} account list asked)`);
    ln.refuse = false; shift += 3100;
    const a = await ask("&board=1");
    line(a.r.status === 200 && ln.gpa === 2, `3 s on, the list is read again: ${a.r.status}`);
  }

  // the landing's slice when the metadata are slow (6 s): it comes in its 3 s, with null for the names not in
  {
    makeChain(300, from); from += 310;
    shift += 61_000; zero(); ln.delay = 6000;
    const t0 = realNow(), a = await ask("&limit=12"), took = realNow() - t0;
    line(a.r.status === 200 && a.j.pools.length === 12 && a.j.pools.every((row) => row[2] === null) && /s-maxage=1\b/.test(a.r.headers.get("cache-control")) && took < 3600,
      `metadata slow to come: the landing's 12 in ${(took / 1000).toFixed(1)} s, before the page's 5 s, without names (the page reads those), kept 1 s at the edge`);
    await sleep(3200);                                   // the round under way ends
    ln.delay = 0;
  }

  // the busiest coin, for /coin without one: sort=volume, the most traded first and the newest between equals, from the
  // list the server keeps. Volumes past 2^53 (as Numbers the two largest would be equal), two coins at the same
  // volume, and many at 0
  {
    const n = 300, MAX = 2n ** 64n - 1n, base = from;
    const vol = (i) => (i === 40 ? MAX : i === 260 ? MAX - 1n : i === 70 || i === 230 ? 2_000_000_000_000n : i % 11 === 0 ? 0n : BigInt((i * 7919) % 1009) * 1_000_000n);
    // the order expected: by volume, then the newer (a later i: launched a second later)
    const orderOf = (count, v) => Array.from({ length: count }, (_, i) => i).sort((a, b) => (v(b) > v(a) ? 1 : v(b) < v(a) ? -1 : b - a));
    const mintB58 = (i) => base58(key(7, base + i));
    const rowsOf = (x) => x.j?.pools?.map((row) => row[0]) ?? [];
    const mintsOf = (x) => x.j?.pools?.map((row) => base58(Buffer.from(row[0], "base64").subarray(0, 32))) ?? [];
    makeChain(n, base, false, vol); from += n + 10;
    let want = orderOf(n, vol);
    shift += 61_000; zero();
    // the order is worked out once a read of the list, however many answers use it
    const realSort = Array.prototype.sort;
    let sorts = 0;
    Array.prototype.sort = function (fn) { if (fn?.name === "byVolume") sorts++; return realSort.call(this, fn); };
    try {
      const top = await Promise.all(Array.from({ length: 50 }, () => ask("&limit=1&sort=volume")));
      const t = top[0], row = t.j?.pools?.[0];
      line(top.every((x) => x.r.status === 200 && x.text === t.text) && t.j.pools.length === 1 && t.j.total === n && !t.j.cut && row[0] === b58Of(base + 40)
        && row.length === 5 && Buffer.from(row[1], "base64").readBigUInt64LE(248) === MAX && row[2] === meta(base + 40)[0],
        `limit=1&sort=volume: 50 visitors get the same one pool, whole and named, the most traded (${MAX} lamports, not the coin at ${MAX - 1n}, newer), total ${t.j?.total}`);
      line(ln.gpa === 1 && ln.asked.length === 1 && ln.asked[0] === mintB58(40) && /s-maxage=4\b/.test(t.r.headers.get("cache-control")),
        `the node: ${ln.gpa} account list and that one coin's mint (${ln.asked.length}); cached at the edge as the others: ${t.r.headers.get("cache-control")}`);
      const ten = await ask("&limit=10&sort=volume"), tenBoard = await ask("&limit=10&sort=volume&board=1");
      line(rowsOf(ten).join() === want.slice(0, 10).map((i) => b58Of(base + i)).join() && mintsOf(tenBoard).join() === want.slice(0, 10).map(mintB58).join()
        && want.indexOf(230) === want.indexOf(70) - 1 && ten.j.pools.every((r) => typeof r[2] === "string"),
        "limit=10: the ten most traded in order, of two at the same volume the newer first, named; the board's form the same");
      const all = await ask("&sort=volume"), allBoard = await ask("&sort=volume&board=1");
      const zeros = want.filter((i) => vol(i) === 0n);
      line(rowsOf(all).join() === want.map((i) => b58Of(base + i)).join() && mintsOf(allBoard).join() === want.map(mintB58).join() && !all.j.cut && all.j.total === n
        && zeros.every((i, k) => k === 0 || zeros[k - 1] > i),
        `sort=volume with no limit: all ${all.j?.pools?.length} in that order, the ${zeros.length} never traded last, newest first`);
      // a list newest first and one by volume, asked in turn of the same list: each its own answer
      zero();
      const newest = await ask("&limit=10"), again = await ask("&limit=10&sort=volume"), newestBoard = await ask("&limit=10&board=1");
      line(rowsOf(newest).join() === Array.from({ length: 10 }, (_, k) => b58Of(base + n - 1 - k)).join() && again.text === ten.text
        && mintsOf(newestBoard).join() === Array.from({ length: 10 }, (_, k) => mintB58(n - 1 - k)).join() && ln.requests === 0,
        "the newest 10 and the ten most traded of the same list, asked in turn: each its own answer (the order is in the kept answer's key), nothing asked of the node");
      line(sorts === 1, `the list sorted by volume once for all ${50 + 4 + 1} answers by volume (${sorts})`);

      // refused before anything is read: sort with after=, and an order the server does not have
      zero();
      const bad = await Promise.all([`&sort=volume&after=${1_800_000_040}.${mintB58(40)}`, `&limit=1&sort=volume&after=${1_800_000_040}.${mintB58(40)}`, "&limit=1&sort=price", "&sort=", "&sort=Volume", "&sort=new"].map((q) => ask(q)));
      line(bad.every((x) => x.r.status === 400 && typeof x.j?.error === "string") && ln.requests === 0,
        `sort=volume with after=, and sort=price, empty, Volume, new: ${bad.map((x) => x.r.status).join(" ")} ("${bad[0].j?.error}", "${bad[2].j?.error}"), nothing read`);
      const plainAfter = await ask(`&limit=5&after=${1_800_000_000 + n - 1}.${mintB58(n - 1)}`);
      line(plainAfter.r.status === 200 && rowsOf(plainAfter).join() === Array.from({ length: 5 }, (_, k) => b58Of(base + n - 2 - k)).join(), "after= without sort pages as before");

      // a trade moves another coin to the top: 4 s on, the list is read again, sorted again, and the new one is given
      const vol2 = (i) => (i === 5 ? MAX : i === 40 ? 1n : vol(i));
      makeChain(n, base, false, vol2); want = orderOf(n, vol2);
      shift += 4100; zero();
      const moved = await ask("&limit=1&sort=volume"), moved10 = await ask("&limit=10&sort=volume");
      line(moved.j?.pools?.[0]?.[0] === b58Of(base + 5) && rowsOf(moved10).join() === want.slice(0, 10).map((i) => b58Of(base + i)).join() && ln.gpa === 1 && ln.gma === 0 && sorts === 2,
        `a coin traded past the top: 4 s on, the list read again gives it first (${ln.gpa} account list, no name read again, sorted once more)`);
    } finally { Array.prototype.sort = realSort; }

    // a whole list by volume larger than one answer: the most traded that fit, cut, and no next page for it
    const big = 7000, vol3 = (i) => BigInt((i * 7919) % 7001) * 1000n;
    const base3 = from;
    makeChain(big, base3, true, vol3); from += big + 10;
    const want3 = orderOf(big, vol3);
    shift += 61_000; zero();
    const w = await ask("&sort=volume"), size = Buffer.byteLength(w.text);
    line(w.r.status === 200 && w.j.cut && w.j.total === big && w.j.pools.length < big && size < 4 * 1024 * 1024
      && rowsOf(w).join() === want3.slice(0, w.j.pools.length).map((i) => b58Of(base3 + i)).join(),
      `${big} pools with the longest metadata, sort=volume: the ${w.j?.pools?.length} most traded in ${Math.floor(size / 1024)} KB, cut: true, the least traded left out`);
    const last = w.j.pools.at(-1), d = Buffer.from(last[1], "base64");
    const next = await ask(`&sort=volume&after=${d.readBigInt64LE(256)}.${base58(d.subarray(8, 40))}`);
    line(next.r.status === 400, `and after= of its last pool is refused (${next.r.status}): an order by volume has no next page`);
  }
  Date.now = realNow;
  listNode.close();
}

/* ---------- a launch's image and metadata: /api/launch-files and /ipfs ---------- */
// fetch itself is a fake here (the node, Pinata's uploads and its gateway): nothing leaves this process
{
  const { handleLaunchFiles, handleIpfs, rawCid, FILES_BASE, MAX_IMAGE, MAX_META, MAX_POST } = await import("./files.mjs");
  const require = createRequire(new URL("../site/chain/package.json", import.meta.url));
  const Chain = require("../vendor/chain.js");
  const web3 = require("@solana/web3.js");
  const KEY = "head.not-a-real-key.sign", GATE = "test-gate-177.mypinata.cloud", NODE = "https://node.example/?api-key=node-secret";
  const FENV = { RPC_URL_DEVNET: NODE, PINATA_JWT: KEY, PINATA_GATEWAY: GATE };
  const realFetch = globalThis.fetch, realNow = Date.now, realError = console.error, realTimeout = globalThis.setTimeout;
  let wallet = web3.Keypair.generate();
  let shift = 0;
  const said = [];                                       // every answer's text and every line logged, looked over at the end
  Date.now = () => realNow() + shift;
  console.error = (...a) => said.push(a.map((x) => x?.stack ?? String(x)).join(" "));

  // sims: what the node was asked to simulate, uploads: what Pinata was sent, reads: what its gateway was asked; order:
  // all three as they came. sim, upload and gate answer in place of the usual (an upload stored under its CID, a file
  // served when the account has it, the 403 of a restricted gateway otherwise)
  const w = { sims: [], uploads: [], reads: [], order: [], stored: new Map(), sim: null, upload: null, gate: null };
  const zero = () => { w.sims = []; w.uploads = []; w.reads = []; w.order = []; w.sim = w.upload = w.gate = null; };
  const quiet = () => !w.sims.length && !w.uploads.length;
  const asJson = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const never = (init) => new Promise((ok, no) => init.signal.addEventListener("abort", () => no(init.signal.reason)));
  const config = Buffer.concat([createHash("sha256").update("account:Config").digest().subarray(0, 8), Buffer.alloc(96, 7), Buffer.alloc(8), Buffer.from([100, 0, 0x88, 0x13, 1, 255])]);
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    if (u.host === "node.example") {
      const c = JSON.parse(init.body);
      if (c.method === "getAccountInfo") return asJson({ jsonrpc: "2.0", id: c.id, result: { context: { slot: 1 }, value: { owner: PROGRAM, lamports: 1, data: [config.toString("base64"), "base64"], executable: false, rentEpoch: 0 } } });
      if (c.method !== "simulateTransaction") throw new Error(`the node was asked ${c.method}`);
      w.sims.push(c.params); w.order.push("sim");
      return w.sim ? w.sim(c, init) : asJson({ jsonrpc: "2.0", id: c.id, result: { context: { slot: 1 }, value: { err: null, logs: [] } } });
    }
    if (u.host === "uploads.pinata.cloud") {
      const file = init.body.get("file"), bytes = Buffer.from(await file.arrayBuffer());
      const up = { url: String(url), method: init.method, auth: init.headers.authorization, name: file.name, type: file.type, fields: [...init.body.keys()].join(), network: init.body.get("network"), label: init.body.get("name"), version: init.body.get("cid_version"), bytes };
      w.uploads.push(up); w.order.push("upload");
      const other = w.upload?.(up, init);
      if (other) return other;
      w.stored.set(rawCid(bytes), bytes);
      return asJson({ data: { id: "x", cid: rawCid(bytes), size: bytes.length } });
    }
    if (u.host === GATE) {
      const cid = u.pathname.slice("/ipfs/".length);
      w.reads.push(cid); w.order.push("read");
      if (w.gate) return w.gate(cid, init);
      return w.stored.has(cid) ? new Response(w.stored.get(cid)) : new Response(`ERR_ID:00023 the owner of ${GATE} does not have this content pinned`, { status: 403 });
    }
    throw new Error(`fetch went to ${u.host}`);
  };

  // each post from its own address and 101 s after the last, so the limits (6 per caller, 6 per wallet, 60 in all, per
  // 10 minutes) are only met where they are checked (who, still)
  const post = async (body, { who, still = false, env = FENV, cluster = "devnet", headers = {} } = {}) => {
    if (!still) shift += 101_000;
    const r = await handleLaunchFiles(new Request(`${SITE}/api/launch-files?cluster=${cluster}`, { method: "POST", duplex: "half",
      headers: { "content-type": "application/json", "x-forwarded-for": who ?? `10.7.${++ip >> 8 & 255}.${ip & 255}`, ...headers }, body: typeof body === "string" || body instanceof ReadableStream ? body : JSON.stringify(body) }), env);
    const text = await r.text();
    said.push(text);
    return { r, status: r.status, j: JSON.parse(text) };
  };
  const read = async (cid, { method = "GET", path = `/ipfs/${cid}`, who, env = FENV, headers = {} } = {}) => {
    const r = await handleIpfs(new Request(`${SITE}${path}`, { method, headers: { "x-forwarded-for": who ?? `10.8.${++ip >> 8 & 255}.${ip & 255}`, ...headers } }), env);
    const bytes = Buffer.from(await r.arrayBuffer());
    if (r.status !== 200) said.push(bytes.toString());
    return { r, status: r.status, bytes, h: (k) => r.headers.get(k) };
  };

  /* images with the header each kind has, then a number so no two are the same, then zeros up to `size` */
  let nth = 0;
  const filled = (head, size) => { const b = Buffer.alloc(Math.max(size, head.length + 4)); head.copy(b); b.writeUInt32BE(++nth, head.length); return b; };
  const be32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; }, le = (n, bytes) => { const b = Buffer.alloc(bytes); b.writeUIntLE(n, 0, bytes); return b; };
  const latin = (s) => Buffer.from(s, "latin1");
  const png = (width = 400, height = 400, size = 600) => filled(Buffer.concat([latin("\x89PNG\r\n\x1a\n"), be32(13), latin("IHDR"), be32(width), be32(height), Buffer.from([8, 6, 0, 0, 0]), be32(0)]), size);
  const gif = (width = 400, height = 400, size = 600) => filled(Buffer.concat([latin("GIF89a"), le(width, 2), le(height, 2), Buffer.alloc(3)]), size);
  const jpg = (size = 600) => filled(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), size);
  const webp = (chunk, data, size = 600) => filled(Buffer.concat([latin("RIFF"), le(size - 8, 4), latin("WEBP"), latin(chunk), le(100, 4), data]), size);
  const webpX = (width, height) => webp("VP8X", Buffer.concat([Buffer.alloc(4), le(width - 1, 3), le(height - 1, 3)]));
  const webpL = (width, height) => webp("VP8L", Buffer.concat([Buffer.from([0x2f]), le(((width - 1) | ((height - 1) << 14)) >>> 0, 4), Buffer.alloc(8)]));
  const webp8 = (width, height) => webp("VP8 ", Buffer.concat([Buffer.from([0x30, 1, 0, 0x9d, 1, 0x2a]), le(width, 2), le(height, 2), Buffer.alloc(8)]));

  /** A launch's post as the page makes it: `meta` over the usual metadata (undefined leaves a key out), `add` more instructions. */
  const signed = (instructions, { signers = [wallet], v0 = false } = {}) => {
    const recentBlockhash = web3.Keypair.generate().publicKey.toBase58();
    if (v0) { const t = new web3.VersionedTransaction(new web3.TransactionMessage({ payerKey: wallet.publicKey, recentBlockhash, instructions }).compileToV0Message(v0 === true ? [] : v0)); t.sign(signers); return Buffer.from(t.serialize()).toString("base64"); }
    const t = new web3.Transaction({ feePayer: wallet.publicKey, recentBlockhash }).add(...instructions);
    t.sign(...signers);
    return t.serialize().toString("base64");
  };
  async function launch({ image = png(), meta: over = {}, text, args = {}, add = [], ...how } = {}) {
    const meta = text ?? JSON.stringify({ name: "Test coin", symbol: "TEST", description: "A coin for a check", image: image ? FILES_BASE + rawCid(image) : undefined, createdOn: "https://www.noxdex.fun", ...over });
    const built = await Chain.buildLaunch({ creator: wallet.publicKey, name: "Test coin", symbol: "TEST", uri: FILES_BASE + rawCid(Buffer.from(meta)), ...args });
    return { tx: signed([...built.tx.instructions, ...add], how), image: image ? image.toString("base64") : null, meta };
  }

  try {
    Chain.setNet({ cluster: "devnet", rpcUrl: NODE, program: PROGRAM });

    /* the CID, and what the page asks before a launch */
    // checked with Python's base64.b32encode and with coreutils' base32 too
    line(rawCid(Buffer.from("hello world")) === "bafkreifzjut3te2nhyekklss27nh3k72ysco7y32koao5eei66wof36n5e" && rawCid(png(9, 9, MAX_IMAGE)).length === 59, `a raw file's CID: ${rawCid(Buffer.from("hello world"))} for "hello world"`);
    const status = async (env, init) => { const r = await handleLaunchFiles(new Request(`${SITE}/api/launch-files`, init), env); return { r, j: await r.json() }; };
    let s = await status(FENV);
    line(s.r.status === 200 && JSON.stringify(s.j) === JSON.stringify({ ready: true, base: "https://www.noxdex.fun/ipfs/", maxImage: 262144 }) && /s-maxage=30/.test(s.r.headers.get("cache-control")), `GET /api/launch-files: ${JSON.stringify(s.j)}`);
    const ready = async (over) => (await status({ ...FENV, ...over })).j.ready;
    const good = [`https://${GATE}`, `https://${GATE}/`, `${GATE}/`, ` "${GATE}" `, GATE.toUpperCase()], bad = ["", undefined, "localhost", "127.0.0.1", `http://${GATE}`, `${GATE}:8080`, `${GATE}/ipfs`, `user@${GATE}`, `${GATE}?x=1`, `${GATE} evil.example`, "-a.example", "a..example", "https://"];
    line((await Promise.all(good.map((g) => ready({ PINATA_GATEWAY: g })))).every((x) => x === true), "the gateway's host with https://, a trailing slash, quotes or capitals: ready");
    line((await Promise.all(bad.map((g) => ready({ PINATA_GATEWAY: g })))).every((x) => x === false), `not a plain host name (${bad.length} of them: a port, a path, a user, http://, an IP…), or none: not ready`);
    line((await Promise.all(["", undefined, "word", "a.b", "a.b.c\nx: y", "Bearer a.b.c"].map((k) => ready({ PINATA_JWT: k })))).every((x) => x === false), "no key, or something that is not a key: not ready");
    line((await status(FENV, { headers: { origin: "https://elsewhere.example" } })).r.status === 403 && (await status(FENV, { method: "PUT" })).r.status === 405, "another site's page is refused, and so is PUT");

    /* a launch, as the page makes it */
    const image = png(), first = await launch({ image });
    let a = await post(first);
    const metaCid = rawCid(Buffer.from(first.meta)), imageCid = rawCid(image);
    line(a.status === 200 && JSON.stringify(a.j) === JSON.stringify({ uri: FILES_BASE + metaCid, image: FILES_BASE + imageCid }), `a signed launch with its files: ${a.status}, ${a.j.uri} (${a.j.uri?.length} bytes; the program takes 200)`);
    line(w.order.join() === "sim,upload,upload" && w.sims[0][0] === first.tx && JSON.stringify(w.sims[0][1]) === JSON.stringify({ encoding: "base64", sigVerify: true, commitment: "confirmed" }), "the node simulates it first, signatures checked, on its own blockhash; then the two files go up");
    const upImage = w.uploads.find((u) => u.bytes.equals(image)), upMeta = w.uploads.find((u) => u.bytes.equals(Buffer.from(first.meta)));
    line([upImage, upMeta].every((u) => u && u.url === "https://uploads.pinata.cloud/v3/files" && u.method === "POST" && u.auth === `Bearer ${KEY}` && u.network === "public" && u.version === "v1" && u.fields === "file,network,name,cid_version" && u.label === u.name)
      && upImage.name === `${imageCid}.png` && upImage.type === "image/png" && upMeta.name === `${metaCid}.json` && upMeta.type === "application/json", `each to Pinata's public network with its type and named by its CID (${upImage?.name.slice(-8)}, ${upMeta?.name.slice(-9)})`);
    zero();
    let f = await read(metaCid), g = await read(imageCid);
    line(f.status === 200 && f.bytes.toString() === first.meta && g.status === 200 && g.bytes.equals(image) && !w.reads.length, "read right after: both come from memory, the gateway not asked");
    a = await post(first);
    line(a.status === 200 && w.sims.length === 1 && !w.uploads.length, "the same launch posted again: simulated again, nothing uploaded again");
    zero();
    a = await post(await launch({ image: null }));
    line(a.status === 200 && a.j.image === null && w.uploads.length === 1 && w.uploads[0].type === "application/json", "a launch with no image: only its metadata is stored, image: null");
    const bare = await launch({ image: null, meta: { description: undefined, createdOn: undefined } });
    line((await post(bare)).status === 200 && (await post(await launch({ meta: { description: "é".repeat(1000), website: "https://noxdex.fun/a?b=c", twitter: "https://x.com/noxdexfun", telegram: "https://t.me/nox" } }))).status === 200,
      `the least metadata (${bare.meta}) and the most (three links, 1,000 characters)`);

    /* the forms a launch comes in: a first buy, an opening batch, what wallets add, a v0 message */
    const guard = new web3.TransactionInstruction({ programId: new web3.PublicKey("L2TExMFKdjpN9kozasaurPirfHy9P8sbXoAN1qA3S95"), keys: [{ pubkey: wallet.publicKey, isSigner: false, isWritable: false }], data: Buffer.from([4, 0, 1]) });
    const memo = new web3.TransactionInstruction({ programId: new web3.PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"), keys: [], data: Buffer.from("nox") });
    const forms = [["a first buy", { args: { firstBuySol: 0.1 } }], ["an opening batch with the creator's seat", { args: { openingSecs: 120, firstBuySol: 0.1 } }], ["a wallet's guard and memo", { add: [guard, memo] }], ["a v0 message", { v0: true }],
      ["letters of other alphabets", { meta: { name: "Buraco ☄ 黒", symbol: "É$" }, args: { name: "Buraco ☄ 黒", symbol: "É$" } }]];
    let codes = [];
    for (const [, how] of forms) codes.push((await post(await launch(how))).status);
    line(codes.every((c) => c === 200), `with ${forms.map(([t], i) => `${t} ${codes[i]}`).join(", ")}`);

    /* the image */
    zero();
    codes = [];
    const fine = [["PNG of 256 KB", png(4096, 4096, MAX_IMAGE), "png"], ["PNG of 1 by 1", png(1, 1), "png"], ["GIF", gif(), "gif"], ["JPEG", jpg(), "jpg"], ["WebP VP8", webp8(640, 480), "webp"], ["VP8L", webpL(4096, 1), "webp"], ["VP8X", webpX(4096, 4096), "webp"]];
    for (const [, bytes, ext] of fine) { const b = await launch({ image: bytes }); w.uploads = []; codes.push((await post(b)).status === 200 && w.uploads.some((u) => u.bytes.equals(bytes) && u.name.endsWith(`.${ext}`)) ? 200 : "no"); }
    line(codes.every((c) => c === 200), `images that pass: ${fine.map(([t]) => t).join(", ")}`);
    zero();
    const ok = await launch(), over = png(400, 400, MAX_IMAGE + 1);
    const badImages = [
      ["over 256 KB", await launch({ image: over }), 413], ["an SVG", await launch({ image: latin('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>') }), 415], ["a page", await launch({ image: latin("<!doctype html><script>1</script>") }), 415],
      ["a PNG 4097 wide", await launch({ image: png(4097, 10) }), 400], ["a PNG 0 high", await launch({ image: png(10, 0) }), 400], ["a PNG cut short", await launch({ image: latin("\x89PNG\r\n\x1a\n\0\0\0\rIHDR") }), 400], ["a GIF 0 wide", await launch({ image: gif(0, 10) }), 400],
      ["WebPs 4097 wide", await launch({ image: webpX(4097, 10) }), 400], ["(VP8L)", await launch({ image: webpL(4097, 10) }), 400], ["(VP8)", await launch({ image: webp8(4097, 10) }), 400],
      ["empty", { ...ok, image: "" }, 400], ["not base64", { ...ok, image: "@@@@" }, 400], ["base64 with a line break", { ...ok, image: `${ok.image.slice(0, 76)}\n${ok.image.slice(76)}` }, 400], ["a data: URL", { ...ok, image: `data:image/png;base64,${ok.image}` }, 400], ["a number", { ...ok, image: 7 }, 400],
    ];
    codes = [];
    for (const [, body] of badImages) codes.push((await post(body)).status);
    line(codes.every((c, i) => c === badImages[i][2]) && quiet(), `images refused, nothing asked nor stored: ${badImages.map(([t], i) => `${t} ${codes[i]}`).join(", ")}`);

    /* the metadata. The launch is signed for each text as it is, so only the text is at fault */
    const other = png(), usual = JSON.parse(ok.meta), over200 = `https://x.com/${"a".repeat(187)}`;
    const badMetas = [
      ["another image named", { meta: { image: FILES_BASE + rawCid(other) } }], ["an image on another site", { meta: { image: "https://elsewhere.example/a.png" } }], ["no image named, one sent", { meta: { image: undefined } }], ["an image named, none sent", { image: null, meta: { image: FILES_BASE + rawCid(other) } }],
      ["a key of its own", { meta: { attributes: "x" } }], ["__proto__", { image: null, text: '{"name":"Test coin","symbol":"TEST","__proto__":"x"}' }], ["a number", { meta: { description: 7 } }], ["an object", { meta: { website: {} } }], ["no name", { meta: { name: undefined } }], ["no symbol", { meta: { symbol: undefined } }],
      ["1,001 characters", { meta: { description: "x".repeat(1001) } }], ["over 4,096 bytes", { meta: { description: "黒".repeat(1000), website: `https://a.example/${"a".repeat(180)}`, twitter: `https://a.example/${"a".repeat(180)}`, telegram: `https://a.example/${"a".repeat(180)}`, name: "x".repeat(500) } }],
      ["an http link", { meta: { website: "http://noxdex.fun" } }], ["a javascript: link", { meta: { telegram: "javascript:alert(1)" } }], ["a link that does not parse", { meta: { twitter: "https://" } }], ["a link of 201", { meta: { twitter: over200 } }], ["an empty link", { meta: { website: "" } }],
      ["a user name in a link", { meta: { website: "https://user:pw@elsewhere.example/" } }], ["a line break in a link", { meta: { website: "https://a.example/\n<script>" } }], ["quotes in a link", { meta: { twitter: 'https://x.com/" onmouseover="alert(1)' } }], ["a link not in a browser's form", { meta: { website: "https://A.example" } }],
      ["another site's name", { meta: { createdOn: "https://pump.fun" } }], ["spaces between", { text: JSON.stringify(usual, null, 1) }], ["a key twice", { text: ok.meta.replace("{", '{"name":"Other",') }], ["half a character", { meta: { description: "\ud800" } }],
      ["a list", { image: null, text: "[]" }], ["not JSON", { image: null, text: "{" }], ["empty", { image: null, text: "" }],
    ];
    codes = [];
    const okImage = Buffer.from(ok.image, "base64");
    for (const [, how] of badMetas) codes.push((await post(await launch({ image: okImage, ...how }))).status);
    codes.push((await post({ ...ok, meta: usual })).status, (await post({ ...ok, meta: undefined })).status);
    line(over200.length === 201 && codes.every((c, i) => c === (badMetas[i]?.[0] === "over 4,096 bytes" ? 413 : 400)) && quiet(), `metadata refused, nothing asked nor stored: ${[...badMetas, ["an object, not its text"], ["none"]].map(([t], i) => `${t} ${codes[i]}`).join(", ")}`);
    const long = JSON.stringify({ name: "Test coin", symbol: "TEST", description: "" }), most = await launch({ image: null, text: long.replace('""', `"${"黒".repeat(1000)}"`) });
    line(Buffer.byteLength(most.meta) < MAX_META && (await post(most)).status === 200, `1,000 characters of three bytes each pass (${Buffer.byteLength(most.meta)} bytes)`);

    /* the transaction */
    zero();
    const built = async (args = {}) => (await Chain.buildLaunch({ creator: wallet.publicKey, name: "Test coin", symbol: "TEST", uri: FILES_BASE + rawCid(Buffer.from(ok.meta)), ...args })).tx.instructions;
    const pool = { address: Chain.poolAddress(web3.Keypair.generate().publicKey), mint: web3.Keypair.generate().publicKey, vault: web3.Keypair.generate().publicKey, creator: wallet.publicKey, treasury: wallet.publicKey, feeBps: 100, virtualSol: 30_000_000_000n, realSol: 0n, tokens: Chain.SUPPLY, graduationSol: 42_000_000_000n, graduated: false };
    const base = await built(), launchOf = base[1], buy = (await Chain.buildBuy({ pool, owner: wallet.publicKey, sol: 0.01 })).tx.instructions;
    const elsewhere = new web3.TransactionInstruction({ programId: new web3.PublicKey(CLUSTERS.mainnet.program), keys: launchOf.keys, data: launchOf.data });
    const cut = new web3.TransactionInstruction({ programId: launchOf.programId, keys: launchOf.keys, data: launchOf.data.subarray(0, 30) });
    const transfer = web3.SystemProgram.transfer({ fromPubkey: wallet.publicKey, toPubkey: pool.mint, lamports: 1 });
    const raw = Buffer.from(ok.tx, "base64"), changed = (at) => { const b = Buffer.from(raw); b[at] ^= 1; return b.toString("base64"); };
    const noSignature = Buffer.concat([Buffer.from([1]), Buffer.alloc(64), raw.subarray(65)]).toString("base64");
    const second = web3.Keypair.generate(), cosigned = new web3.TransactionInstruction({ programId: memo.programId, keys: [{ pubkey: second.publicKey, isSigner: true, isWritable: false }], data: Buffer.from("x") });
    const halfSigned = (() => { const t = new web3.Transaction({ feePayer: wallet.publicKey, recentBlockhash: pool.mint.toBase58() }).add(...base, cosigned); t.partialSign(wallet); return t.serialize({ requireAllSignatures: false }).toString("base64"); })();
    const table = new web3.AddressLookupTableAccount({ key: pool.vault, state: { deactivationSlot: 2n ** 64n - 1n, lastExtendedSlot: 0, lastExtendedSlotStartIndex: 0, addresses: launchOf.keys.filter((k) => !k.isSigner).map((k) => k.pubkey) } });
    const badTxs = [
      ["none", undefined, 400], ["nonsense", "AAAA", 400], ["over 1,700 characters", "A".repeat(1704), 400], ["not base64", `${ok.tx.slice(0, 40)} ${ok.tx.slice(40)}`, 400], ["bytes after it", Buffer.concat([raw, Buffer.from([0])]).toString("base64"), 400], ["accounts from an address table", signed(base, { v0: [table] }), 400],
      ["a buy", signed(buy), 403], ["a memo", signed([memo]), 403], ["a SOL transfer with the launch", signed([...base, transfer]), 403], ["the launch of another program", signed([base[0], elsewhere]), 403], ["and a buy beside it", signed([...buy, elsewhere]), 403], ["two launches", signed([...base, launchOf]), 403],
      ["another name", signed(await built({ name: "Other coin" })), 400], ["another symbol", signed(await built({ symbol: "test" })), 400], ["another address", signed(await built({ uri: FILES_BASE + rawCid(other) })), 400], ["this one's with a letter more", signed(await built({ uri: `${FILES_BASE}${rawCid(Buffer.from(ok.meta))}a` })), 400], ["no address", signed(await built({ uri: "" })), 400], ["arguments cut short", signed([base[0], cut]), 400],
      ["no signature", noSignature, 403], ["another signature", changed(10), 403], ["a blockhash changed after signing", changed(raw.indexOf(new web3.PublicKey(web3.Transaction.from(raw).recentBlockhash).toBuffer())), 403], ["one of two signatures", halfSigned, 403],
    ];
    codes = [];
    for (const [, tx] of badTxs) codes.push((await post({ ...ok, tx })).status);
    line(codes.every((c, i) => c === badTxs[i][2]) && quiet(), `transactions refused, nothing asked nor stored: ${badTxs.map(([t], i) => `${t} ${codes[i]}`).join(", ")}`);
    line((await post({ ...ok, tx: signed([...base, cosigned], { signers: [wallet, second] }) })).status === 200, "with both of two signatures there, it passes");

    /* the node: only a launch it says would land */
    const wont = "This launch would not land, so its files were not stored", rpcAnswer = (x) => () => asJson({ jsonrpc: "2.0", id: 1, ...x });
    const nodes = [
      ["the program refuses it", rpcAnswer({ result: { context: { slot: 1 }, value: { err: { InstructionError: [1, { Custom: 6000 }] }, logs: ["node-text"] } } }), 403], ["an expired blockhash", rpcAnswer({ result: { context: { slot: 1 }, value: { err: "BlockhashNotFound" } } }), 403], ["a signature it refuses", rpcAnswer({ error: { code: -32003, message: "node-text" } }), 403],
      ["busy (429)", () => new Response("node-text", { status: 429 }), 502], ["an error of its own", rpcAnswer({ error: { code: -32005, message: "node-text" } }), 502], ["an error page", () => new Response("<html>node-text</html>", { status: 503 }), 502], ["no verdict", rpcAnswer({ result: { context: { slot: 1 }, value: {} } }), 502], ["no answer", () => { throw new TypeError(`fetch failed ${NODE}`); }, 502],
    ];
    codes = []; const words = new Set(); let late = 0;
    for (const [, sim, want] of nodes) { zero(); w.sim = sim; const x = await post(await launch()); codes.push(x.status); if (want === 403 && !/ran out of time/.test(x.j.error)) words.add(x.j.error); else if (want === 403) late++; if (w.uploads.length) codes.push("uploaded"); }
    line(codes.join() === nodes.map((n) => n[2]).join() && words.size === 1 && words.has(wont) && late === 1, `the node's verdict, nothing stored: ${nodes.map(([t], i) => `${t} ${codes[i]}`).join(", ")} ("${[...words][0]}")`);

    /* Pinata */
    const failed = "The image host did not store the files as expected. Nothing was sent";
    const hosts = [["refuses the key (401)", () => new Response(`pinata-text ${KEY}`, { status: 401 })], ["stores another CID", () => asJson({ data: { cid: rawCid(other) } })], ["answers no CID", () => asJson({ data: null })], ["answers a page", () => new Response("<html>pinata-text</html>")],
      ["redirects", () => new Response(null, { status: 307, headers: { location: "https://elsewhere.example/" } })], ["is unreachable", () => { throw new TypeError(`fetch failed ${GATE}`); }]];
    codes = []; words.clear();
    for (const [, up] of hosts) { zero(); w.upload = up; const x = await post(await launch()); codes.push(x.status, w.uploads.length); words.add(x.j.error); }
    line(codes.join() === hosts.map(() => "502,2").join() && words.size === 1 && words.has(failed), `Pinata ${hosts.map(([t]) => t).join(", ")}: 502 each, one try a file ("${failed}")`);
    // 12 s for each file, made 20 ms here: the only wait that is shortened
    globalThis.setTimeout = (fn, ms, ...x) => realTimeout(fn, ms === 12_000 ? 20 : ms, ...x);
    zero(); w.upload = (up, init) => never(init);
    a = await post(await launch());
    globalThis.setTimeout = realTimeout;
    line(a.status === 502 && a.j.error === failed, "Pinata does not answer: given up after its 12 s, 502");
    zero(); w.upload = (up) => (up.type === "application/json" ? new Response("", { status: 500 }) : null);
    const twice = await launch();
    a = await post(twice);
    w.upload = null; const before = w.uploads.length;
    const b = await post(twice);
    line(a.status === 502 && before === 2 && b.status === 200 && w.uploads.length === 3 && w.uploads[2].type === "application/json", "the image stored and the metadata not: 502; posted again, only the metadata goes up, 200");

    /* the caller, the limits, the settings and the body */
    zero();
    line((await post(ok, { headers: { origin: "https://elsewhere.example" } })).status === 403 && (await post(ok, { headers: { "sec-fetch-site": "cross-site" } })).status === 403 && (await post(ok, { headers: { origin: SITE, "sec-fetch-site": "same-origin" } })).status === 200, "a launch from another site's page is refused; from this site's own it passes");
    zero(); shift += 601_000; codes = [];
    for (let i = 0; i < 7; i++) codes.push((await post(i % 2 ? "{" : ok, { who: "10.9.9.9", still: true })).status);
    line(codes.join(" ") === "200 400 200 400 200 400 429" && (await post(ok, { still: true })).status === 200, `six posts in ten minutes from one address, refused ones too, then 429 (${codes.join(" ")}); another address still passes`);
    shift += 601_000;
    line((await post(ok, { who: "10.9.9.9", still: true })).status === 200, "ten minutes on, it passes again");
    shift += 601_000; codes = [];
    for (let i = 0; i < 70; i++) codes.push((await post(i % 2 ? "{" : { ...ok, tx: noSignature }, { still: true })).status);
    line(codes.every((c, i) => c === (i % 2 ? 400 : 403)) && (await post(ok, { still: true })).status === 200, "seventy posts of junk from seventy addresses use up nobody else's share: a launch still passes");
    shift += 601_000; codes = []; zero();
    w.sim = rpcAnswer({ result: { context: { slot: 1 }, value: { err: "AlreadyProcessed" } } });
    for (let i = 0; i < 7; i++) codes.push((await post(ok, { still: true })).status);
    w.sim = null;
    for (let i = 0; i < 7; i++) codes.push((await post(await launch({ image: null, meta: { description: `${i}` } }), { still: true })).status);
    line(codes.slice(0, 7).every((c) => c === 403) && codes.slice(7).join(" ") === "200 200 200 200 200 200 429" && w.uploads.length === 6,
      `six launches stored for one wallet in ten minutes, each from its own address, then 429 (${codes.slice(7).join(" ")}); its landed launch posted again by others does not count`);
    shift += 601_000; codes = []; const mine = wallet;
    for (let i = 0; i < 62; i++) { if (i % 6 === 0) wallet = web3.Keypair.generate(); codes.push((await post(await launch({ image: null }), { still: true })).status); }
    wallet = mine;
    line(codes.slice(0, 60).every((c) => c === 200) && codes.slice(60).join() === "429,429", "sixty stored in ten minutes for the whole instance, from eleven wallets, then 429");
    shift += 601_000; zero();
    a = await post(ok, { env: { RPC_URL_DEVNET: NODE, PINATA_GATEWAY: GATE } });
    line(a.status === 503 && a.j.error === "Image hosting is not set up on this site yet" && quiet(), `no key set: ${a.status}, "${a.j.error}"`);
    line((await post(ok, { cluster: "testnet" })).status === 400 && (await post(ok, { cluster: "mainnet" })).status === 503 && (await post(ok, { cluster: "mainnet", env: { ...FENV, RPC_URL_MAINNET: NODE } })).status === 403 && quiet(), "an unknown cluster 400, one with no node 503, and a devnet launch posted for mainnet 403 (another program)");
    codes = [];
    for (const body of ["", "{", "[]", "null", '"x"', Buffer.from([0x7b, 0xff]).toString("latin1")]) codes.push((await post(body)).status);
    line(codes.every((c) => c === 400), `a body that is no launch's: ${codes.join(" ")}`);
    let pulled = 0;
    const endless = new ReadableStream({ pull(c) { pulled += 65_536; c.enqueue(new Uint8Array(65_536).fill(32)); } });
    a = await post(endless);
    line(a.status === 413 && pulled <= MAX_POST + 3 * 65_536 && (await post(`${" ".repeat(MAX_POST)} `)).status === 413 && quiet(), `an endless body is read up to ${MAX_POST / 1024} KB and no further (${Math.round(pulled / 1024)} KB pulled), then 413`);

    /* /ipfs/<cid>: files this instance has not in memory come from the account's gateway */
    zero();
    const keep = (bytes) => { w.stored.set(rawCid(bytes), bytes); return rawCid(bytes); };
    const pic = png(), picCid = keep(pic), doc = Buffer.from('{"name":"Kept"}'), docCid = keep(doc);
    f = await read(picCid, { headers: { origin: "https://wallet.example", "sec-fetch-site": "cross-site" } });
    const FOREVER = "public, max-age=31536000, s-maxage=31536000, immutable";
    line(f.status === 200 && f.bytes.equals(pic) && f.h("content-type") === "image/png" && f.h("access-control-allow-origin") === "*" && f.h("cache-control") === FOREVER && f.h("x-content-type-options") === "nosniff"
      && f.h("content-security-policy") === "default-src 'none'; sandbox" && f.h("content-disposition") === "inline" && w.reads.join() === picCid, `an image, asked from another site: ${f.status}, ${f.h("content-type")}, for anyone and for good (${f.h("cache-control")})`);
    g = await read(docCid, { path: `/api/ipfs?cid=${docCid}` });
    line(g.status === 200 && g.h("content-type") === "application/json; charset=utf-8" && g.bytes.equals(doc) && (await read(docCid, { path: `/ipfs/${docCid}?cid=${docCid}` })).status === 200, "metadata, as vercel.json rewrites the address: application/json");
    const kinds = [];
    for (const x of [gif(), jpg(), webpX(5, 5)]) kinds.push((await read(keep(x))).h("content-type"));
    line(kinds.join() === "image/gif,image/jpeg,image/webp", `the others by their first bytes: ${kinds.join(", ")}`);
    zero();
    const headed = await read(picCid, { method: "HEAD" });
    line(headed.status === 200 && !headed.bytes.length && headed.h("content-length") === String(pic.length) && headed.h("content-type") === "image/png" && (await read(picCid)).bytes.equals(pic) && !w.reads.length, "HEAD: the headers and the size, no bytes; asked again, from memory");
    const many = keep(png()), all = await Promise.all(Array.from({ length: 20 }, () => read(many)));
    line(all.every((x) => x.status === 200) && w.reads.length === 1, "twenty asking for a new file at once: one read from the gateway");
    zero();
    const notOnes = ["x", "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi", picCid.toUpperCase(), `${picCid}a`, picCid.slice(0, -1), "..%2f..%2fpsa", `${picCid}%0a`, picCid.replace(/.$/, "1")];
    codes = [];
    for (const c of notOnes) codes.push((await read(c)).status);
    for (const p of ["/api/ipfs", "/api/ipfs?cid=", "/ipfs/", `/ipfs/${picCid}/x`]) codes.push((await read("", { path: p })).status);
    line(codes.every((c) => c === 404) && !w.reads.length, `what is not the CID of a raw file (${codes.length} forms, a folder's among them): 404, the gateway not asked`);
    const later = png();
    f = await read(rawCid(later)); keep(later); g = await read(rawCid(later));
    const once = w.reads.length;
    shift += 3100;
    const h = await read(rawCid(later));
    line(f.status === 404 && f.h("cache-control") === "no-store" && f.h("access-control-allow-origin") === "*" && g.status === 404 && once === 1 && h.status === 200, "a file the account does not have: 404, the gateway not asked again for 3 s, and served once it is there");
    zero(); shift += 61_000; codes = [];
    for (let i = 0; i < 61; i++) codes.push((await read(rawCid(be32(1e6 + i)), { who: "10.9.9.7" })).status);
    line(codes.slice(0, 60).every((c) => c === 404) && codes[60] === 429 && w.reads.length === 60 && (await read(picCid, { who: "10.9.9.7" })).status === 200, "made-up CIDs: sixty a minute from one address reach the gateway, then 429; files in memory still come");
    line(said.some((t) => t.includes("the gateway answered HTTP 403")), "and the log says the gateway refuses, by its status alone");
    const wrongs = [
      ["other bytes than asked for", keep(png()), () => new Response(pic), 502], ["more than 256 KB", keep(over), null, 502], ["a redirect", keep(png()), () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/x" } }), 502],
      ["an error of its own", keep(png()), () => new Response("gateway-text", { status: 500 }), 502], ["unreachable", keep(png()), () => { throw new TypeError(`fetch failed ${GATE}`); }, 502],
      ["a page", keep(latin("<!doctype html><script>1</script>")), null, 415], ["an SVG", keep(latin("<svg/>")), null, 415], ["a JSON list", keep(latin("[1]")), null, 415], ["plain text", keep(latin("hello world")), null, 415], ["nothing", keep(Buffer.alloc(0)), null, 415],
    ];
    codes = []; zero();
    for (const [, cid, gate] of wrongs) { w.gate = gate; const x = await read(cid); codes.push(x.h("cache-control") === "no-store" ? x.status : "cached"); }
    line(codes.every((c, i) => c === wrongs[i][3]) && w.reads.length === wrongs.length, `not served, and not kept: ${wrongs.map(([t], i) => `${t} ${codes[i]}`).join(", ")}`);
    // 10 s for the gateway, made 20 ms here
    globalThis.setTimeout = (fn, ms, ...x) => realTimeout(fn, ms === 10_000 ? 20 : ms, ...x);
    w.gate = (cid, init) => never(init);
    f = await read(keep(png()));
    globalThis.setTimeout = realTimeout;
    line(f.status === 502, "the gateway does not answer: given up after its 10 s, 502");
    zero();
    line((await read(picCid, { method: "POST" })).status === 405 && (await read(rawCid(later), { env: { PINATA_JWT: KEY } })).status === 503, "POST is refused, and with no gateway set nothing is served (503)");
    codes = [];
    for (let i = 0; i < 301; i++) codes.push((await read(picCid, { who: "10.9.9.8" })).status);
    line(codes.slice(0, 300).every((c) => c === 200) && codes[300] === 429, "300 files a minute from one address, then 429");
    // memory: 16 MB of files at most. 70 of 250 KB push out the one asked for longest ago, not the one asked for meanwhile
    zero();
    const big = Array.from({ length: 70 }, () => keep(png(400, 400, 250_000)));
    for (const cid of big) { await read(cid); await read(big[0]); }
    const asked = w.reads.length;
    await read(big[0]); await read(big[69]);
    const still = w.reads.length === asked;
    await read(big[1]);
    line(asked === 70 && still && w.reads.length === 71, "what memory keeps is bounded: after 70 files of 250 KB the oldest is read again, the one in use is not");

    /* how the site's addresses reach them */
    const vercel = JSON.parse(readFileSync(new URL("../vercel.json", import.meta.url), "utf8"));
    line(JSON.stringify(vercel.rewrites) === JSON.stringify([{ source: "/ipfs/:cid", destination: "/api/ipfs?cid=:cid" }]), "vercel.json sends /ipfs/<cid> to /api/ipfs");
    const apiFiles = (await import("../api/launch-files.mjs")).default, apiIpfs = (await import("../api/ipfs.mjs")).default;
    line((await apiFiles.fetch(new Request(`${SITE}/api/launch-files`))).status === 200 && (await apiIpfs.fetch(new Request(`${SITE}/ipfs/x`))).status === 404, "and api/launch-files.mjs and api/ipfs.mjs answer");

    /* nothing said by any of the answers above, or logged, names the key, the gateway or the node, or repeats their words */
    const secrets = [KEY, GATE, "node-secret", "node.example", "node-text", "pinata-text", "gateway-text", "ERR_ID", "elsewhere.example"];
    const told = secrets.filter((x) => said.some((t) => t.includes(x)));
    line(said.length > 200 && !told.length, `${said.length} answers and log lines, none with the key, the gateway's host, the node's address or their words${told.length ? `: ${told.join(", ")}` : ""}`);
  } finally {
    globalThis.fetch = realFetch; Date.now = realNow; console.error = realError; globalThis.setTimeout = realTimeout;
  }
}

fake.close();
console.log(failed ? `\n${failed} check(s) failed` : "\nall server checks passed");
process.exit(failed ? 1 : 0);
