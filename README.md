# Nox

A Solana launchpad where each coin gets one pool for life. One curve for life. No migration, no step down in depth,
no LP to pull. 20% of every fee stays in the pool. The site draws every coin as a pixel black hole whose disk is the
real SOL in its pool.

**Devnet only, unaudited.** Program `CbAjrrCk8WEyh9uTQ1cNJWxNGJk2ipJtxK5p8yBwnURK`. No hooks yet.

## The curve

Every trade is one constant-product leg on the coin's virtual SOL plus the real SOL in its pool, against its token
reserve, the same from the first trade to the last. The virtual SOL never leaves the curve and the supply never
shrinks, so the price never goes under the opening price. The real SOL leaves through sells; if every token came back
to the pool, the price would sit at k/S² (k the curve's SOL times its tokens, S the supply): the opening price plus what
the pool's part of the fees has added, and that much real SOL would stay in it.

A coin is graduated while its market cap on the whole supply is at the graduation market cap chosen at launch or over
it: `(virtual + real) × S ≥ M × T`, in u128 with no division, after every buy, sell and settle (`Reserves::over_the_line`
in `math.rs`). Nothing is burned, so the whole supply is the supply there is. Only a buy or a settle takes a coin over
the line: a sell never lifts the price. The pool also writes down the real SOL that takes it there from launch (82.25
SOL for 30 virtual SOL and 420), for reading only: the pool's part of each fee lifts k, so as a coin trades it takes
more real SOL to reach the same market cap (83.85 SOL for that coin after 1,000 SOL traded under the line at a 1%
fee), and the site measures the way there as the program does. Nothing changes in the pool at the line: the same curve
before and after, the jets light on the page, and a coin that falls under it again is not graduated until it is back
over. The pool notes when it first got there.

The fee is taken in SOL. The pool's part comes first (`POOL_SHARE_BPS` in `state.rs`, 2,000 basis points of the fee,
written into each pool at launch) and goes into its real SOL; the rest is owed to the creator and the treasury, split
by the config's `treasury_share_bps` (fixed into each pool at launch). With the config's 50% today, a 1% fee is 0.4%
to the creator, 0.4% to the treasury and 0.2% kept in the pool. A `treasury_share_bps` of 3,750 takes the pool's part
from the treasury alone (0.5% creator, 0.3% treasury), with no change to the code, for coins launched after it.

Coins launched on devnet before this keep their books: one that graduated under the first rules (its virtual SOL
dropped and tokens burned, `burned` > 0) trades on its real SOL alone, stays graduated for good (its line read as 0)
and keeps no part of the fee; one that had not graduated follows the one curve, keeping no part of the fee either.

## What is here

- `programs/pool`: the Anchor program (`src/lib.rs`, `math.rs`, `state.rs`, `token.rs`) and `DESIGN.md`.
- `programs/pool-tests`: its tests. `programs/test.sh` builds the program and runs them (Linux or WSL).
  `programs/upgrade-test.sh` builds the program as it is live on devnet (671ae17, `old` in the script), launches and
  trades coins with it, upgrades to the current one, and checks the old coins still trade.
- `programs/examples`: `devnet.mjs` launches and trades a test coin (it only simulates unless `SEND=1`),
  and the records of the coins launched on devnet.
