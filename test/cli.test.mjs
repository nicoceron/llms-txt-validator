// End to end: the built CLI, run as a user runs it, against a real local site and real files.
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const run = (...args) =>
  new Promise((resolve) => execFile(process.execPath, [cli, ...args], (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));

const good = `# Example

> Example makes widgets for teams.

Some optional notes.

## Docs

- [Quick start](/ok): install and first steps
- [No HEAD here](/get-only)

\`\`\`
- [Not a link](/gone)
\`\`\`

## Optional

- [Blog](/ok?page=blog)
`;

// Each site is one server; a route is [status, content type, body].
const text = "text/plain; charset=utf-8";
const sites = {
  valid: { "/llms.txt": [200, text, good], "/llms-full.txt": [200, text, "# Example\n\nEverything."] },
  broken: { "/llms.txt": [200, text, good.replace("(/ok)", "(/gone)")], "/llms-full.txt": [200, text, "No title."] },
  silent: { "/llms.txt": [200, text, good.replace("(/ok)", "(/hangs)")] },
  catchAll: { "/llms.txt": [200, "text/html", "<!DOCTYPE html>\n<html><body>Home</body></html>"] },
  missing: {},
};
const servers = [];
const origin = {};
let dir;

before(async () => {
  dir = await mkdtemp(join(tmpdir(), "llms-txt-validator-"));
  for (const [name, routes] of Object.entries(sites)) {
    const server = createServer((request, response) => {
      const path = request.url.split("?")[0];
      if (path === "/hangs") return;
      let [status, type, body] = routes[path] ?? [404, text, "Not found"];
      if (path === "/ok" || path === "/get-only") [status, type, body] = [200, text, "ok"];
      if (path === "/get-only" && request.method === "HEAD") status = 405;
      response.writeHead(status, { "content-type": type }).end(body);
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push(server);
    origin[name] = `http://127.0.0.1:${server.address().port}`;
  }
});

after(async () => {
  for (const server of servers) {
    server.closeAllConnections?.();
    server.close();
  }
  await rm(dir, { recursive: true });
});

const report = async (...args) => {
  const { code, stdout } = await run(...args, "--json");
  const json = JSON.parse(stdout);
  return { code, json, ids: json.findings.map((f) => f.id) };
};
const file = async (name, content) => {
  const path = join(dir, name);
  await writeFile(path, content);
  return path;
};

test("a valid site passes, with every link outside code fences checked", async () => {
  const { code, json, ids } = await report(origin.valid);
  assert.equal(code, 0);
  assert.equal(json.valid, true);
  assert.deepEqual(ids, ["llms.links-ok", "llms.valid", "llms-full.ok"]);
  assert.deepEqual(json.links.map((l) => [l.url.replace(origin.valid, ""), l.status]), [["/ok", 200], ["/get-only", 200], ["/ok?page=blog", 200]]);
});

test("the readable report names the file, the format and the links", async () => {
  const { code, stdout } = await run(origin.valid);
  assert.equal(code, 0);
  assert.match(stdout, /llms\.txt \(HTTP 200, text\/plain; charset=utf-8\)/);
  assert.match(stdout, /✓ pass llms\.txt\s+All 3 checked links answer\./);
  assert.match(stdout, /Valid llmstxt\.org format: "Example", 2 sections, 3 links\./);
});

test("--max-links and --no-links limit the link check", async () => {
  const limited = await report(origin.valid, "--max-links", "1");
  assert.equal(limited.json.links.length, 1);
  assert.equal(limited.json.unchecked, 2);
  assert.ok(limited.ids.includes("llms.unchecked"));
  const none = await report(origin.broken, "--no-links");
  assert.equal(none.code, 0);
  assert.deepEqual(none.json.links, []);
});

test("a broken link fails; one that doesn't answer in time doesn't", async () => {
  const broken = await report(origin.broken);
  assert.equal(broken.code, 1);
  assert.match(broken.json.findings.find((f) => f.id === "llms.broken").message, /1 of 3 links are broken: \S+\/gone \(404\)/);
  assert.ok(broken.ids.includes("llms-full.no-h1"));
  const silent = await report(origin.silent, "--timeout", "1000");
  assert.equal(silent.code, 0);
  assert.ok(silent.ids.includes("llms.silent"));
  assert.ok(silent.ids.includes("llms-full.missing"));
});

test("a site without llms.txt, or with a web page in its place, fails", async () => {
  const missing = await report(origin.missing);
  assert.equal(missing.code, 1);
  assert.ok(missing.ids.includes("llms.missing"));
  const page = await report(origin.catchAll);
  assert.equal(page.code, 1);
  assert.ok(page.ids.includes("llms.html"));
});

test("a local file is checked for format only", async () => {
  const ok = await report(await file("ok.txt", `${good}\n### Deeper\n`));
  assert.equal(ok.code, 0);
  assert.deepEqual(ok.ids, ["llms.other-headings", "llms.valid"]);
  assert.deepEqual(ok.json.file.sections.map((s) => s.title), ["Docs", "Optional"]);
  assert.equal(ok.json.file.summary, "Example makes widgets for teams.");

  const untitled = await report(await file("untitled.txt", "> summary\n\n## Docs\n\n- [A](https://a.example/)\n"));
  assert.equal(untitled.code, 1);
  assert.ok(untitled.ids.includes("llms.no-h1"));

  const messy = await report(await file("messy.txt", "Intro\n\n# One\n\n## Docs\n\n- plain text item\n- [A](https://a.example/)\n\n# Two\n"));
  assert.equal(messy.code, 1);
  assert.deepEqual(messy.ids, ["llms.late-h1", "llms.many-h1", "llms.no-summary", "llms.bad-items"]);
  assert.match(messy.json.findings.at(-1).message, /plain text item/);
});

test("help exits 0; no target or an unreadable file exits 2", async () => {
  const help = await run("--help");
  assert.equal(help.code, 0);
  assert.match(help.stdout, /^Usage: llms-txt-validator/);
  assert.equal((await run()).code, 2);
  const unreadable = await run(join(dir, "nope.txt"));
  assert.equal(unreadable.code, 2);
  assert.match(unreadable.stderr, /ENOENT/);
});
