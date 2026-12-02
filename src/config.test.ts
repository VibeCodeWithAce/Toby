import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoOwnerKeyInEnv, ownerKey } from "./config.js";

const KEY = "0x" + "a1".repeat(32);

test("the bot refuses to start while the owner's key is in its environment", () => {
  process.env.ADMIN_PRIVATE_KEY = KEY;
  try {
    assert.throws(() => assertNoOwnerKeyInEnv(), /move-owner-key/);
  } finally {
    delete process.env.ADMIN_PRIVATE_KEY;
  }
  assert.doesNotThrow(() => assertNoOwnerKeyInEnv());
});

test("the owner's key is read only from .env.owner, never from the environment", () => {
  const cwd = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), "owner-"));
  process.chdir(dir);
  try {
    process.env.ADMIN_PRIVATE_KEY = KEY;
    assert.throws(() => ownerKey(), /still in .env/, "an env-only key is not accepted");
    delete process.env.ADMIN_PRIVATE_KEY;
    assert.throws(() => ownerKey(), /not found/);
    writeFileSync(".env.owner", "ADMIN_PRIVATE_KEY=nonsense\n");
    assert.throws(() => ownerKey(), /no valid/);
    writeFileSync(".env.owner", `ADMIN_PRIVATE_KEY=${KEY}\n`);
    assert.equal(ownerKey(), KEY);
    assert.equal(process.env.ADMIN_PRIVATE_KEY, undefined, "reading it doesn't leak it into the environment");
  } finally {
    process.chdir(cwd);
    delete process.env.ADMIN_PRIVATE_KEY;
  }
});
