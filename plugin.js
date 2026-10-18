// @ts-check
// Kino plugin: TorrentClaw — movies and series from torrent sources, through the TorrentClaw Stremio addon (30+ sources, each
// result scored). TorrentClaw answers with torrents (infoHash), so every answer is a magnet link handed to the Torcino app
// (com.kino.torcino, https://github.com/torcino/torcino), which plays the torrent while it downloads.
//
// Declared host: torrentclaw.com (every API call goes there). The TMDB catalog (home/search/browse) goes through
// kino.tmdb, which needs no host.

// kino.meta and kino.tmdb exist from Kino 0.9.53; apiVersion 11 needs 0.9.66, so both are always there. The guards are
// here for the SDK validator.
if (typeof kino.meta !== "function") throw kino.error("unavailable", "kino.meta not available");
if (typeof kino.tmdb !== "function") throw kino.error("unavailable", "kino.tmdb not available");

const TORRENTCLAW = "https://torrentclaw.com/api/stremio";
// Only to learn which file of a pack is an episode: TorrentClaw never says, Torrentio does for the torrents both know
const TORRENTIO = "https://torrentio.strem.fun";
const TMDB_IMG = "https://image.tmdb.org/t/p/";
const DAY_MS = 24 * 60 * 60 * 1000;

// Used when TorrentClaw gives a stream no trackers (the DHT does most of the work anyway).
const DEFAULT_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://tracker.torrent.eu.org:451/announce",
  "udp://explodie.org:6969/announce",
  "udp://open.stealth.si:80/announce",
];

// A Kino `external.ref` is at most 2048 characters; leave room.
const MAX_MAGNET_CHARS = 1900;
const MAX_TORCINO_COPIES = 4;

// ---- i18n ----

const STRINGS = {
  es: {
    unavailable: "El servicio no está disponible en este momento.",
    noStreams: "No se encontraron fuentes para este título.",
    noMeta: "No se encontró información de este título.",
    trendingMovies: "Películas populares",
    trendingSeries: "Series populares",
    nowPlaying: "En cines ahora",
    upcoming: "Próximos estrenos",
    topMovies: "Películas mejor valoradas",
    onTheAir: "Series en emisión",
    topSeries: "Series mejor valoradas",
    kids: "Para los niños",
    docs: "Documentales",
    anime: "Anime",
    gAction: "Acción",
    gComedy: "Comedia",
    gSciFi: "Ciencia ficción",
    gHorror: "Terror",
    gDrama: "Drama",
    cacheCleared: "Caché de IDs vaciada.",
    torcino: "Torcino",
  },
  en: {
    unavailable: "The service is not available right now.",
    noStreams: "No streams found for this title.",
    noMeta: "No metadata found for this title.",
    trendingMovies: "Trending movies",
    trendingSeries: "Trending series",
    nowPlaying: "In theaters now",
    upcoming: "Coming soon",
    topMovies: "Top rated movies",
    onTheAir: "Series on the air",
    topSeries: "Top rated series",
    kids: "For kids",
    docs: "Documentaries",
    anime: "Anime",
    gAction: "Action",
    gComedy: "Comedy",
    gSciFi: "Science fiction",
    gHorror: "Horror",
    gDrama: "Drama",
    cacheCleared: "ID cache cleared.",
    torcino: "Torcino",
  },
};

function t(key) {
  const lang = String(kino.lang || "es").startsWith("en") ? "en" : "es";
  return (STRINGS[lang] || STRINGS.es)[key] || key;
}

// ---- TorrentClaw API ----

// type: "movie" | "series"; id: "tt1234567" or "tt1234567:1:5" (an episode)
async function fetchStreams(type, id) {
  const url = `${TORRENTCLAW}/stream/${type}/${id}.json`;
  const r = await kino.fetch(url, { timeoutMs: 30000 });
  if (!r.ok) {
    throw kino.error("unavailable", `TorrentClaw answered ${r.status} for ${type}/${id}`, { userMessage: t("unavailable") });
  }
  let body;
  try {
    body = r.json();
  } catch {
    throw kino.error("unavailable", "TorrentClaw returned invalid JSON", { userMessage: t("unavailable") });
  }
  return Array.isArray(body?.streams) ? body.streams : [];
}