- `programs/deploy`: the mainnet kit, and `MAINNET.md`, its steps in Portuguese. `build.sh` builds a commit for a new
  program id, `deploy.sh` deploys it once (resumable from its buffer), `import-key.mjs` makes the deploy wallet's key file from a
  wallet you already have (its private key piped in, never shown), `init-config.mjs` makes the config with launches
  closed, `multisig.mjs` makes a Squads v4 multisig, has each member sign a harmless proposal, hands the upgrade
  authority and the config's admin to its vault in one transaction, then runs upgrades and config changes by vote and
  timelock; `check-deploy.mjs` reads it all back (the bytes on chain against the build, the config, the multisig),
  and `set-program.mjs` puts the id in the site. Nothing is sent without `SEND=1`, except by `sol.sh`, which runs the
  CLI command it is given (with the node's URL filtered out of what it prints, and never `config` nor a write to the
  site's devnet program). `check-multisig.mjs` checks `multisig.mjs` offline and by simulation. The whole path was
  rehearsed on devnet on 2026-10-29 with a test program (`AC6DWrFxeiDbvAmE5QKXXTH2c4iriqz9YKJQ3zWwgf59`).
- `site`: the pages. `index.html` (the landing), `coins.html`, `coin.html`, `launch.html` and `sim.html`
  (the simulator: launch a coin in the browser and trade it against a made-up crowd, with play SOL).
  - `assets/bh.js` draws the black hole.
  - `assets/nox.css` is the look the pages share.
  - `coin.html`'s chart is `assets/coin-chart.js` on TradingView's Lightweight Charts 5.3.0 (`vendor/lightweight-charts-5.3.0.js`,
    the npm package's standalone build, Apache-2.0; its licence and notice beside it, the TradingView logo kept on the
    chart), on a black panel; its trade panel has quick buy (0.1 to 2 SOL) and quick sell (25, 50, 100%) chips, one tap each.
  - `assets/pool-math.js` is the program's math without the chain code; `assets/sim.js` is the simulated market and
    `assets/chart.js` the pixel candle chart of `/sim`. `node site/chain/check-pool-math.mjs` checks the math against `chain/src`,
    the curve's numbers for a 30 / 420 coin, and what random markets do to it (k never falls, the price never goes under
    the opening one, nobody gains by trading alone). `node site/chain/check-math-rs.mjs` checks the three copies of the
    math the site runs (`chain/src`, `vendor/chain.js`, `assets/pool-math.js`) against the program's own `math.rs`,
    built with rustc (in WSL on Windows) into a small harness: 51,100 cases, trades on both sides of the line, coins
    from before the pool's part and from the first rules, opening batches, and buys of exactly the line's real SOL into
    coins just launched, to the lamport.
  - `net.js` picks the cluster and the program (`?net=mainnet` for the rest of a visit), and gives the pages the
    words that follow the cluster (`NET.place` is "devnet" or "Solana"). Off devnet, the page's address and its links
    to the site's pages carry `net=` too (`NET.link`), so a coin's link copied, shared or opened in a wallet's own
    browser opens on the same cluster.
  - `chain/` is the chain layer, bundled into `vendor/chain.js` with `npm install && npm run build`. `npm run build:mwa`
    bundles Solana Mobile's Mobile Wallet Adapter (`chain/src/mwa.mjs`, through `build-mwa.mjs`) into `vendor/mwa.js`,
    which `assets/wallet.js` loads only in Android's own browser with no wallet in it: the wallet apps on the phone
    then connect and sign from Chrome, the first connect offering them on a card beside the links that open the page
    in Phantom or Solflare (on iOS the links stay). The build leaves out the package's Google fonts, its QR code (the
    remote mode, never set up) and @solana/errors' message table, each checked against the package's text so a new
    version stops the build, and puts the licenses of what it bundles at the end of the file.
    `npm run check` simulates a buy, a sell, both fee claims and a launch against devnet, and the opening batch's
    calls on devnet coins in each of its states. Its simulations pass on the devnet program from before the one curve
    too; `send-check.mjs` and `batch-check.mjs`, which check every lamport, need the program upgraded to it. `check-opening.mjs` checks the batch's side of the layer offline: its
    events byte by byte, its numbers and errors against the program's source, the error words, and the settle's claim
    against a fake node. `check-fees.mjs` checks the priority fee every sent transaction gets (one price, from the
    node's recent fees for its writable accounts, between a floor and a cap of 0.0001 SOL; none on devnet) against a
    fake node. `check-wallet.mjs` runs `assets/wallet.js` against fake Wallet Standard wallets: how they are found, the
    picker when there are several, signing, account changes and the phone links when there is none, and, with the
    built `vendor/mwa.js`, the Mobile Wallet Adapter on Android: when it loads, the card, the browser's permission to
    reach the phone's apps (granted, asked or denied), no app answering, and a sign the app lets go of.
    `check-pools.mjs` checks the coin list against the site's server and a fake node: slices, pages, a busy server,
    the list's age, and the order by volume the coin page takes its busiest coin from. `check-launch-usd.mjs` checks
    the launch page's two market caps in dollars: the conversion to the lamports sent, the limits, and SOL when the
    price is missing. `send-check.mjs` sends a
    buy, a sell of what it bought and both claims for real (with `SEND=1` and the coin creator's devnet keypair in
    `KEYPAIR`), then checks every number against the pool. `batch-check.mjs` launches a coin with a 2-minute opening
    batch and takes it through its seat, the settle, the claim and trading, for real (about 3 minutes, same
    `KEYPAIR`). `seats-check.mjs` runs three batches at once with six wallets made from that keypair: one that buys
    (four seats, each claim checked to the unit, then every seat sells), a refund and an empty one; it sends their SOL
    back at the end, and `SWEEP=1` gets back what a stopped run left (about 4 minutes, same `KEYPAIR`). `check-history.mjs` checks the trade history reader
    against a fake node on this machine that rate-limits like devnet's public one (about ten `getTransaction` calls in
    ten seconds per address): the reader fetches one transaction every 1.3 s, newest first, and keeps them in
    localStorage, so a coin page fills in its trades as they come and a reload needs only the new ones.
