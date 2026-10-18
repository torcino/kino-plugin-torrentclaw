// node --test test/plugin.test.mjs
// Offline: a fake TorrentClaw and a stub of the `kino` object. Checks what the plugin hands to Torcino and how it asks TorrentClaw.
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { validateManifest } from "../sdk/contract.mjs";

const calls = [];
let config = {};
let respond = () => ({ streams: [] });
const tmdbCalls = [];
let tmdbImpl = async () => ({ results: [] });
globalThis.kino = {
  lang: "es",
  config: { get: (k) => config[k] },
  fetch: async (url) => { calls.push(url); const body = respond(url); return { ok: true, status: 200, json: () => body }; },
  storage: { get: () => null, set() {}, keys: () => [], remove() {} },
  tmdb: async (path, params) => { tmdbCalls.push({ path, params }); return tmdbImpl(path, params); }, meta: async () => null, rank: {},
  error: (code, message, opts = {}) => Object.assign(new Error(message), { code, ...opts }),
};
const plugin = await import("../plugin.js");

beforeEach(() => { calls.length = 0; tmdbCalls.length = 0; config = {}; respond = () => ({ streams: [] }); tmdbImpl = async () => ({ results: [] }); });

const hash = (n) => String(n).padStart(40, "a");
/** A TorrentClaw stream: `name` "🌐 <quality>", `title` "<score> · 👤 seeds / ✅ … / 🔊 <audio flags> / 💬 <subtitle flags> / 💾 size". */
const stream = (n, { q = "1080p", seeds = 50, size = "2.0 GB", sources, flag = "🇪🇸", subs = "", filename, score = 70 } = {}) => ({
  name: `🌐 ${q}`,
  title: `🔵 ${score}/100 · 👤 ${seeds}\n✅ TrueSpec Verified\n🎞️ x265\n` + (flag ? `🔊 aac · 5.1 · ${flag}\n` : "") + (subs ? `💬 ${subs}\n` : "") + `💾 ${size}\n🏷️ GRP`,
  infoHash: hash(n),
  ...(sources ? { sources } : {}),
  behaviorHints: { filename: filename ?? `Show.S01E01.${q}.mkv`, videoSize: 2e9 },
});

const manifest = JSON.parse(readFileSync(new URL("../kino-plugin.json", import.meta.url), "utf8"));

test("the manifest is valid for Kino, names Torcino and its release APK, and asks for no debrid", () => {
  const out = validateManifest(readFileSync(new URL("../kino-plugin.json", import.meta.url), "utf8"));
  assert.ok(!out.errors?.length, JSON.stringify(out.errors));
  assert.deepEqual(manifest.hosts, ["torrentclaw.com", "torrentio.strem.fun"]);
  assert.equal(manifest.externalResolver.package, "com.kino.torcino");
  assert.match(manifest.externalResolver.apk.url, /^https:\/\/github\.com\/torcino\/torcino\/releases\/download\/v[\d.]+\/torcino-[\d.]+-universal\.apk$/);
  assert.match(manifest.externalResolver.apk.sha256, /^[0-9a-f]{64}$/);
  assert.ok(!manifest.settings.some((s) => /debrid/i.test(s.key)));
});

test("TorrentClaw is asked with no options in the path: its streams for the title", async () => {
  respond = () => ({ streams: [stream(1, { filename: "Show.S01E01.1080p.mkv" })] });
  await plugin.resolve("ep:tt0903747:1:1");
  assert.equal(calls[0], "https://torrentclaw.com/api/stremio/stream/series/tt0903747:1:1.json");
});

