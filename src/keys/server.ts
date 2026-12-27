import http from "node:http";
import type { KeyMaterial } from "./tokens.ts";
import { UNUSABLE_KID } from "./tokens.ts";

export interface KeyServerOptions {
  host: string;
  advertiseHost?: string;
  keysPort: number;
  silentKeysPort: number;
  keys: KeyMaterial;
}

function jwksBody(keys: KeyMaterial): string {
  const a = keys.publicKeyA.export({ format: "jwk" }) as Record<string, unknown>;
  const b = keys.publicKeyB.export({ format: "jwk" }) as Record<string, unknown>;
  const unusable = {
    kty: "RC_UNSUPPORTED",
    kid: UNUSABLE_KID,
    use: "sig",
    alg: "RS256",
  };
  return JSON.stringify({
    keys: [
      { ...a, kid: keys.kidA, use: "sig", alg: "RS256" },
      unusable,
      { ...b, kid: keys.kidB, use: "sig", alg: "RS256" },
    ],
  });
}

function listen(server: http.Server, host: string, port: number): Promise<number> {
  return new Promise((resolve, reject) => {
    const onError = (err: Error): void => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = (): void => {
      server.off("error", onError);
      const address = server.address();
      resolve(typeof address === "object" && address ? address.port : port);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(port, host);
  });
}

function closeServer(server: http.Server, held?: Set<http.ServerResponse>): Promise<void> {
  return new Promise((resolve) => {
    if (held) {
      for (const res of held) {
        try {
          res.destroy();
        } catch {
          // Already gone.
        }
      }
      held.clear();
    }
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

export class KeyServers {
  options: KeyServerOptions;
  keysPort = 0;
  silentKeysPort = 0;
  private normal: http.Server;
  private silent: http.Server;
  private held = new Set<http.ServerResponse>();
  private opened = false;
  private jwks: string;

  constructor(options: KeyServerOptions) {
    this.options = options;
    this.jwks = jwksBody(options.keys);
    this.normal = http.createServer((req, res) => this.handle(req, res));
    this.silent = http.createServer((req, res) => {
      if (this.opened) {
        this.handle(req, res);
        return;
      }
      this.held.add(res);
      res.on("close", () => this.held.delete(res));
    });
  }

  private handle(req: http.IncomingMessage, res: http.ServerResponse): void {
    const method = req.method ?? "GET";
    const path = (req.url ?? "/").split("?")[0];
    if (method === "GET" && path === "/jwks.json") {
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(this.jwks);
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { code: "not_found", type: "not_found", message: "not found" } }));
  }

  get jwksUrl(): string {
    const host = this.options.advertiseHost ?? this.options.host;
    return `http://${host}:${this.keysPort}/jwks.json`;
  }

  get silentJwksUrl(): string {
    const host = this.options.advertiseHost ?? this.options.host;
    return `http://${host}:${this.silentKeysPort}/jwks.json`;
  }

  async start(): Promise<void> {
    this.keysPort = await listen(this.normal, this.options.host, this.options.keysPort);
    try {
      this.silentKeysPort = await listen(
        this.silent,
        this.options.host,
        this.options.silentKeysPort,
      );
    } catch (err) {
      await closeServer(this.normal);
      throw err;
    }
  }

  open(): void {
    this.opened = true;
    for (const res of [...this.held]) {
      this.held.delete(res);
      if (res.writableEnded || res.destroyed) continue;
      res.writeHead(200, {
        "content-type": "application/json",
        "cache-control": "no-store",
      });
      res.end(this.jwks);
    }
  }

  async close(): Promise<void> {
    await closeServer(this.silent, this.held);
    await closeServer(this.normal);
  }
}
