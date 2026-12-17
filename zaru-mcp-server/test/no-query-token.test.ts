// A credential is accepted only in a header, and no log line carries a
// request's query.
//
// The Express build accepted a token in the `token` query parameter (for
// SSE GET requests) and logged each request's full URL, so a token sent in
// the query was written to the logs in the clear. A query string is kept in
// access logs, proxies and browser history, so a credential there is
// refused, and the access log records the path only.
import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { authenticateZaruRequest } from "../src/middleware/auth.js";

const SECRET = "Q5ecret-query-credential";
const VALID_ID = "3f2b8c1e-9d4a-4e6b-8a7f-0c1d2e3f4a5b";

const accepting = async () => ({ sub: "user-1", zaru_tier: "pro" });

for (const name of ["token", "access_token"]) {
  test(`a credential in the ${name} query parameter is refused`, async () => {
    let verified = 0;
    const verifier = async () => {
      verified += 1;
      return accepting();
    };
    const alone = await authenticateZaruRequest({}, { [name]: SECRET }, verifier);
    assert.ok("status" in alone && alone.status === 401, JSON.stringify(alone));

    const withHeader = await authenticateZaruRequest(
      { authorization: "Bearer header-token" },
      { [name]: SECRET },
      verifier,
    );
    assert.ok("status" in withHeader && withHeader.status === 401, JSON.stringify(withHeader));
    assert.match(withHeader.error, /query/);
    assert.equal(verified, 0, "a refused request is never verified");
  });
}

test("a credential in a header is still accepted", async () => {
  const result = await authenticateZaruRequest(
    { authorization: "Bearer header-token" },
    {},
    accepting,
  );
  assert.ok("user" in result, JSON.stringify(result));
});

let appPort = 0;
let server: http.Server;

before(async () => {
  delete process.env.BYPASS_AUTH;
  const { app } = await import("../src/app.js");
  appPort = await new Promise<number>((resolve) => {
    server = app.listen(0, "127.0.0.1", () =>
      resolve((server.address() as AddressInfo).port),
    );
  });
});

after(() => {
  server.closeAllConnections();
  server.close();
});

/** Every stdout line written while `path` is requested, and the status. */
async function requestLogged(path: string): Promise<{ status: number; lines: string[] }> {
  const lines: string[] = [];
  const original = process.stdout.write.bind(process.stdout);
  (process.stdout.write as unknown) = (chunk: unknown, ...rest: unknown[]) => {
    lines.push(String(chunk));
    return (original as (...args: unknown[]) => boolean)(chunk, ...rest);
  };
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        { host: "127.0.0.1", port: appPort, method: "GET", path },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", reject);
      req.end();
    });
    // The access log is written on the response's `finish`.
    await new Promise((resolve) => setTimeout(resolve, 50));
    return { status, lines };
  } finally {
    process.stdout.write = original;
  }
}

test("the access log records the path, never the query", async () => {
  for (const path of [
    `/proxy/v1/executions/${VALID_ID}/stream?token=${SECRET}`,
    `/no-such-route?token=${SECRET}&page=2`,
  ]) {
    const { lines } = await requestLogged(path);
    const accessLines = lines.filter((line) => line.includes('"http.request"'));
    assert.equal(accessLines.length, 1, `${path}: ${lines.join("")}`);
    const record = JSON.parse(accessLines[0]) as Record<string, unknown>;
    assert.equal(record.path, path.split("?")[0]);
    for (const line of lines) {
      assert.ok(!line.includes(SECRET), `a log line holds the query credential: ${line}`);
      assert.ok(!line.includes("page=2"), `a log line holds the query: ${line}`);
    }
  }
});

test("a query token is refused on the stream route", async () => {
  const { status } = await requestLogged(
    `/proxy/v1/executions/${VALID_ID}/stream?token=${SECRET}`,
  );
  assert.equal(status, 401);
});