test("an episode is only taken from a torrent that names it: a pack has no file index and would play the wrong file", async () => {
  respond = () => ({ streams: [
    stream(1, { seeds: 900, filename: "Game of Thrones S01-S08 BluRay" }),
    stream(2, { seeds: 5, filename: "Game.of.Thrones.S01E01.Winter.Is.Coming.1080p.mkv" }),
    stream(3, { seeds: 4, filename: "Game.of.Thrones.S01E10.1080p.mkv" }),
    stream(4, { seeds: 3, filename: "Game of Thrones 1x01 720p.avi" }),
  ] });
  const a = await plugin.resolve("ep:tt1:1:1");
  assert.match(a.external.ref, new RegExp("btih:" + hash(2)));
  assert.doesNotMatch(a.external.ref, /&so=/);
  assert.deepEqual(a.alternatives.map((x) => x.ref), ["torcino:" + hash(4) + ":-"]);
  respond = () => ({ streams: [stream(1, { filename: "Game of Thrones S01-S08 BluRay" })] });
  await assert.rejects(() => plugin.resolve("ep:tt1:1:1"), (e) => e.code === "not_found");
  respond = () => ({ streams: [stream(1, { filename: "Show.S01E11.mkv" }), stream(2, { filename: "Show.S11E01.mkv" })] });
  await assert.rejects(() => plugin.resolve("ep:tt1:1:1"), (e) => e.code === "not_found");
});

test("a pack is offered with the file index Torrentio gives for the same torrent; a pack it does not know stays out", async () => {
  const tc = [
    stream(1, { seeds: 900, filename: "Show S01-S08 BluRay" }),
    stream(2, { seeds: 500, filename: "Show Season 1 Complete" }),
    stream(3, { seeds: 5, filename: "Show.S01E01.1080p.mkv" }),
  ];
  respond = (url) => (url.startsWith("https://torrentio.strem.fun/")
    ? { streams: [{ infoHash: hash(1), fileIdx: 0, title: "x" }, { infoHash: hash(9), fileIdx: 3, title: "y" }, { infoHash: hash(3).toUpperCase(), title: "no index" }] }
    : { streams: tc });
  const a = await plugin.resolve("ep:tt1:1:1");
  assert.match(a.external.ref, new RegExp("btih:" + hash(1) + "&so=0&"));
  assert.deepEqual(a.alternatives.map((x) => x.ref), ["torcino:" + hash(3) + ":-"]);
  assert.ok(calls.some((u) => u === "https://torrentio.strem.fun/stream/series/tt1:1:1.json"));
});

test("if Torrentio is down the episode still resolves from the torrents that name it", async () => {
  const fetchBefore = globalThis.kino.fetch;
  globalThis.kino.fetch = async (url) => {
    if (url.startsWith("https://torrentio.strem.fun/")) throw new Error("down");
    return fetchBefore(url);
  };
  try {
    respond = () => ({ streams: [stream(1, { filename: "Show S01-S08 BluRay" }), stream(2, { filename: "Show.S01E01.mkv", seeds: 3 })] });
    const a = await plugin.resolve("ep:tt1:1:1");
    assert.match(a.external.ref, new RegExp("btih:" + hash(2)));
    assert.equal(a.alternatives, undefined);
  } finally {
    globalThis.kino.fetch = fetchBefore;
  }
});

test("a movie never asks Torrentio", async () => {
  respond = () => ({ streams: [stream(1)] });
  await plugin.resolve("torcino:" + hash(1) + ":-");
  assert.equal(calls.length, 0);
});

test("subtitle flags are not audio: Spanish subtitles on an English release do not make it Spanish", async () => {
  config = { language: "es" };
  respond = () => ({ streams: [stream(1, { flag: "🇺🇸", subs: "🇪🇸🇫🇷", filename: "Show.S01E01.mkv" })] });
  await assert.rejects(() => plugin.resolve("ep:tt1:1:1"), (e) => e.code === "not_found");
  respond = () => ({ streams: [stream(1, { flag: "🇺🇸", subs: "🇪🇸", filename: "Show.S01E01.mkv" }), stream(2, { flag: "🇩🇪🇺🇸🇪🇸", filename: "Show.S01E01.mkv" })] });
  const a = await plugin.resolve("ep:tt1:1:1");
  assert.match(a.external.ref, new RegExp("btih:" + hash(2)));
  assert.equal(a.alternatives, undefined);
});

