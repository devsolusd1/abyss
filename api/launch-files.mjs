// /api/launch-files: pins a launch's image and metadata to IPFS before the page sends it (server/files.mjs).
import { handleLaunchFiles } from "../server/files.mjs";

export default { fetch: (request) => handleLaunchFiles(request, process.env) };
