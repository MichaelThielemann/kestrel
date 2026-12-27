import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { boundaryCast } from "../cast.ts";
import { errorData } from "../errorData.ts";
import { KestrelBootError } from "../errors.ts";

const LISTEN_CAUSES: Readonly<Record<string, string>> = {
  EADDRINUSE: "port in use; stop the other process or change http.port",
  EACCES: "the account may not open this port; set http.port to 1024 or higher, or grant the right",
  EADDRNOTAVAIL: "no network interface of this machine has the address; change http.host",
  ENOTFOUND: "host name not found; change http.host",
};

function listenError(cause: Error, port: number, host: string): KestrelBootError {
  const code: unknown = Reflect.get(cause, "code");
  const known = LISTEN_CAUSES[typeof code === "string" ? code : ""];
  return new KestrelBootError(
    "kestrel",
    `http: cannot listen on ${host.includes(":") ? `[${host}]` : host}:${port}: ${known ?? `cause unknown: ${errorData(cause).error}`}`,
    "listen-failed",
    { cause },
  );
}

export function listen(server: Server, port: number, host: string): Promise<AddressInfo> {
  return new Promise((resolve, reject) => {
    const refused = (cause: Error) => reject(listenError(cause, port, host));
    server.once("error", refused);
    server.listen(port, host, () => {
      server.off("error", refused);
      resolve(boundaryCast<AddressInfo>(server.address(), "host"));
    });
  });
}