test("Spanish audio comes first, even with fewer seeders; the flag shows in the label", async () => {
  respond = () => ({ streams: [stream(1, { seeds: 500, flag: "🇬🇧" }), stream(2, { seeds: 5 })] });
  const a = await plugin.resolve("ep:tt1:1:1");
  assert.match(a.external.ref, new RegExp("btih:" + hash(2)));
  assert.match(a.label, /ES/);
  assert.deepEqual(a.alternatives.map((x) => x.ref), ["torcino:" + hash(1) + ":-"]);
});

test("'Solo español' leaves out what has no Spanish audio", async () => {
  config = { language: "es" };
  respond = () => ({ streams: [stream(1, { seeds: 500, flag: "🇬🇧" }), stream(2, { seeds: 5 })] });
  const a = await plugin.resolve("ep:tt1:1:1");
  assert.match(a.external.ref, new RegExp("btih:" + hash(2)));
  assert.equal(a.alternatives, undefined);
  respond = () => ({ streams: [stream(1, { flag: "🇬🇧" })] });
  await assert.rejects(() => plugin.resolve("ep:tt1:1:1"), (e) => e.code === "not_found");
});

test("by default Spanish and English come, other languages do not; 'Todos' brings everything", async () => {
  respond = () => ({ streams: [stream(1, { seeds: 500, flag: "🇬🇧" }), stream(2, { seeds: 5 }), stream(3, { seeds: 900, flag: "🇫🇷" }), stream(4, { seeds: 1, flag: "" })] });
  const a = await plugin.resolve("ep:tt1:1:1");
  assert.match(a.external.ref, new RegExp("btih:" + hash(2)));
  assert.deepEqual(a.alternatives.map((x) => x.ref), ["torcino:" + hash(1) + ":-", "torcino:" + hash(4) + ":-"]);
  config = { language: "all" };
  assert.equal((await plugin.resolve("ep:tt1:1:1")).alternatives.length, 3);
});

test("Latin American flags and 'latino' in the title count as Spanish", async () => {
  config = { language: "es" };
  const latino = { ...stream(3, { flag: "🇲🇽" }) };
  const byText = stream(4, { flag: "", filename: "Show.S01E01.Latino.1080p.mkv" });
  respond = () => ({ streams: [latino, byText] });
  const a = await plugin.resolve("ep:tt1:1:1");
  assert.equal(a.alternatives.length, 1);
});

test("for Torcino: most seeders within 1080p and 8 GB, not the biggest 4K", async () => {
  respond = () => ({ streams: [
    stream(1, { q: "4k", seeds: 900, size: "55 GB" }),
    stream(2, { q: "1080p", seeds: 40, size: "2.5 GB" }),
    stream(3, { q: "1080p", seeds: 300, size: "1.4 GB" }),
    stream(4, { q: "720p", seeds: 100, size: "0.9 GB" }),
    stream(5, { q: "1080p", seeds: 700, size: "30 GB" }),
  ] });
  const a = await plugin.resolve("ep:tt1:1:1");
  assert.match(a.external.ref, new RegExp("btih:" + hash(3)));
  assert.equal(a.external.resolver, "com.kino.torcino");
  assert.deepEqual(a.alternatives.map((x) => x.ref), ["torcino:" + hash(4) + ":-", "torcino:" + hash(2) + ":-"]);
});

test("the limits come from the settings", async () => {
  config = { torcinoMaxQuality: "4k", torcinoMaxSize: "0" };
  respond = () => ({ streams: [stream(1, { q: "4k", seeds: 900, size: "55 GB" }), stream(2, { seeds: 10 })] });
  assert.match((await plugin.resolve("ep:tt1:1:1")).external.ref, new RegExp("btih:" + hash(1)));
});

test("what Torcino gets follows the setting: most seeders, best picture or lightest", async () => {
  respond = () => ({ streams: [
    stream(1, { q: "720p", seeds: 300, size: "1.8 GB" }),
    stream(2, { q: "1080p", seeds: 40, size: "2.5 GB" }),
    stream(3, { q: "1080p", seeds: 10, size: "0.9 GB" }),
  ] });
  const first = async () => (await plugin.resolve("ep:tt1:1:1")).external.ref.match(/btih:(a+\d)/)[1];
  assert.equal(await first(), "a".repeat(39) + "1");
  config = { torcinoPick: "quality" };
  assert.equal(await first(), "a".repeat(39) + "2");
  config = { torcinoPick: "size" };
  assert.equal(await first(), "a".repeat(39) + "3");
});

