import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as http from "node:http";
import { Text } from "@earendil-works/pi-tui";

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-companion-test-"));
process.env.TMPDIR = tmp;
const connectionDir = path.join(tmp, "pi-companion");

const handlers = {};
const tools = {};
const widgets = [];
const rawWidgets = [];
const notifications = [];
const placements = [];
const ctx = {
  cwd: "/ws",
  ui: {
    setWidget: (_key, content, options) => {
      if (content === undefined) {
        rawWidgets.push("");
        widgets.push("");
        return;
      }
      const component = Array.isArray(content)
        ? { render: () => content.map((line) => new Text(line, 1, 0).render()[0]) }
        : content({}, { fg: (role, text) => `<${role}>${text}</${role}>` });
      const rendered = component.render(80).join("\n");
      rawWidgets.push(rendered);
      placements.push(options?.placement);
      widgets.push(rendered.replace(/<\/?\w+>/g, ""));
    },
    notify: (message) => { notifications.push(message); },
  },
};

function contextFor(file) {
  return {
    workspaceState: {
      openFiles: [{ timestamp: 1, isActive: true, ...file }],
      isTrusted: true,
      workspacePath: "/ws",
    },
  };
}

function startServer(onStream, connectionFile = "connection-1.json", workspacePath = "/ws") {
  const sockets = new Set();
  const server = http.createServer((req, res) => {
    if (req.url === "/context") {
      res.setHeader("Content-Type", "application/json");
      res.end("{}");
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.flushHeaders();
    onStream(res);
  });
  server.on("connection", (s) => {
    sockets.add(s);
    s.on("close", () => sockets.delete(s));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      fs.mkdirSync(connectionDir, { recursive: true });
      fs.writeFileSync(
        path.join(connectionDir, connectionFile),
        JSON.stringify({ port: server.address().port, workspacePath, authToken: "t" }),
      );
      resolve({
        port: server.address().port,
        stop: () => new Promise((r) => {
          for (const s of sockets) s.destroy();
          server.close(() => r());
        }),
      });
    });
  });
}

async function waitFor(predicate, timeoutMs = 8000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const lastWidget = () => widgets[widgets.length - 1];

before(async () => {
  process.env.TERM_PROGRAM = "";
  const mod = await import("../extensions/index.ts");
  mod.default({
    on: (name, fn) => { handlers[name] = fn; },
    registerTool: (tool) => { tools[tool.name] = tool; },
  });
});

after(async () => {
  await handlers.session_shutdown();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function notificationsWithoutServer(termProgram) {
  const savedTerm = process.env.TERM_PROGRAM;
  const savedPath = process.env.PATH;
  process.env.TERM_PROGRAM = termProgram;
  process.env.PATH = "";
  notifications.length = 0;
  try {
    await handlers.session_start({}, ctx);
    return [...notifications];
  } finally {
    await handlers.session_shutdown();
    process.env.TERM_PROGRAM = savedTerm;
    process.env.PATH = savedPath;
  }
}

test("does not warn about the server outside VS Code", async () => {
  const messages = await notificationsWithoutServer("");
  assert.ok(!messages.some((m) => m.includes("server not running")));
});

test("warns about the server inside VS Code", async () => {
  const messages = await notificationsWithoutServer("vscode");
  assert.ok(messages.some((m) => m.includes("server not running")));
});

async function inTerminal(termProgram, fn) {
  const savedTerm = process.env.TERM_PROGRAM;
  const savedPath = process.env.PATH;
  process.env.TERM_PROGRAM = termProgram;
  if (termProgram === "vscode") process.env.PATH = "";
  try {
    return await fn();
  } finally {
    process.env.TERM_PROGRAM = savedTerm;
    process.env.PATH = savedPath;
  }
}

async function widgetWithoutFiles(termProgram) {
  return inTerminal(termProgram, async () => {
    const server = await startServer((res) => {
      res.write(`data: ${JSON.stringify({ workspaceState: { openFiles: [], isTrusted: true, workspacePath: "/ws" } })}\n\n`);
    });
    try {
      widgets.length = 0;
      await handlers.session_start({}, ctx);
      await waitFor(() => ["", "vscode: no files"].includes(lastWidget()));
      return lastWidget();
    } finally {
      await handlers.session_shutdown();
      await server.stop();
    }
  });
}

test("hides the widget without files outside VS Code", async () => {
  assert.equal(await widgetWithoutFiles(""), "");
});

test("shows no files inside VS Code", async () => {
  assert.equal(await widgetWithoutFiles("vscode"), "vscode: no files");
});

async function widgetAfterServerStops(termProgram) {
  return inTerminal(termProgram, async () => {
    const server = await startServer((res) => {
      res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/a.ts" }))}\n\n`);
    });
    try {
      await handlers.session_start({}, ctx);
      await waitFor(() => lastWidget() === "a.ts");
      await server.stop();
      fs.rmSync(connectionDir, { recursive: true, force: true });
      await waitFor(() => ["", "vscode: disconnected"].includes(lastWidget()));
      return lastWidget();
    } finally {
      await handlers.session_shutdown();
    }
  });
}

test("hides the widget when the server stops outside VS Code", async () => {
  assert.equal(await widgetAfterServerStops(""), "");
});

test("shows disconnected when the server stops inside VS Code", async () => {
  assert.equal(await widgetAfterServerStops("vscode"), "vscode: disconnected");
});

test("keeps retrying until the server comes back", async () => {
  let server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/a.ts" }))}\n\n`);
  });
  await handlers.session_start({}, ctx);
  await waitFor(() => lastWidget() === "a.ts");

  await server.stop();
  fs.rmSync(connectionDir, { recursive: true, force: true });
  await waitFor(() => lastWidget() === "");
  await new Promise((r) => setTimeout(r, 2500));

  server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/b.ts" }))}\n\n`);
  });
  try {
    await waitFor(() => lastWidget() === "b.ts");
  } finally {
    await handlers.session_shutdown();
    await server.stop();
  }
});

