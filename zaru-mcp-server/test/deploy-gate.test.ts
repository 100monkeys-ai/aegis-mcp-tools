import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

// ../scripts/ci/deploy-gate.sh (the repository's): a deploy started by CI
// deploys only main's head as CI knows it, so an older commit never
// overwrites a newer one; a deploy dispatched by hand is not gated.
const GATE = path.resolve(process.cwd(), "..", "scripts", "ci", "deploy-gate.sh");
const A = "96ccafd4bdb341d585f2ee0a273402981108d431";
const B = "596e820b3e2a9a554e988c767e4ae4b70c17fc5b";

function gate(env: Record<string, string>) {
  const out = path.join(mkdtempSync(path.join(tmpdir(), "gate-")), "out");
  const r = spawnSync("bash", [GATE], {
    env: { PATH: process.env.PATH ?? "", GITHUB_OUTPUT: out, ...env },
    encoding: "utf8",
  });
  return {
    status: r.status,
    log: (r.stdout ?? "") + (r.stderr ?? ""),
    output: existsSync(out) ? readFileSync(out, "utf8") : "",
  };
}

test("the deploy gate deploys main's head", () => {
  const r = gate({ EVENT: "workflow_run", SOURCE_SHA: A, HEAD_SHA: A });
  assert.equal(r.status, 0);
  assert.match(r.output, /^deploy=true$/m);
});

test("the deploy gate skips a commit main has moved past, naming both", () => {
  const r = gate({ EVENT: "workflow_run", SOURCE_SHA: B, HEAD_SHA: A });
  assert.equal(r.status, 0);
  assert.match(r.output, /^deploy=false$/m);
  assert.match(r.log, /::notice/);
  assert.ok(r.log.includes(A) && r.log.includes(B), r.log);
});

test("the deploy gate refuses an unknown head", () => {
  const r = gate({ EVENT: "workflow_run", SOURCE_SHA: A, HEAD_SHA: "" });
  assert.notEqual(r.status, 0);
  assert.doesNotMatch(r.output, /deploy=true/);
});

test("the deploy gate lets a dispatch by hand through", () => {
  const r = gate({ EVENT: "workflow_dispatch", SOURCE_SHA: B, HEAD_SHA: A });
  assert.equal(r.status, 0);
  assert.match(r.output, /^deploy=true$/m);
});