test("with 'Mejor calidad' the better scored of two equal pictures wins", async () => {
  config = { torcinoPick: "quality" };
  respond = () => ({ streams: [stream(1, { q: "1080p", seeds: 10, score: 40 }), stream(2, { q: "1080p", seeds: 10, score: 90 })] });
  assert.match((await plugin.resolve("ep:tt1:1:1")).external.ref, new RegExp("btih:" + hash(2)));
});

test("when nothing fits the limits the smallest torrent is offered, not an error", async () => {
  respond = () => ({ streams: [stream(1, { q: "4k", size: "60 GB" }), stream(2, { q: "4k", size: "20 GB" })] });
  assert.match((await plugin.resolve("ep:tt1:1:1")).external.ref, new RegExp("btih:" + hash(2)));
});

test("no file index is ever sent: the magnet has no so=", async () => {
  respond = () => ({ streams: [stream(1, { seeds: 99 })] });
  assert.doesNotMatch((await plugin.resolve("ep:tt1:1:1")).external.ref, /&so=/);
});

test("trackers come from the stream's sources, a dead default is not used, and the ref stays under 2048", async () => {
  const sources = ["dht:" + hash(1), ...Array.from({ length: 40 }, (_, i) => "tracker:udp://t" + i + ".example.org:6969/announce")];
  respond = () => ({ streams: [stream(1, { sources })] });
  const ref = (await plugin.resolve("ep:tt1:1:1")).external.ref;
  assert.match(ref, /t0\.example\.org/);
  assert.ok(ref.length <= 1900, "ref is " + ref.length);
  respond = () => ({ streams: [stream(1)] });
  assert.doesNotMatch((await plugin.resolve("ep:tt1:1:1")).external.ref, /rarbg/);
});

test("a copy from the menu (torcino:<hash>:<idx>) becomes a magnet for Torcino", async () => {
  const a = await plugin.resolve("torcino:" + hash(9) + ":3");
  assert.match(a.external.ref, new RegExp("^magnet:\\?xt=urn:btih:" + hash(9) + "&so=3&"));
  const b = await plugin.resolve("torcino:" + hash(9) + ":-");
  assert.doesNotMatch(b.external.ref, /&so=/);
  await assert.rejects(() => plugin.resolve("torcino:nothex:0"), /invalid torcino ref/);
});

test("no streams at all is a not_found with a readable message", async () => {
  respond = () => ({ streams: [] });
  await assert.rejects(() => plugin.resolve("ep:tt1:1:1"), (e) => e.code === "not_found" && e.userMessage === "No se encontraron fuentes para este título.");
});

// ---- home and browse ----

const GENRES = ["peliculas", "series", "anime", "infantil", "documentales", "deportes", "noticias", "musica", "entretenimiento", "otros"];
const titles = (n, withPoster = true) => Array.from({ length: n }, (_, i) => ({ id: 1000 + i, title: "T" + i, name: "T" + i, release_date: "2024-01-01", ...(withPoster ? { poster_path: "/p" + i + ".jpg" } : {}) }));

test("home has many rows, each with a genre Kino knows, a ref to browse and at most 20 titles", async () => {
  tmdbImpl = async () => ({ results: titles(40), page: 1, total_pages: 5 });
  const rows = await plugin.home();
  assert.ok(rows.length >= 10 && rows.length <= 20, "rows: " + rows.length);
  assert.equal(new Set(rows.map((r) => r.id)).size, rows.length);
  for (const r of rows) {
    assert.ok(GENRES.includes(r.genre), r.id + " genre " + r.genre);
    assert.ok(r.ref && r.title && r.items.length > 0 && r.items.length <= 20, r.id);
    assert.ok(r.items.every((i) => i.poster && i.ref && i.kind));
  }
  assert.ok(rows.some((r) => r.genre === "series") && rows.some((r) => r.genre === "infantil") && rows.some((r) => r.genre === "documentales"));
  assert.ok(tmdbCalls.length <= 20, "one TMDB call per row, within Kino's 20 per 10 s: " + tmdbCalls.length);
});