- `site/prototypes`: the design rounds; `round7` is the black hole.
- `api/` and `server/`: the site's own server, Vercel functions.
  - `/api/rpc?cluster=…` passes the pages' JSON-RPC calls to the cluster's node, so a paid node's key never reaches a
    browser. Only the calls the site makes pass, one at a time (the site sends no batches), and `getProgramAccounts`
    only as the site asks for the coin list; transactions only with an instruction for the pool program and every
    other one for the compute budget, the token account program, or Lighthouse and Memo (which wallets add as they
    sign); each address has a share of calls; the program's account list is shared between visitors for 3 s, and a
    call the node is answering already is not sent again; what the node's side sends that is not JSON (an error page)
    becomes the server's own error.
  - `/api/history?cluster=…&pool=…` answers a pool's latest 100 transactions with their event lines in one call, for
    every visitor at once (kept in memory, cached at the edge for a moment).
  - `/api/pools?cluster=…` gives the coin list for every visitor at once: the program's pools read every 4 s (every
    15 s on mainnet, where each read costs the paid node's credits), each
    coin's name read once (a launched coin's metadata cannot change), `limit=` for the newest few, `board=1` for the
    numbers only, and `after=` for the next page; `sort=volume` puts the most traded first (no next page: with it,
    `after=` is refused), and `/coin` with no coin asks it for one, `limit=1&sort=volume`.
  - `/api/price` gives SOL in dollars for the charts and the launch page's market caps (Jupiter, CoinGecko when that
    fails), kept 30 s.
  - `/api/birth?cluster=…&pool=…` gives a coin's launch, its first ten buyers (or seats in its opening batch) and, for each, the wallet that sent it
    its first SOL before the buy, one hop, with the transaction (facts only; kept an hour once there are ten).
  - `/api/launch-files?cluster=…` stores a coin's image and metadata on IPFS, through Pinata, before its launch is sent:
    the page posts the signed launch transaction with the two files, and they are pinned only when that transaction is
    one launch of the pool program, carries this metadata's address, is signed by its wallet, and would land as the
    cluster's node simulates it. Asked with GET, it says whether that is set up (`ready`).
  - `/ipfs/<cid>` (`/api/ipfs` behind it) serves those files to anyone, each checked against its CID, and the edge
    keeps them for good: a coin's metadata address is `https://www.noxdex.fun/ipfs/<cid>`.
  - `node server/check.mjs` checks them all against fake nodes (and a fake Pinata).

## The node's address

The server reads it from the environment, never from a file in git: `RPC_URL_DEVNET` and `RPC_URL_MAINNET` (a paid
node, such as Helius, whose URL carries its key). On Vercel: Project, Settings, Environment Variables. On this machine:
a `.env.local` file at the repo root with `RPC_URL_DEVNET=…` (git ignores `.env*`), which `serve.mjs` reads.
Without one, devnet uses the public node (slow for the history: about one transaction a second) and mainnet has none.
The paid path asks for ten transactions per JSON-RPC batch; a node that refuses batches is asked one call at a time
for the next ten minutes, and `RPC_BATCH=0` makes that the rule.
When the program is on mainnet, its id goes in `site/net.js` and `server/config.mjs` (or `PROGRAM_MAINNET`):
`programs/deploy/set-program.mjs mainnet <id>` shows the change, and writes it with `WRITE=1`.

## The coins' images and metadata

They are stored on IPFS in a Pinata account, whose two settings the server reads from the environment, never from a file
in git (on Vercel and on this machine as above):

- `PINATA_JWT`: an API key of the account, made with the one permission to write files (`org:files:write`), so it can
  neither list nor delete them.
- `PINATA_GATEWAY`: the host name of the account's dedicated gateway, like `something-123.mypinata.cloud` (with or without
  `https://`). It is left restricted, as Pinata makes it: it serves only what the account pinned. Nobody sees it: the
  files are read through `/ipfs/<cid>`.

Without both, `/api/launch-files` says it is not ready and stores nothing, and `/ipfs` serves nothing. An image is at
most 256 KB (one IPFS block, so its CID is its plain sha-256) and is a PNG, JPEG, GIF or WebP; the metadata is JSON of at
most 4 KB. The addresses in it are always on www.noxdex.fun, wherever the site runs: a coin launched from a preview or
from this machine keeps its files in the same account, and only a deployed site with the same settings serves them there.

## Run the site

```
node site/serve.mjs
```

Then open http://localhost:4900. On Vercel, `vercel.json` serves `site/` as the root, and
`/coins` opens `coins.html`, as `serve.mjs` does; `api/` holds the functions, which `serve.mjs` runs too.