/** Pixels of height for a quality word ("4k", "1080p", "BDRip"…): 0 when it says none. */
function resolutionOf(text) {
  const s = String(text || "").toLowerCase();
  if (/\b(4k|2160p?|uhd)\b/.test(s)) return 2160;
  if (/\b1440p?\b/.test(s)) return 1440;
  if (/\b1080p?\b/.test(s)) return 1080;
  if (/\b720p?\b/.test(s)) return 720;
  if (/\b(480p?|dvdrip|dvd)\b/.test(s)) return 480;
  if (/\b360p?\b/.test(s)) return 360;
  return 0;
}

function sizeToGb(value, unit) {
  const n = Number(value);
  if (!(n >= 0)) return null;
  const u = String(unit || "").toUpperCase();
  if (u === "TB") return n * 1024;
  if (u === "GB") return n;
  if (u === "MB") return n / 1024;
  return null;
}

/** Regional-indicator pairs are flags: 🇪🇸 is "ES". */
function flagsOf(text) {
  const out = [];
  for (const m of String(text || "").matchAll(/([\u{1F1E6}-\u{1F1FF}])([\u{1F1E6}-\u{1F1FF}])/gu)) {
    out.push(String.fromCharCode(m[1].codePointAt(0) - 0x1F1E6 + 65, m[2].codePointAt(0) - 0x1F1E6 + 65));
  }
  return out;
}

const ENGLISH_FLAGS = new Set(["GB", "US", "AU", "CA", "IE", "NZ"]);
const SPANISH_FLAGS = new Set(["ES", "MX", "AR", "CO", "CL", "PE", "VE", "UY", "EC", "BO", "PY", "CR", "PA", "DO", "GT", "HN", "SV", "NI", "CU", "PR"]);

/**
 * One TorrentClaw stream as the fields this plugin uses. `name` is "🌐 1080p · Bluray"; `title` is lines like
 * "🔵 65/100 · 👤 878", "🔊 aac · 5.1 · 🇺🇸" (audio languages; 🗣️ when the audio is only guessed from the name),
 * "💬 🇺🇸🇪🇸" (subtitles: not audio), "💾 1.9 GB", "🏷️ YIFY". `behaviorHints.filename` is the torrent's file or pack name.
 */