test("every title carries its genres, so the Home can file it in a row per genre (not only 'Películas' and 'Series')", async () => {
  tmdbImpl = async () => ({ results: [{ id: 1, title: "A", poster_path: "/a.jpg", genre_ids: [28, 878, 12, 99999], release_date: "2024-01-01" }, { id: 2, title: "B", poster_path: "/b.jpg", genre_ids: [10759, 10765, 18] }, { id: 3, title: "C", poster_path: "/c.jpg" }] });
  const items = (await plugin.home())[0].items;
  assert.deepEqual(items[0].genres, ["Acción", "Ciencia ficción", "Aventura"]);
  assert.deepEqual(items[1].genres, ["Acción", "Ciencia ficción", "Drama"]);
  assert.equal(items[2].genres, undefined);
  assert.ok((await plugin.browse("list:movie:top_rated", null)).items[0].genres.length > 0);
});

test("the genre rows are discover lists with some votes behind them", async () => {
  tmdbImpl = async () => ({ results: titles(5) });
  await plugin.home();
  const action = tmdbCalls.find((c) => c.params?.with_genres === 28);
  assert.equal(action.path, "/discover/movie");
  assert.equal(action.params["vote_count.gte"], 200);
});

test("a row that fails or has no posters is left out, the others are still shown", async () => {
  tmdbImpl = async (path) => {
    if (path === "/movie/upcoming") throw new Error("boom");
    if (path === "/movie/top_rated") return { results: titles(5, false) };
    return { results: titles(5) };
  };
  const rows = await plugin.home();
  assert.ok(!rows.some((r) => r.id === "upcoming" || r.id === "top-movies"));
  assert.ok(rows.length >= 10);
});

test("when no row can be loaded the person gets a readable error", async () => {
  tmdbImpl = async () => { throw new Error("down"); };
  await assert.rejects(() => plugin.home(), (e) => e.code === "unavailable" && e.userMessage === "El servicio no está disponible en este momento.");
});

test("rows are named in the person's language", async () => {
  tmdbImpl = async () => ({ results: titles(3) });
  globalThis.kino.lang = "en";
  try { assert.equal((await plugin.home())[0].title, "Trending movies"); } finally { globalThis.kino.lang = "es"; }
});

test("every home row's ref opens its own list in Ver más, page after page", async () => {
  tmdbImpl = async (path, params) => ({ results: titles(30), page: params.page, total_pages: 3 });
  const rows = await plugin.home();
  for (const row of rows) {
    tmdbCalls.length = 0;
    const first = await plugin.browse(row.ref, null);
    assert.ok(first.items.length > 0, row.ref);
    assert.equal(first.next, "2", row.ref);
    assert.equal(tmdbCalls[0].path, HOME_PATHS[row.id], row.ref + " -> " + tmdbCalls[0].path);
    const last = await plugin.browse(row.ref, "3");
    assert.equal(last.next, undefined);
  }
  assert.deepEqual(await plugin.browse("nonsense", null), { items: [] });
  assert.deepEqual(await plugin.browse("list:movie:../account", null), { items: [] });
});

const HOME_PATHS = {
  "trending-movies": "/trending/movie/week", "now-playing": "/movie/now_playing", upcoming: "/movie/upcoming", "top-movies": "/movie/top_rated",
  "trending-series": "/trending/tv/week", "on-the-air": "/tv/on_the_air", "top-series": "/tv/top_rated",
  "g-action": "/discover/movie", "g-comedy": "/discover/movie", "g-scifi": "/discover/movie", "g-horror": "/discover/movie",
  "g-drama": "/discover/movie", kids: "/discover/movie", docs: "/discover/movie", anime: "/discover/tv",
};
