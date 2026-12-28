// /api/ipfs, which /ipfs/<cid> is served by (vercel.json): a coin's image or metadata, for anyone (server/files.mjs).
import { handleIpfs } from "../server/files.mjs";

export default { fetch: (request) => handleIpfs(request, process.env) };
