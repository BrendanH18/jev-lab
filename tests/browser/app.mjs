import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import { createInterface } from "node:readline";
import zlib from "node:zlib";

// The path of a request as files are named: scripts and styles are served under /v/<asset version>/.
export const servedPath = (url) => new URL(url).pathname.replace(/^\/v\/[0-9a-f]+(?=\/)/, "");

// Build one fake model answer per question. `picks` overrides the Choice option a question id answers with
// (the first option otherwise), `score` is the Score level and `noul` the Noul probability. Specs pass the
// defaults their flow expects and adjust the returned answers for the rows they test.
export function fakeAnswers(questions, { picks = {}, score = 0, noul = 0.9 } = {}) {
  const answers = {};
  for (const [id, q] of Object.entries(questions)) {
    if (q.type === "choice") {
      const choice = picks[id] || Object.keys(q.criteria)[0];
      answers[id] = { type: "choice", choice, probabilities: { [choice]: 1 }, confidence: 1 };
    } else if (q.type === "score") {
      answers[id] = {
        type: "score",
        score,
        probabilities: { [score]: 1 },
        legend: Object.fromEntries(q.criteria.entries()),
        confidence: 1,
      };
    } else if (q.type === "box") {
      answers[id] = { type: "box", box: { left: 0.1, right: 0.8, top: 0.2, bottom: 0.7 }, confidence: 1 };
    } else answers[id] = { type: "noul", noul };
  }
  return answers;
}

// Start the real Jev Lab server with temporary data and a loopback model stub. `respond(request, { headers, parts })`
// answers each model call with [status, body]. `models` are the names the stub's GET /v1/models lists, such as an
// alias a spec picks in the Model menu. `budgetUsd` replaces the server's default session budget, so a spec can reach
// a spend preview above the budget left with a few rows.
export async function startBrowserApp(respond, { models = ["jev-1.14.0"], budgetUsd } = {}) {
  const stub = http.createServer(async (req, res) => {
    const send = (status, body) => {
      res.writeHead(status, { "Content-Type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && req.url.endsWith("/v1/models")) {
      return send(200, {
        models: models.map((name) => ({ name, description: "stub", release_date: "2026-10-14" })),
      });
    }
    if (req.method !== "POST" || !req.url.endsWith("/v1/systemone")) return send(404, { detail: { message: "stub" } });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let raw = Buffer.concat(chunks);
    if (req.headers["content-encoding"] === "zstd") raw = zlib.zstdDecompressSync(raw); // the SDK on Python 3.14
    const contentType = req.headers["content-type"];
    const parts = {}; // a multipart request's file parts by name, such as a picture's bytes
    if (contentType?.startsWith("multipart/form-data")) {
      const form = await new Response(raw, { headers: { "Content-Type": contentType } }).formData();
      for (const [name, part] of form) {
        if (name !== "request" && typeof part !== "string")
          parts[name] = { type: part.type, bytes: Buffer.from(await part.arrayBuffer()) };
      }
      const request = form.get("request");
      raw = typeof request === "string" ? request : await request.text();
    }
    send(...respond(JSON.parse(raw), { headers: req.headers, parts }));
  });
  stub.listen(0, "127.0.0.1");
  await once(stub, "listening");

  // Use the installed locked environment and keep SDK calls off any configured proxy.
  const noProxy = ["127.0.0.1", "localhost", process.env.NO_PROXY].filter(Boolean).join(",");
  const stubUrl = `http://127.0.0.1:${stub.address().port}`;
  const args = [stubUrl, ...(budgetUsd === undefined ? [] : [String(budgetUsd)])];
  const app = spawn("uv", ["run", "--offline", "--locked", "python", "tests/browser/serve.py", ...args], {
    stdio: ["ignore", "pipe", "inherit"],
    env: { ...process.env, NO_PROXY: noProxy, no_proxy: noProxy },
  });
  const failed = new Promise((_, reject) => {
    app.once("error", reject);
    app.once("exit", (code) => reject(new Error(`tests/browser/serve.py exited (${code}) before it started`)));
  });
  const close = async () => {
    if (app.pid && app.exitCode === null && app.signalCode === null) {
      const exited = once(app, "exit");
      app.kill();
      await exited; // serve.py deletes its temporary directory on the way out
    }
    stub.close();
  };
  try {
    const [line] = await Promise.race([once(createInterface({ input: app.stdout }), "line"), failed]);
    const { port, workbench_dir: workbenchDir } = JSON.parse(line);
    return { base: `http://127.0.0.1:${port}`, close, stubUrl, workbenchDir };
  } catch (error) {
    await close();
    throw error;
  }
}
