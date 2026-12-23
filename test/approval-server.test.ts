import assert from "node:assert/strict";
import test from "node:test";
import { ApprovalServer } from "../src/approval-server.js";

test("una aprobación solo ejecuta la acción después de la decisión humana", async () => {
  const port = 13_000 + Math.floor(Math.random() * 1_000);
  const server = new ApprovalServer(port);
  await server.start();
  let executed = false;
  const approval = server.create("Pagar ahora", "https://example.com", async () => {
    executed = true;
  });

  assert.equal(executed, false);
  assert.equal(server.get(approval.id)?.state, "pending");

  const body = new URLSearchParams({
    id: approval.id,
    decision: "approve",
  });
  const response = await fetch(`${server.url}/decision`, {
    method: "POST",
    body,
    redirect: "manual",
  });

  assert.equal(response.status, 303);
  assert.equal(executed, true);
  assert.equal(server.get(approval.id)?.state, "approved");
  await server.stop();
});
