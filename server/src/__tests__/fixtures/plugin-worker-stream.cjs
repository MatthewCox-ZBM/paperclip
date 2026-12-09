const readline = require("node:readline");

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function notify(method, params) {
  send({ jsonrpc: "2.0", method, params });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  const method = message && typeof message.method === "string" ? message.method : null;

  if (method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { ok: true, supportedMethods: [] } });
    setImmediate(() => {
      notify("streams.open", { channel: "analyses", companyId: "company-1" });
      notify("streams.emit", { channel: "analyses", companyId: "company-2", event: { issueId: "other-company" } });
      notify("streams.emit", { channel: "analyses", companyId: "company-1", event: { issueId: "issue-1", status: "done" } });
      notify("streams.close", { channel: "analyses", companyId: "company-1" });
    });
    return;
  }

  if (method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    setImmediate(() => process.exit(0));
    return;
  }

  send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Unhandled method: ${method}` } });
});
