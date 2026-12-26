import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("../kino-plugin.json", import.meta.url), "utf8"));

function response(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() { return body; },
    async text() { return typeof body === "string" ? body : JSON.stringify(body); },
  };
}

function installKino(routes, config = {}) {
  const calls = [];
  globalThis.kino = {
    config: { get: (k) => (k in config ? config[k] : true) },
    tmdb: async (path) => {
      if (routes.tmdb && routes.tmdb[path]) return routes.tmdb[path];
      if (path.includes("/search/tv")) return { results: [{ id: 84958 }] };
      if (path.includes("/external_ids")) return { imdb_id: "tt9140554" };
      return {};
    },
    async fetch(url) {
      calls.push(url);
      if (url.includes("theintrodb.org")) {
        const r = routes.theintrodb;
        return r ? response(r.status ?? 200, r.body) : response(404, {});
      }
      if (url.includes("introhater.com")) {
        const r = routes.introhater;
        return r ? response(r.status ?? 200, r.body) : response(404, []);
      }
      if (url.includes("aniskip.com")) {
        const r = routes.aniskip;
        return r ? response(r.status ?? 200, r.body) : response(404, {});
      }
      if (url.includes("anilist.co")) {
        const r = routes.anilist;
        return r ? response(r.status ?? 200, r.body) : response(404, {});
      }
      return response(404, {});
    },
  };
  // silence logs
  const orig = console.log;
  console.log = () => {};
  return { calls, restore: () => { console.log = orig; } };
}

test.afterEach(() => {
  delete globalThis.kino;
});

test("manifest declares segments + playerPanelTab and includes introhater host", () => {
  assert.equal(manifest.apiVersion, 14);
  assert.ok(manifest.capabilities.includes("segments"));
  assert.ok(manifest.capabilities.includes("playerPanelTab"));
  assert.ok(manifest.hosts.includes("introhater.com"));
  assert.ok(manifest.hosts.includes("api.theintrodb.org"));
  assert.equal(manifest.panel.contributes, true);
});

test("segments groups intro+recap and credits+preview from TheIntroDB", async () => {
  const { restore } = installKino({
    theintrodb: { status: 200, body: {
      intro: [{ start_ms: null, end_ms: 23000 }],
      recap: [{ start_ms: 25000, end_ms: 134000 }],
      credits: [{ start_ms: 5800000, end_ms: 6370000 }],
      preview: [{ start_ms: 6400000, end_ms: 6430000 }],
    } },
    introhater: { status: 404, body: [] },
  });
  const { segments } = await import("../plugin.js");
  const res = await segments({ kind: "movie", durationMs: 7200000, ids: { imdb: "tt0111161" } });
  restore();
  // intro + recap merged
  assert.ok(res.some((s) => s.type === "intro" && s.startMs === 0 && s.endMs === 134000));
  // preview trailing merged into credits if contiguous; here separate entries
  assert.ok(res.some((s) => s.type === "credits"));
});

test("segments filters no-segment sentinels", async () => {
  const { restore } = installKino({
    theintrodb: { status: 200, body: {
      intro: [{ start_ms: null, end_ms: 0 }],
      recap: [{ start_ms: null, end_ms: null }],
      credits: [{ start_ms: 0, end_ms: null }],
    } },
    introhater: { status: 404, body: [] },
  });
  const { segments } = await import("../plugin.js");
  const res = await segments({ kind: "movie", durationMs: 7200000, ids: { imdb: "tt0111161" } });
  restore();
  assert.deepEqual(res, []);
});

test("IntroHater segments are mapped and merged", async () => {
  const { restore } = installKino({
    theintrodb: { status: 404, body: {} },
    introhater: { status: 200, body: [
      { start: 0, end: 92, label: "Intro" },
      { start: 92, end: 120, label: "Recap" },
      { start: 3434, end: 3500, label: "Outro" },
    ] },
  });
  const { segments } = await import("../plugin.js");
  const res = await segments({ kind: "episode", season: 1, episode: 1, durationMs: 3600000, ids: { imdb: "tt0903747" } });
  restore();
  assert.ok(res.some((s) => s.type === "intro" && s.startMs === 0 && s.endMs === 120000));
  assert.ok(res.some((s) => s.type === "credits" && s.startMs === 3434000));
});

test("segments resolves ids by title when missing", async () => {
  const { restore } = installKino({
    theintrodb: { status: 200, body: { credits: [{ start_ms: 3069166, end_ms: null }] } },
    introhater: { status: 404, body: [] },
    tmdb: { "/search/tv?query=Loki": { results: [{ id: 84958 }] } },
  });
  // override tmdb mock to handle any search path
  globalThis.kino.tmdb = async (path) => {
    if (path.includes("/search/tv")) return { results: [{ id: 84958 }] };
    if (path.includes("/external_ids")) return { imdb_id: "tt9140554" };
    return {};
  };
  const { segments } = await import("../plugin.js");
  const res = await segments({ kind: "episode", season: 1, episode: 2, title: "Loki", ids: {}, durationMs: 3195494 });
  restore();
  assert.ok(res.some((s) => s.type === "credits"));
});

test("panel returns a summary and elements", async () => {
  const { restore } = installKino({
    theintrodb: { status: 200, body: { intro: [{ start_ms: null, end_ms: 119000 }], credits: [{ start_ms: 8146833, end_ms: null }] } },
    introhater: { status: 404, body: [] },
  });
  const { panel } = await import("../plugin.js");
  const p = await panel({ kind: "movie", title: "Demo", ids: { tmdb: 550 }, durationMs: 5400000 });
  restore();
  assert.equal(p.presentation, "panel");
  assert.ok(Array.isArray(p.elements));
  assert.ok(p.elements.some((e) => e.title === "Resumen"));
  assert.ok(p.elements.some((e) => String(e.text || "").includes("Intro encontrada")));
});
