const readline = require("node:readline");

let nextRequestId = 1;

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on("line", (line) => {
  if (!line.trim()) return;
  const message = JSON.parse(line);
  const method = message && typeof message.method === "string" ? message.method : null;

  if (method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { ok: true, supportedMethods: [] } });
    return;
  }

  if (method === "onEvent") return;

  if (method === "agents.sessions.event") {
    if (message.params?.eventType !== "done") return;
    const request = {
      jsonrpc: "2.0",
      id: `session-event-${nextRequestId++}`,
      method: "db.query",
      params: { sql: "SELECT 1", params: [] },
    };
    if (message.paperclipInvocation?.id) request.paperclipInvocationId = message.paperclipInvocation.id;
    send(request);
    return;
  }

  if (method === "shutdown") {
    send({ jsonrpc: "2.0", id: message.id, result: {} });
    setImmediate(() => process.exit(0));
    return;
  }

  if (message.id !== undefined && method !== null) {
    send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: `Unhandled method: ${method}` } });
  }
});
