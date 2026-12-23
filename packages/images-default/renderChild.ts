import { render } from "./generate.ts";
import { serveRenders } from "./renderServer.ts";
import { decodePixels } from "./session.ts";

serveRenders(render, decodePixels);