function parseStream(s) {
  const quality = String(s.name || "").replace(/🌐/g, "").trim();
  const text = String(s.title || s.description || "");
  const lines = text.split("\n");
  const line = (emoji) => lines.find((l) => l.includes(emoji)) || "";

  const score = Number(/(\d+)\/100/.exec(lines[0] || "")?.[1] ?? 0);
  const seeds = Number(/👤\s*(\d+)/.exec(text)?.[1] ?? 0);
  const sizeMatch = /💾\s*([\d.]+)\s*(TB|GB|MB)/i.exec(text);
  const videoSize = Number(s.behaviorHints?.videoSize);
  const sizeGb = sizeMatch ? sizeToGb(sizeMatch[1], sizeMatch[2]) : videoSize > 0 ? videoSize / 1e9 : null;
  const sizeLabel = sizeMatch ? sizeMatch[1] + " " + sizeMatch[2].toUpperCase() : sizeGb != null ? sizeGb.toFixed(1) + " GB" : "";

  const infoHash = typeof s.infoHash === "string" && /^[0-9a-fA-F]{40}$/.test(s.infoHash) ? s.infoHash.toLowerCase() : null;
  const filename = typeof s.behaviorHints?.filename === "string" ? s.behaviorHints.filename : null;
  const trackers = (Array.isArray(s.sources) ? s.sources : [])
    .filter((x) => typeof x === "string" && x.startsWith("tracker:"))
    .map((x) => x.slice(8))
    .filter((x) => /^(udp|http|https):\/\//.test(x));

  // The audio languages: the 🔊 line, else the 🗣️ one; subtitles (💬) never count
  const flags = flagsOf(line("🔊") || line("🗣️"));
  const spanish = flags.some((f) => SPANISH_FLAGS.has(f)) || /castellano|latino|espa[nñ]ol/i.test(filename || "");
  // Another language: audio flags with neither Spanish nor English among them; no flags is taken as English
  const otherLanguage = !spanish && flags.length > 0 && !flags.some((f) => ENGLISH_FLAGS.has(f));
  const resolution = resolutionOf(quality) || resolutionOf(filename) || resolutionOf(text);

  const parts = [];
  if (spanish) parts.push("ES");
  if (quality) parts.push(quality);
  if (sizeLabel) parts.push(sizeLabel);
  if (seeds) parts.push("👤 " + seeds);
  const label = parts.join(" · ").slice(0, 48) || "Stream";

  // fileIdx is never given here: resolve() fills it in from Torrentio for the packs it knows (see fileIndexes)
  return { infoHash, fileIdx: null, filename, trackers, label, quality, resolution, seeds, sizeGb, spanish, otherLanguage, score };
}

/** Does this torrent's name say it is that episode (S02E05, 2x05)? A pack or another episode does not. */
function namesEpisode(stream, season, episode) {
  const name = String(stream.filename || "");
  return new RegExp(`(s0*${season}[ ._-]?e0*${episode}(?!\\d)|(?<!\\d)${season}x0*${episode}(?!\\d))`, "i").test(name);
}

/**
 * infoHash → file index of the episode, from Torrentio's answer for the same episode. A season pack has many files and Torcino,
 * given no index, plays the biggest video: the wrong episode. Best effort: if Torrentio does not answer, there are no indexes
 * and only the torrents that name the episode are offered.
 * @returns {Promise<Map<string, number>>}
 */
async function fileIndexes(episodeId) {
  const out = new Map();
  try {
    const r = await kino.fetch(`${TORRENTIO}/stream/series/${episodeId}.json`, { timeoutMs: 15000 });
    if (!r.ok) return out;
    const body = r.json();
    for (const x of Array.isArray(body?.streams) ? body.streams : []) {
      if (typeof x?.infoHash === "string" && typeof x.fileIdx === "number" && x.fileIdx >= 0) out.set(x.infoHash.toLowerCase(), x.fileIdx);
    }
  } catch {
    // no indexes then
  }
  return out;
}

/** A magnet within the ref limit: the file index only when known, the trackers TorrentClaw gave (else the defaults), trimmed to fit. */
function buildMagnet(infoHash, filename, fileIdx, trackers) {
  const head = "magnet:?xt=urn:btih:" + infoHash + (fileIdx != null ? "&so=" + fileIdx : "");
  const dn = filename ? "&dn=" + encodeURIComponent(String(filename).slice(0, 120)) : "";
  const list = (trackers && trackers.length ? trackers : DEFAULT_TRACKERS).slice(0, 8);
  let m = head + dn;
  for (const tr of list) {
    const next = m + "&tr=" + encodeURIComponent(tr);
    if (next.length > MAX_MAGNET_CHARS) break;
    m = next;
  }
  return m;
}

// ---- Which torrents suit Torcino ----

const MAX_QUALITY = { "720p": 720, "1080p": 1080, "4k": 2160 };

/**
 * The magnets worth handing to Torcino, best first. A torrent plays while it downloads, so what matters is that it has people
 * to download from and fits the device: within the quality and size limits (settings), most seeders first, then the better
 * picture, then the smaller file. If nothing fits the limits the smallest ones are offered rather than none.
 * @param {ReturnType<typeof parseStream>[]} streams
 */
function pickForTorcino(streams) {
  const maxRes = MAX_QUALITY[String(kino.config.get("torcinoMaxQuality") || "1080p")] || 1080;
  const sizeSetting = String(kino.config.get("torcinoMaxSize") ?? "").trim();
  const maxGb = sizeSetting === "" ? 8 : Number(sizeSetting) || 0; // "0" is "no limit"; an unset value is the default
  const language = String(kino.config.get("language") || "esen"); // "esen" (default), "es" or "all"
  const seen = new Set();
  const all = streams.filter((s) => {
    if (!s.infoHash) return false;
    if (language === "es" && !s.spanish) return false;
    if (language === "esen" && s.otherLanguage) return false;
    const key = s.infoHash + ":" + (s.fileIdx ?? "-");
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const fits = all.filter((s) => (s.resolution === 0 || s.resolution <= maxRes) && (maxGb === 0 || s.sizeGb == null || s.sizeGb <= maxGb));
  // What the person asked Torcino to pick: most seeders (default), the best picture, or the lightest file
  const pick = String(kino.config.get("torcinoPick") || "seeds");
  const bySize = (a, b) => (a.sizeGb ?? 1e9) - (b.sizeGb ?? 1e9);
  const byBest = (a, b) => (Number(b.spanish) - Number(a.spanish)) || (pick === "quality"
    ? (b.resolution - a.resolution) || ((b.score ?? 0) - (a.score ?? 0)) || (b.seeds - a.seeds) || bySize(a, b)
    : pick === "size"
      ? bySize(a, b) || (b.seeds - a.seeds) || (b.resolution - a.resolution)
      : (b.seeds - a.seeds) || (b.resolution - a.resolution) || bySize(a, b));
  if (fits.length) return fits.sort(byBest);
  return all.sort((a, b) => ((a.sizeGb ?? 1e9) - (b.sizeGb ?? 1e9)) || byBest(a, b));
}

/** The answer that hands the best torrent to Torcino, with the next ones as copies the person (or Kino) can move to. */
function torcinoAnswer(streams) {
  const picks = pickForTorcino(streams);
  if (!picks.length) return null;
  const [best, ...rest] = picks;
  const alternatives = rest.slice(0, MAX_TORCINO_COPIES).map((s) => ({
    ref: "torcino:" + s.infoHash + ":" + (s.fileIdx ?? "-"),
    label: (t("torcino") + " · " + s.label).slice(0, 48),
  }));
  return {
    external: { protocol: "magnet", ref: buildMagnet(best.infoHash, best.filename, best.fileIdx, best.trackers), resolver: "com.kino.torcino" },
    label: (t("torcino") + " · " + best.label).slice(0, 48),
    ...(alternatives.length ? { alternatives } : {}),
  };
}

// ---- TMDB catalog helpers ----

// TMDB's genre ids as names Kino knows (movie and TV ids). The Home files every title by its genres, one row per genre across
// all plugins, so a title that carries none lands in the bare "Películas" / "Series" rows: that is why a Home with only the
// row's own `genre` showed two rows. Kids, news and talk are types for Kino, not genres: the "kids" row covers them.
const TMDB_GENRES = {
  28: "Acción", 12: "Aventura", 16: "Animación", 35: "Comedia", 80: "Crimen", 99: "Documentales", 18: "Drama", 10751: "Familia",
  14: "Fantasía", 36: "Historia", 27: "Terror", 9648: "Misterio", 10749: "Romance", 878: "Ciencia ficción", 53: "Suspenso",
  10752: "Bélica", 37: "Western", 10759: "Acción", 10765: "Ciencia ficción", 10766: "Drama", 10764: "Reality", 10768: "Bélica",
};

/** The Kino genre names of a TMDB result (`genre_ids`), without repeats, at most 5. */
function genresOf(raw) {
  const names = new Set();
  for (const id of Array.isArray(raw.genre_ids) ? raw.genre_ids : []) if (TMDB_GENRES[id]) names.add(TMDB_GENRES[id]);
  return [...names].slice(0, 5);
}

function itemFromTmdb(raw, kind) {
  const isMovie = kind === "movie";
  const tmdbId = raw.id;
  return {
    id: (isMovie ? "m" : "s") + tmdbId,
    ref: (isMovie ? "m:" : "s:") + tmdbId,
    title: String(raw.title || raw.name || ""),
    kind: isMovie ? "movie" : "series",
    year: (raw.release_date || raw.first_air_date || "").slice(0, 4) || undefined,
    poster: raw.poster_path ? TMDB_IMG + "w500" + raw.poster_path : undefined,
    backdrop: raw.backdrop_path ? TMDB_IMG + "w1280" + raw.backdrop_path : undefined,
    overview: raw.overview || undefined,
    rating: raw.vote_average > 0 ? Math.round(raw.vote_average * 10) / 10 : undefined,
    ids: { tmdb: tmdbId },
    genres: genresOf(raw).length ? genresOf(raw) : undefined,
  };
}

// A TMDB id → an IMDB id, cached 30 days
async function imdbFor(tmdbId, type) {
  const key = "imdb:" + type + ":" + tmdbId;
  const hit = kino.storage.get(key);
  if (hit) return hit;
  const meta = await kino.meta({ type, ids: { tmdb: Number(tmdbId) } });
  const imdb = meta?.ids?.imdb ?? null;
  if (imdb) kino.storage.set(key, imdb, { ttlMs: 30 * DAY_MS });
  return imdb;
}

const titlesOf = (query) => [query.q, query.originalTitle, ...(query.altTitles || [])].filter(Boolean);

// ---- home ----

/**
 * The Home rows, in order. `genre` is one of Kino's ten ids (it lines the rows up with other plugins' in the Categorías tab) and
 * `ref` makes the row browsable ("Ver más"). `path` is the TMDB list behind it; `params` narrow it (a genre of /discover).
 */
const HOME_ROWS = [
  { id: "trending-movies", title: "trendingMovies", genre: "peliculas", ref: "trend:movie", kind: "movie", path: "/trending/movie/week" },
  { id: "now-playing", title: "nowPlaying", genre: "peliculas", ref: "list:movie:now_playing", kind: "movie", path: "/movie/now_playing" },
  { id: "upcoming", title: "upcoming", genre: "peliculas", ref: "list:movie:upcoming", kind: "movie", path: "/movie/upcoming" },
  { id: "top-movies", title: "topMovies", genre: "peliculas", ref: "list:movie:top_rated", kind: "movie", path: "/movie/top_rated" },
  { id: "trending-series", title: "trendingSeries", genre: "series", ref: "trend:tv", kind: "tv", path: "/trending/tv/week" },
  { id: "on-the-air", title: "onTheAir", genre: "series", ref: "list:tv:on_the_air", kind: "tv", path: "/tv/on_the_air" },
  { id: "top-series", title: "topSeries", genre: "series", ref: "list:tv:top_rated", kind: "tv", path: "/tv/top_rated" },
  { id: "g-action", title: "gAction", genre: "peliculas", ref: "genre:movie:28", kind: "movie", path: "/discover/movie", params: { with_genres: 28 } },
  { id: "g-comedy", title: "gComedy", genre: "peliculas", ref: "genre:movie:35", kind: "movie", path: "/discover/movie", params: { with_genres: 35 } },
  { id: "g-scifi", title: "gSciFi", genre: "peliculas", ref: "genre:movie:878", kind: "movie", path: "/discover/movie", params: { with_genres: 878 } },
  { id: "g-horror", title: "gHorror", genre: "peliculas", ref: "genre:movie:27", kind: "movie", path: "/discover/movie", params: { with_genres: 27 } },
  { id: "g-drama", title: "gDrama", genre: "peliculas", ref: "genre:movie:18", kind: "movie", path: "/discover/movie", params: { with_genres: 18 } },
  { id: "kids", title: "kids", genre: "infantil", ref: "genre:movie:10751", kind: "movie", path: "/discover/movie", params: { with_genres: 10751 } },
  { id: "docs", title: "docs", genre: "documentales", ref: "genre:movie:99", kind: "movie", path: "/discover/movie", params: { with_genres: 99 } },
  { id: "anime", title: "anime", genre: "anime", ref: "anime:tv", kind: "tv", path: "/discover/tv", params: { with_genres: 16, with_origin_country: "JP" } },
];

// A discover list sorted by popularity is full of titles nobody has voted on: ask for some votes.
const DISCOVER = { sort_by: "popularity.desc", "vote_count.gte": 200 };

async function homeRow(row) {
  const res = await kino.tmdb(row.path, { ...(row.path.startsWith("/discover") ? DISCOVER : {}), ...(row.params || {}) });
  // a row of posters: what has none looks broken
  const items = (res?.results || []).filter((r) => r.poster_path).slice(0, 20).map((r) => itemFromTmdb(r, row.kind));
  return items.length ? { id: row.id, title: t(row.title), genre: row.genre, ref: row.ref, items } : null;
}

export async function home() {
  // Every row on its own: one that fails or comes back empty is left out, the rest of the Home is still shown.
  const settled = await Promise.allSettled(HOME_ROWS.map(homeRow));
  const rows = settled.map((r) => (r.status === "fulfilled" ? r.value : null)).filter(Boolean);
  if (!rows.length) throw kino.error("unavailable", "no home row could be loaded", { userMessage: t("unavailable") });
  return rows;
}

// ---- search ----

export async function search(query) {
  if (!String(query.q || "").trim()) return [];
  const type = query.type;

  if (type === "series") {
    const res = await kino.tmdb("/search/tv", { query: query.q });
    return kino.rank.filterRelevant((res?.results || []).map((r) => itemFromTmdb(r, "tv")), titlesOf(query));
  }
  if (type === "movie") {
    const res = await kino.tmdb("/search/movie", { query: query.q });
    return kino.rank.filterRelevant((res?.results || []).map((r) => itemFromTmdb(r, "movie")), titlesOf(query));
  }

  // "any", and the kinds this plugin has nothing for (anime, music, podcast): both catalogs, ranked by how they match
  const [movies, tv] = await Promise.all([
    kino.tmdb("/search/movie", { query: query.q }),
    kino.tmdb("/search/tv", { query: query.q }),
  ]);
  const all = [
    ...(movies?.results || []).map((r) => itemFromTmdb(r, "movie")),
    ...(tv?.results || []).map((r) => itemFromTmdb(r, "tv")),
  ];
  return kino.rank.sortBySimilarity(all, titlesOf(query));
}

// ---- browse ----

export async function browse(ref, cursor) {
  const page = cursor ? Number(cursor) : 1;
  let path, params = { page }, kind;

  const parts = String(ref).split(":");
  if (parts[0] === "trend" && (parts[1] === "movie" || parts[1] === "tv")) {
    kind = parts[1];
    path = `/trending/${kind}/week`;
  } else if (parts[0] === "list" && (parts[1] === "movie" || parts[1] === "tv") && /^[a-z_]+$/.test(parts[2] || "")) {
    kind = parts[1];
    path = `/${kind}/${parts[2]}`;
  } else if (parts[0] === "popular" && (parts[1] === "movie" || parts[1] === "tv")) {
    kind = parts[1];
    path = `/${kind}/popular`;
  } else if (parts[0] === "anime" && parts[1] === "tv") {
    // Japanese animation: TMDB has no anime flag, but animation from Japan is what the Home row means
    kind = "tv";
    path = "/discover/tv";
    params = { ...DISCOVER, with_genres: 16, with_origin_country: "JP", page };
  } else if (parts[0] === "genre" && (parts[1] === "movie" || parts[1] === "tv") && /^\d+$/.test(parts[2] || "")) {
    kind = parts[1];
    path = `/discover/${kind}`;
    params = { ...DISCOVER, with_genres: parts[2], page };
  } else {
    return { items: [] };
  }

  const res = await kino.tmdb(path, params);
  const items = (res?.results || []).filter((r) => r.poster_path).map((r) => itemFromTmdb(r, kind));
  const next = res?.page < res?.total_pages ? String(page + 1) : undefined;
  return { items, next };
}

// ---- categories ----

export async function categories() {
  const [mg, tg] = await Promise.all([kino.tmdb("/genre/movie/list"), kino.tmdb("/genre/tv/list")]);
  const cats = [];
  for (const g of (mg?.genres || []).slice(0, 12)) cats.push({ id: "gm" + g.id, title: g.name, ref: "genre:movie:" + g.id });
  for (const g of (tg?.genres || []).slice(0, 8)) cats.push({ id: "gt" + g.id, title: g.name + " (series)", ref: "genre:tv:" + g.id });
  return cats.slice(0, 24);
}

// ---- episodes ----

export async function episodes(ref) {
  const tmdbId = ref.startsWith("s:") ? ref.slice(2) : ref;
  const meta = await kino.meta({ type: "series", ids: { tmdb: Number(tmdbId) } });
  if (!meta) throw kino.error("not_found", "series not found: tmdb " + tmdbId, { userMessage: t("noMeta") });

  const imdbId = meta.ids?.imdb;
  if (!imdbId) throw kino.error("not_found", "no IMDB id for series tmdb:" + tmdbId, { userMessage: t("noMeta") });
  kino.storage.set("imdb:series:" + tmdbId, imdbId, { ttlMs: 30 * DAY_MS });

  return {
    series: {
      title: meta.title,
      poster: meta.poster,
      backdrop: meta.backdrop,
      overview: meta.overview,
      genres: meta.genres,
      year: meta.year,
      ids: meta.ids,
      runtimeMinutes: meta.runtimeMinutes,
    },
    episodes: (meta.episodes || []).map((ep) => ({
      season: ep.season,
      number: ep.number,
      // the IMDB id rides in the ref so resolve() does not need kino.meta again
      ref: "ep:" + imdbId + ":" + ep.season + ":" + ep.number,
      title: ep.title,
      still: ep.still,
      overview: ep.overview,
      airDate: ep.airDate,
    })),
  };
}

// ---- resolve ----

export async function resolve(ref) {
  // A magnet copy chosen from the copies menu: "torcino:<infoHash>:<fileIdx or ->"
  if (ref.startsWith("torcino:")) {
    const parts = ref.split(":");
    const infoHash = String(parts[1] || "").toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(infoHash)) throw kino.error("not_found", "invalid torcino ref");
    const idx = /^\d+$/.test(parts[2] || "") ? parseInt(parts[2], 10) : null;
    return { external: { protocol: "magnet", ref: buildMagnet(infoHash, undefined, idx, undefined), resolver: "com.kino.torcino" } };
  }

  let torType, torId, season = null, episode = null;
  if (ref.startsWith("ep:")) {
    const [, imdbId, seasonText, episodeText] = ref.split(":");
    season = Number(seasonText);
    episode = Number(episodeText);
    torType = "series";
    torId = imdbId + ":" + season + ":" + episode;
  } else if (ref.startsWith("m:")) {
    const tmdbId = ref.slice(2);
    const imdbId = await imdbFor(tmdbId, "movie");
    if (!imdbId) throw kino.error("not_found", "no IMDB id for movie tmdb:" + tmdbId, { userMessage: t("noMeta") });
    torType = "movie";
    torId = imdbId;
  } else if (ref.startsWith("s:")) {
    const tmdbId = ref.slice(2);
    const imdbId = await imdbFor(tmdbId, "series");
    if (!imdbId) throw kino.error("not_found", "no IMDB id for series tmdb:" + tmdbId, { userMessage: t("noMeta") });
    torType = "series";
    torId = imdbId;
  } else {
    throw kino.error("not_found", "unknown ref: " + ref.slice(0, 40));
  }

  let streams;
  if (episode != null) {
    const [found, indexes] = await Promise.all([fetchStreams(torType, torId), fileIndexes(torId)]);
    // an episode comes from a torrent that names it, or from a pack whose file Torrentio knows
    streams = found.map(parseStream)
      .map((x) => ({ ...x, fileIdx: indexes.get(x.infoHash) ?? null }))
      .filter((x) => x.fileIdx != null || namesEpisode(x, season, episode));
  } else {
    streams = (await fetchStreams(torType, torId)).map(parseStream);
  }
  const answer = torcinoAnswer(streams);
  if (answer) return answer;

  throw kino.error("not_found", "no playable streams for " + torType + "/" + torId, { userMessage: t("noStreams") });
}

// ---- settings actions ----

export async function action(key) {
  if (key === "clearCache") {
    for (const k of kino.storage.keys()) {
      if (k.startsWith("imdb:")) kino.storage.remove(k);
    }
    return { message: t("cacheCleared") };
  }
}