async function widgetFor(file) {
  const server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor(file))}\n\n`);
  });
  try {
    await handlers.session_start({}, ctx);
    await waitFor(() => lastWidget()?.includes("a.ts"));
    return lastWidget();
  } finally {
    await handlers.session_shutdown();
    await server.stop();
  }
}

test("shows the widget without leading space", async () => {
  assert.equal(await widgetFor({ path: "/ws/a.ts" }), "a.ts");
});

test("shows the widget in the statusline colour", async () => {
  await widgetFor({ path: "/ws/a.ts" });
  assert.equal(rawWidgets[rawWidgets.length - 1], "<dim>a.ts</dim>");
});

test("shows the widget above the editor", async () => {
  await widgetFor({ path: "/ws/a.ts" });
  assert.equal(placements[placements.length - 1], "aboveEditor");
});

test("ignores the last line when the selection ends at its first character", async () => {
  const widget = await widgetFor({
    path: "/ws/a.ts",
    selectionStart: { line: 9, character: 1 },
    selectionEnd: { line: 15, character: 1 },
  });
  assert.equal(widget, "a.ts L9:14");
});

test("shows a single line when the selection ends at the start of the next line", async () => {
  const widget = await widgetFor({
    path: "/ws/a.ts",
    selectionStart: { line: 9, character: 1 },
    selectionEnd: { line: 10, character: 1 },
  });
  assert.equal(widget, "a.ts L9");
});

test("keeps the last line when the selection ends after its first character", async () => {
  const widget = await widgetFor({
    path: "/ws/a.ts",
    selectionStart: { line: 9, character: 1 },
    selectionEnd: { line: 15, character: 3 },
  });
  assert.equal(widget, "a.ts L9:15");
});

test("keeps multi-byte characters split across chunks", async () => {
  const content = "héllo ✓";
  const server = await startServer(async (res) => {
    const bytes = Buffer.from(`data: ${JSON.stringify(contextFor({ path: "/ws/c.ts", content }))}\n\n`);
    const split = bytes.indexOf(Buffer.from("✓")) + 1;
    res.write(bytes.subarray(0, split));
    await new Promise((r) => setTimeout(r, 100));
    res.write(bytes.subarray(split));
  });
  try {
    await handlers.session_start({}, ctx);
    await waitFor(() => lastWidget() === "c.ts");
    const result = await tools.get_current_file.execute();
    assert.equal(JSON.parse(result.content[0].text).content, content);
  } finally {
    await handlers.session_shutdown();
    await server.stop();
  }
});

test("connects to the server of its own VS Code window", async () => {
  const own = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/own.ts" }))}\n\n`);
  }, "connection-1.json");
  const ownPort = JSON.parse(fs.readFileSync(path.join(connectionDir, "connection-1.json"), "utf8")).port;
  const other = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/other.ts" }))}\n\n`);
  }, "connection-2.json");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(connectionDir, "connection-2.json"), later, later);
  process.env.PI_COMPANION_PORT = String(ownPort);
  try {
    await handlers.session_start({}, ctx);
    await waitFor(() => ["own.ts", "other.ts"].includes(lastWidget()));
    assert.equal(lastWidget(), "own.ts");
  } finally {
    delete process.env.PI_COMPANION_PORT;
    await handlers.session_shutdown();
    await own.stop();
    await other.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("does not connect after shutdown during start", async () => {
  let openStreams = 0;
  const server = await startServer((res) => {
    openStreams++;
    res.on("close", () => openStreams--);
  });
  try {
    const starting = handlers.session_start({}, ctx);
    await handlers.session_shutdown();
    await starting;
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(openStreams, 0);
  } finally {
    await server.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("matches the VS Code window for the current workspace and ignores a newer different workspace", async () => {
  const matching = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws-a/match.ts" }))}\n\n`);
  }, "connection-1.json", "/ws-a");
  const other = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws-b/other.ts" }))}\n\n`);
  }, "connection-2.json", "/ws-b");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(connectionDir, "connection-2.json"), later, later);
  try {
    await handlers.session_start({}, { ...ctx, cwd: "/ws-a" });
    await waitFor(() => ["match.ts", "other.ts"].includes(lastWidget()));
    assert.equal(lastWidget(), "match.ts");
  } finally {
    await handlers.session_shutdown();
    await matching.stop();
    await other.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("matches when cwd is a subdirectory of the workspace", async () => {
  const server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/sub.ts" }))}\n\n`);
  }, "connection-1.json", "/ws");
  try {
    await handlers.session_start({}, { ...ctx, cwd: "/ws/packages/app" });
    await waitFor(() => lastWidget() === "sub.ts");
    assert.equal(lastWidget(), "sub.ts");
  } finally {
    await handlers.session_shutdown();
    await server.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("does not connect when no workspace matches, including prefix-collision paths", async () => {
  let streamRequests = 0;
  const server = await startServer((res) => {
    streamRequests++;
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/a.ts" }))}\n\n`);
  }, "connection-1.json", "/ws");
  try {
    await handlers.session_start({}, { ...ctx, cwd: "/ws-other" });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(streamRequests, 0);
    const result = await tools.get_ide_context.execute();
    assert.match(result.content[0].text, /No IDE context available/);
  } finally {
    await handlers.session_shutdown();
    await server.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("matches any folder in a multi-root workspace", async () => {
  const workspacePath = ["/ws-a", "/ws-b"].join(path.delimiter);
  const server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws-b/multi.ts" }))}\n\n`);
  }, "connection-1.json", workspacePath);
  try {
    await handlers.session_start({}, { ...ctx, cwd: "/ws-b/src" });
    await waitFor(() => lastWidget() === "multi.ts");
    assert.equal(lastWidget(), "multi.ts");
  } finally {
    await handlers.session_shutdown();
    await server.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("prefers the more specific nested workspace over a newer parent workspace", async () => {
  const nested = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/packages/app/nested.ts" }))}\n\n`);
  }, "connection-1.json", "/ws/packages/app");
  const root = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/root.ts" }))}\n\n`);
  }, "connection-2.json", "/ws");
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(connectionDir, "connection-2.json"), later, later);
  try {
    await handlers.session_start({}, { ...ctx, cwd: "/ws/packages/app/src" });
    await waitFor(() => ["nested.ts", "root.ts"].includes(lastWidget()));
    assert.equal(lastWidget(), "nested.ts");
  } finally {
    await handlers.session_shutdown();
    await nested.stop();
    await root.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("skips a newer stale matching connection file and connects to an older live server", async () => {
  const live = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws/live.ts" }))}\n\n`);
  }, "connection-1.json", "/ws");
  const closed = await startServer(() => {}, "connection-2.json", "/ws");
  const deadPort = closed.port;
  await closed.stop();
  fs.writeFileSync(
    path.join(connectionDir, "connection-2.json"),
    JSON.stringify({ port: deadPort, workspacePath: "/ws", authToken: "t" }),
  );
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(connectionDir, "connection-2.json"), later, later);
  try {
    await handlers.session_start({}, { ...ctx, cwd: "/ws" });
    await waitFor(() => lastWidget() === "live.ts");
    assert.equal(lastWidget(), "live.ts");
  } finally {
    await handlers.session_shutdown();
    await live.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("ignores PI_COMPANION_PORT when PI_COMPANION_WORKSPACE_PATH mismatches cwd", async () => {
  let otherStreams = 0;
  const other = await startServer((res) => {
    otherStreams++;
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws-other/other.ts" }))}\n\n`);
  }, "connection-1.json", "/ws-other");
  const matching = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/ws-match/match.ts" }))}\n\n`);
  }, "connection-2.json", "/ws-match");

  const savedPort = process.env.PI_COMPANION_PORT;
  const savedWs = process.env.PI_COMPANION_WORKSPACE_PATH;
  const savedTerm = process.env.TERM_PROGRAM;
  const savedPath = process.env.PATH;

  process.env.PI_COMPANION_PORT = String(other.port);
  process.env.PI_COMPANION_WORKSPACE_PATH = "/ws-other";

  try {
    await handlers.session_start({}, { ...ctx, cwd: "/ws-match" });
    await waitFor(() => ["match.ts", "other.ts"].includes(lastWidget()));
    assert.equal(lastWidget(), "match.ts");
    assert.equal(otherStreams, 0);

    await handlers.session_shutdown();
    await matching.stop();

    process.env.TERM_PROGRAM = "vscode";
    process.env.PATH = "";
    notifications.length = 0;
    await handlers.session_start({}, { ...ctx, cwd: "/ws-unmatched" });
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(otherStreams, 0);
    assert.ok(!notifications.some((m) => m.includes("server not running")));
    const result = await tools.get_ide_context.execute();
    assert.match(result.content[0].text, /No IDE context available/);
  } finally {
    if (savedPort === undefined) delete process.env.PI_COMPANION_PORT;
    else process.env.PI_COMPANION_PORT = savedPort;
    if (savedWs === undefined) delete process.env.PI_COMPANION_WORKSPACE_PATH;
    else process.env.PI_COMPANION_WORKSPACE_PATH = savedWs;
    if (savedTerm === undefined) delete process.env.TERM_PROGRAM;
    else process.env.TERM_PROGRAM = savedTerm;
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;

    await handlers.session_shutdown();
    await matching.stop();
    await other.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});

test("matches workspace across a symlink", async () => {
  const realDir = path.join(tmp, "real-ws");
  const linkDir = path.join(tmp, "link-ws");
  fs.mkdirSync(realDir, { recursive: true });
  fs.symlinkSync(realDir, linkDir, "dir");

  const server = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: path.join(realDir, "sym.ts") }))}\n\n`);
  }, "connection-1.json", realDir);
  try {
    await handlers.session_start({}, { ...ctx, cwd: linkDir });
    await waitFor(() => lastWidget() === "sym.ts");
    assert.equal(lastWidget(), "sym.ts");
  } finally {
    await handlers.session_shutdown();
    await server.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
    fs.rmSync(linkDir, { recursive: true, force: true });
    fs.rmSync(realDir, { recursive: true, force: true });
  }
});

test("falls back to process.cwd() when ctx.cwd is omitted", async () => {
  const other = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: "/unrelated/other.ts" }))}\n\n`);
  }, "connection-1.json", path.join(tmp, "unrelated"));
  const matching = await startServer((res) => {
    res.write(`data: ${JSON.stringify(contextFor({ path: path.join(process.cwd(), "cwd.ts") }))}\n\n`);
  }, "connection-2.json", process.cwd());
  const later = new Date(Date.now() + 60_000);
  fs.utimesSync(path.join(connectionDir, "connection-1.json"), later, later);
  try {
    await handlers.session_start({}, { ui: ctx.ui });
    await waitFor(() => ["cwd.ts", "other.ts"].includes(lastWidget()));
    assert.equal(lastWidget(), "cwd.ts");
  } finally {
    await handlers.session_shutdown();
    await matching.stop();
    await other.stop();
    fs.rmSync(connectionDir, { recursive: true, force: true });
  }
});
