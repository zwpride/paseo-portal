import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SafeStaticServer, validateStaticRoot } from "../server/safe-static.js";
import { LoopbackHostSchema } from "../shared/types.js";
import { createLocalAuthState, validateLocalIngressRequest } from "../server/local-security.js";
import type { IncomingMessage } from "node:http";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeReq(headers: Record<string, string>, url = "/api/experiments"): IncomingMessage {
  return { url, headers } as unknown as IncomingMessage;
}

describe("security boundaries", () => {
  it("disallows non-loopback target hosts in schema", () => {
    expect(LoopbackHostSchema.safeParse("127.0.0.1").success).toBe(true);
    expect(LoopbackHostSchema.safeParse("::1").success).toBe(true);
    expect(LoopbackHostSchema.safeParse("0.0.0.0").success).toBe(false);
    expect(LoopbackHostSchema.safeParse("10.0.0.5").success).toBe(false);
    expect(LoopbackHostSchema.safeParse("example.com").success).toBe(false);
  });

  it("blocks invalid Host, cross-origin Origin, cross-site Sec-Fetch-Site, and missing session cookie", () => {
    const auth = createLocalAuthState();
    const opts = { localPort: 18321, auth, requireLocalAuth: true };

    expect(validateLocalIngressRequest(makeReq({ host: "evil.com:18321" }), null, opts).kind).toBe("reject");
    expect(
      validateLocalIngressRequest(
        makeReq({ host: "127.0.0.1:18321", origin: "https://evil.example", "x-paseo-portal-token": auth.localAccessToken }),
        null,
        opts,
      ).kind,
    ).toBe("reject");
    expect(
      validateLocalIngressRequest(
        makeReq({ host: "127.0.0.1:18321", origin: "http://127.0.0.1:9999", "x-paseo-portal-token": auth.localAccessToken }),
        null,
        opts,
      ).kind,
    ).toBe("reject");
    expect(
      validateLocalIngressRequest(
        makeReq({ host: "127.0.0.1:18321", "sec-fetch-site": "cross-site", "x-paseo-portal-token": auth.localAccessToken }),
        null,
        opts,
      ).kind,
    ).toBe("reject");
    expect(validateLocalIngressRequest(makeReq({ host: "127.0.0.1:18321" }), null, opts).kind).toBe("reject");
    expect(
      validateLocalIngressRequest(
        makeReq({
          host: "127.0.0.1:18321",
          origin: "http://127.0.0.1:18321",
          cookie: `__paseo_portal_sid=${auth.cookieValue}`,
        }),
        null,
        opts,
      ).kind,
    ).toBe("allow");
  });

  it("restricts SafeStaticServer from protected dirs, dotfiles, traversal, and escaping symlinks", async () => {
    expect(() => validateStaticRoot("/etc")).toThrow();
    expect(() => validateStaticRoot(homedir())).toThrow();
    expect(() => validateStaticRoot("relative/path")).toThrow();

    const outside = mkdtempSync(join(tmpdir(), "portal-outside-"));
    const site = mkdtempSync(join(tmpdir(), "portal-site-"));
    tempDirs.push(outside, site);

    writeFileSync(join(outside, "secret.txt"), "TOP_SECRET", "utf8");
    writeFileSync(join(site, "index.html"), "<h1>ok</h1>", "utf8");
    writeFileSync(join(site, ".env"), "SECRET=1", "utf8");
    symlinkSync(join(outside, "secret.txt"), join(site, "escape.txt"));

    const srv = new SafeStaticServer(site);
    const port = await srv.start();
    try {
      const okRes = await fetch(`http://127.0.0.1:${port}/`);
      expect(okRes.status).toBe(200);
      expect(await okRes.text()).toContain("<h1>ok</h1>");
      const etag = okRes.headers.get("etag")!;
      expect((await fetch(`http://127.0.0.1:${port}/`, { headers: { "If-None-Match": etag } })).status).toBe(304);

      expect((await fetch(`http://127.0.0.1:${port}/.env`)).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/escape.txt`)).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/..%2fsecret.txt`)).status).toBe(403);
      expect((await fetch(`http://127.0.0.1:${port}/`, { method: "POST" })).status).toBe(405);
    } finally {
      await srv.stop();
    }
  });
});
