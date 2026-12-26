// JuanSkip - Plugin de marcas de tiempo e intros para Kino
// Fuentes: AniSkip (Anime) y TheIntroDB (Series y Películas)

const THEINTRODB_API = "https://api.theintrodb.org/v4/media";
const ANISKIP_API = "https://api.aniskip.com/v2/skip-times";
const ANILIST_API = "https://graphql.anilist.co";
const INTROHATER_API = "https://introhater.com/api/v1/segments";
const PLUGIN_VERSION = "1.0.11";
try { console.log("[JuanSkip] plugin loaded, version " + PLUGIN_VERSION); } catch (_) {}

// Logs robustos / último dato obtenido (para el panel del reproductor)
let lastTheIntroDBRaw = null;
let lastAniSkipRaw = null;
let lastIntroHaterRaw = null;
let lastSegmentsResult = null;

function isEnabled(key, defaultValue = true) {
  try {
    if (typeof kino !== "undefined" && kino && kino.config && typeof kino.config.get === "function") {
      const val = kino.config.get(key);
      if (typeof val === "boolean") return val;
    }
  } catch (_) {}
  return defaultValue;
}

// 1. Obtener marcas de tiempo desde TheIntroDB
async function fetchTheIntroDB(params) {
  const { isEpisode, imdbId, tmdbId, tvdbId, season, episode, durationMs } = params;
  const searchParams = [];

  if (imdbId && /^tt\d{5,10}$/.test(imdbId)) {
    searchParams.push("imdb_id=" + encodeURIComponent(imdbId));
  } else if (tmdbId && Number.isInteger(Number(tmdbId)) && Number(tmdbId) > 0) {
    searchParams.push("tmdb_id=" + encodeURIComponent(tmdbId));
  } else if (tvdbId && Number.isInteger(Number(tvdbId)) && Number(tvdbId) > 0) {
    searchParams.push("tvdb_id=" + encodeURIComponent(tvdbId));
  } else {
    return [];
  }

  if (isEpisode) {
    if (typeof season === "number") searchParams.push("season=" + encodeURIComponent(season));
    if (typeof episode === "number") searchParams.push("episode=" + encodeURIComponent(episode));
  }

  const url = THEINTRODB_API + "?" + searchParams.join("&");
  const res = await kino.fetch(url, { headers: { Accept: "application/json" } });
  if (!res || !res.ok) return [];

  const data = await res.json();
  lastTheIntroDBRaw = data;
  try { console.log("[JuanSkip] TheIntroDB raw:", JSON.stringify(data)); } catch (_) {}
  if (!data || typeof data !== "object") return [];

  const segments = [];
  const typeMap = {
    intro: "intro",
    recap: "recap",
    credits: "credits",
    preview: "preview",
  };

  for (const [key, baseType] of Object.entries(typeMap)) {
    const list = data[key];
    if (!Array.isArray(list)) continue;

    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const rawStart = item.start_ms;
      const rawEnd = item.end_ms;

      // Sentinel de "sin segmento": ambos null
      if (rawStart == null && rawEnd == null) continue;

      const startMs = rawStart != null && Number.isFinite(Number(rawStart)) ? Math.round(Number(rawStart)) : 0;
      let endMs = rawEnd != null && Number.isFinite(Number(rawEnd)) ? Math.round(Number(rawEnd)) : null;

      // Sentinels por tipo: intro/recap de 0 ms; credits/preview con start 0
      if ((baseType === "intro" || baseType === "recap") && endMs === 0) continue;
      if ((baseType === "credits" || baseType === "preview") && startMs === 0) continue;

      if (endMs === null) {
        if (durationMs && durationMs > startMs) {
          endMs = Math.round(durationMs);
        } else {
          // Estimación para créditos finales si el API no especifica fin
          endMs = startMs + 90000;
        }
      }

      if (endMs == null || endMs - startMs < 1000) continue;

      if (startMs >= 0) {
        segments.push({
          type: baseType,
          startMs,
          endMs,
        });
      }
    }
  }

  return segments;
}

// 2. Resolver MyAnimeList ID mediante AniList GraphQL si no viene en los metadatos
async function resolveMalId(anilistId, showTitle) {
  try {
    let query = "";
    let variables = {};

    if (anilistId && Number.isInteger(Number(anilistId))) {
      query = "query ($id: Int) { Media(id: $id, type: ANIME) { idMal } }";
      variables = { id: Number(anilistId) };
    } else if (showTitle && typeof showTitle === "string" && showTitle.trim().length > 1) {
      query = "query ($search: String) { Media(search: $search, type: ANIME) { idMal } }";
      variables = { search: showTitle.trim() };
    } else {
      return null;
    }

    const res = await kino.fetch(ANILIST_API, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ query, variables }),
    });

    if (!res || !res.ok) return null;
    const body = await res.json();
    return body?.data?.Media?.idMal || null;
  } catch (_) {
    return null;
  }
}

// 3. Obtener marcas de tiempo desde AniSkip
async function fetchAniSkip(params) {
  const { malId, anilistId, showTitle, episode, durationMs } = params;
  if (!episode || typeof episode !== "number" || episode <= 0) return [];

  let finalMalId = malId;
  if (!finalMalId && (anilistId || showTitle)) {
    finalMalId = await resolveMalId(anilistId, showTitle);
  }

  if (!finalMalId) return [];

  const episodeLength = durationMs && durationMs > 0 ? Math.round(durationMs / 1000) : 0;
  const url = `${ANISKIP_API}/${encodeURIComponent(finalMalId)}/${encodeURIComponent(episode)}?types=op&types=ed&types=mixed-op&types=mixed-ed&types=recap&episodeLength=${episodeLength}`;

  const res = await kino.fetch(url, { headers: { Accept: "application/json" } });
  if (!res || !res.ok) return [];

  const data = await res.json();
  lastAniSkipRaw = data;
  try { console.log("[JuanSkip] AniSkip raw:", JSON.stringify(data)); } catch (_) {}
  if (!data || !data.found || !Array.isArray(data.results)) return [];

  const segments = [];
  for (const item of data.results) {
    if (!item || !item.interval) continue;
    const { startTime, endTime } = item.interval;
    if (typeof startTime !== "number" || typeof endTime !== "number") continue;

    const startMs = Math.round(startTime * 1000);
    const endMs = Math.round(endTime * 1000);

    if (startMs < 0 || endMs - startMs < 1000) continue;

    let type = null;
    if (item.skipType === "op" || item.skipType === "mixed-op") {
      type = "intro";
    } else if (item.skipType === "ed" || item.skipType === "mixed-ed") {
      // Un outro realista debe estar en la segunda mitad del episodio o al menos tras 3 minutos
      if (startMs > 180000 || (durationMs && startMs > durationMs * 0.4)) {
        type = "outro";
      }
    } else if (item.skipType === "recap") {
      type = "recap";
    }

    if (type) {
      segments.push({ type, startMs, endMs });
    }
  }

  return segments;
}

// 4. Obtener marcas de tiempo desde IntroHater (base comunitaria por IMDb ID)
async function fetchIntroHater(params) {
  const { isEpisode, imdbId, season, episode, durationMs } = params;
  if (!imdbId || !/^tt\d{5,10}$/.test(imdbId)) return [];

  let videoId = imdbId;
  if (isEpisode && typeof season === "number" && typeof episode === "number") {
    videoId = `${imdbId}:${season}:${episode}`;
  }

  const url = INTROHATER_API + "/" + encodeURIComponent(videoId);
  const res = await kino.fetch(url, { headers: { Accept: "application/json" } });
  if (!res || !res.ok) return [];

  const data = await res.json();
  lastIntroHaterRaw = data;
  try { console.log("[JuanSkip] IntroHater raw:", JSON.stringify(data)); } catch (_) {}
  if (!Array.isArray(data)) return [];

  const segments = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const label = String(item.label || "").toLowerCase();
    const startSec = Number(item.start);
    const endSec = Number(item.end);
    if (!Number.isFinite(startSec) || !Number.isFinite(endSec)) continue;

    const startMs = Math.round(startSec * 1000);
    let endMs = Math.round(endSec * 1000);
    if (endMs <= startMs) continue;
    if (durationMs && durationMs > 0) endMs = Math.min(endMs, durationMs);
    if (endMs - startMs < 1000) continue;

    let type = null;
    if (label === "intro" || label === "op") type = "intro";
    else if (label === "outro" || label === "credits" || label === "ed") type = "credits";
    else if (label === "recap") type = "recap";
    else if (label === "preview") type = "preview";
    else continue;

    segments.push({ type, startMs, endMs });
  }

  return segments;
}

// Normalización, unificación de recaps con intros y eliminación de solapamientos
function cleanSegments(list, durationMs) {
  const validTypes = ["intro", "outro", "recap", "credits", "preview"];
  const whole = (v) => typeof v === "number" && Number.isInteger(v);
  const knownDuration = Number.isInteger(durationMs) && durationMs > 0;

  const valid = [];
  for (const seg of list) {
    if (!seg || typeof seg !== "object") continue;
    if (!validTypes.includes(seg.type)) continue;
    if (!whole(seg.startMs) || !whole(seg.endMs)) continue;
    if (seg.startMs < 0) continue;

    let end = seg.endMs;
    if (knownDuration) {
      if (seg.startMs >= durationMs) continue;
      end = Math.min(end, durationMs);
    }

    if (end - seg.startMs < 1000) continue;
    valid.push({ type: seg.type, startMs: seg.startMs, endMs: end });
  }

  // Agrupar las categorías de TheIntroDB bajo los botones que Kino soporta
  // (intro y credits/outro). Solo se promueve recap->intro y preview->credits
  // cuando están adyacentes (gap <= 10s) a un segmento existente del tipo
  // destino, o cuando no hay ninguno de ese tipo. Así un recap lejano no
  // "tapa" la intro real (Kino usa la intro más temprana).
  // Primero: recap adyacente a una intro existente -> fusionar (se hará luego);
  // recap aislado se promueve a intro solo si no hay otra intro.
  const hasIntro = valid.some((s) => s.type === "intro");
  const hasCredits = valid.some((s) => s.type === "credits" || s.type === "outro");
  for (const seg of valid) {
    if (seg.type === "recap") {
      const adjacentIntro = valid.some((c) => c.type === "intro" && Math.abs(c.startMs - seg.endMs) <= 10000 && c.startMs >= seg.startMs);
      const adjacentIntro2 = valid.some((c) => c.type === "intro" && Math.abs(seg.startMs - c.endMs) <= 10000);
      if (adjacentIntro || adjacentIntro2 || !hasIntro) {
        seg.type = "intro";
      }
      // si no, se mantiene "recap" (Kino no le pone botón, pero no tapa la intro)
    }
    if (seg.type === "preview") {
      const laterCredits = valid.some((c) => (c.type === "credits" || c.type === "outro") && c.startMs > seg.startMs);
      const isTrailing = !knownDuration || seg.startMs >= durationMs * 0.6;
      const adjacentCredits = valid.some((c) => (c.type === "credits" || c.type === "outro") && Math.abs(c.startMs - seg.endMs) <= 10000);
      if ((!laterCredits && isTrailing) || adjacentCredits || !hasCredits) {
        seg.type = "credits";
      }
    }
  }

  // Ordenar cronológicamente por inicio
  valid.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);

  // Fusionar segmentos adyacentes del mismo tipo (gap <= 5s) para agrupar
  // recap+intro y credits+preview en un solo botón
  const merged = [];
  for (const seg of valid) {
    const last = merged[merged.length - 1];
    if (last && last.type === seg.type && seg.startMs <= last.endMs + 5000) {
      last.endMs = Math.max(last.endMs, seg.endMs);
      last.startMs = Math.min(last.startMs, seg.startMs);
    } else {
      merged.push({ type: seg.type, startMs: seg.startMs, endMs: seg.endMs });
    }
  }
  valid.length = 0;
  valid.push(...merged);

  // Evitar solapamientos del mismo tipo y limitar a 10 segmentos
  const kept = [];
  for (const seg of valid) {
    const overlaps = kept.some(
      (k) => k.type === seg.type && seg.startMs < k.endMs && k.startMs < seg.endMs
    );
    if (overlaps) continue;
    kept.push(seg);
    if (kept.length >= 10) break;
  }

  return kept;
}

// Resolver IMDb ID a partir de TMDB ID cuando falta
async function resolveImdbIfMissing(imdbId, tmdbId, isEpisode) {
  if (imdbId || !tmdbId || typeof kino === "undefined" || !kino || typeof kino.tmdb !== "function") return imdbId;
  try {
    const ext = await kino.tmdb(`/${isEpisode ? "tv" : "movie"}/${tmdbId}/external_ids`);
    if (ext && typeof ext.imdb_id === "string") return ext.imdb_id;
  } catch (_) {}
  return imdbId;
}

// Resolver IDs (tmdb/imdb) por título cuando no vienen en el contexto
async function resolveIdsFromTitle(title, isEpisode) {
  const out = { tmdb: null, imdb: null };
  if (!title || typeof kino === "undefined" || !kino || typeof kino.tmdb !== "function") return out;
  try {
    const path = (isEpisode ? "/search/tv" : "/search/movie") + "?query=" + encodeURIComponent(String(title));
    const data = await kino.tmdb(path);
    const results = data && Array.isArray(data.results) ? data.results : [];
    if (!results.length) return out;
    const first = results[0];
    if (first && typeof first.id === "number") out.tmdb = first.id;
    if (out.tmdb) {
      try {
        const ext = await kino.tmdb(`/${isEpisode ? "tv" : "movie"}/${out.tmdb}/external_ids`);
        if (ext && typeof ext.imdb_id === "string") out.imdb = ext.imdb_id;
      } catch (_) {}
    }
  } catch (_) {}
  return out;
}

// Exportación principal para Kino
export async function segments(query) {
  if (!query || typeof query !== "object") return [];

  const isEpisode = query.kind === "episode" || (typeof query.season === "number" && typeof query.episode === "number");
  const showIds = query.show?.ids || {};
  const queryIds = query.ids || {};

  let imdbId = queryIds.imdb || showIds.imdb || (typeof query.imdbId === "string" ? query.imdbId : null);
  let tmdbId = queryIds.tmdb || showIds.tmdb || (typeof query.tmdbId === "number" ? query.tmdbId : null);
  const tvdbId = queryIds.tvdb || showIds.tvdb;
  const malId = queryIds.mal || showIds.mal;
  const anilistId = queryIds.anilist || showIds.anilist;
  let showTitle = query.show?.title || query.title || null;
  const durationMs = query.durationMs && Number.isInteger(query.durationMs) && query.durationMs > 0 ? query.durationMs : null;

  const season = typeof query.season === "number" ? query.season : null;
  const episode = typeof query.episode === "number" ? query.episode : null;

  // Fallback: si no hay IDs pero sí título, intentar resolver vía kino.tmdb
  if (!imdbId && !tmdbId && !tvdbId && showTitle) {
    const resolved = await resolveIdsFromTitle(showTitle, isEpisode);
    if (resolved.imdb) imdbId = resolved.imdb;
    if (resolved.tmdb) tmdbId = resolved.tmdb;
  }
  // Si falta IMDb pero hay TMDB, resolver IMDb por external_ids
  if (!imdbId && tmdbId) {
    imdbId = await resolveImdbIfMissing(imdbId, tmdbId, isEpisode);
  }

  // Si no tenemos título pero sí TMDB ID y es una serie, consultar kino.tmdb para facilitar la búsqueda en AniSkip
  if (!showTitle && !malId && !anilistId && tmdbId && isEpisode) {
    if (typeof kino !== "undefined" && kino && typeof kino.tmdb === "function") {
      try {
        const tmdbData = await kino.tmdb("/tv/" + encodeURIComponent(tmdbId));
        if (tmdbData && (tmdbData.original_name || tmdbData.name)) {
          showTitle = tmdbData.original_name || tmdbData.name;
        }
      } catch (_) {}
    }
  }

  const enableTheIntroDB = isEnabled("enable_theintrodb", true);
  const enableAniSkip = isEnabled("enable_aniskip", true);
  const enableIntroHater = isEnabled("enable_introhater", true);

  const fetchTasks = [];

  // AniSkip si es un episodio y está habilitado
  if (isEpisode && enableAniSkip && (malId || anilistId || showTitle)) {
    fetchTasks.push(
      fetchAniSkip({ malId, anilistId, showTitle, episode, durationMs }).catch(() => [])
    );
  }

  // TheIntroDB si está habilitado y tenemos algún identificador
  if (enableTheIntroDB && (imdbId || tmdbId || tvdbId)) {
    fetchTasks.push(
      fetchTheIntroDB({ isEpisode, imdbId, tmdbId, tvdbId, season, episode, durationMs }).catch(() => [])
    );
  }

  // IntroHater si está habilitado y tenemos IMDb ID
  if (enableIntroHater && imdbId) {
    fetchTasks.push(
      fetchIntroHater({ isEpisode, imdbId, season, episode, durationMs }).catch(() => [])
    );
  }

  if (fetchTasks.length === 0) return [];

  const results = await Promise.all(fetchTasks);
  const combined = results.flat();

  const cleaned = cleanSegments(combined, durationMs);
  lastSegmentsResult = cleaned;
  try { console.log("[JuanSkip] segments final:", JSON.stringify(cleaned)); } catch (_) {}
  return cleaned;
}

// Panel del reproductor (contribuido): muestra los datos obtenidos por JuanSkip
function truncateText(s, max) {
  s = String(s == null ? "" : s);
  return s.length > max ? s.slice(0, max) + "…" : s;
}

export async function panel(context) {
  try {
    console.log("[JuanSkip] panel context:", JSON.stringify(context));
  } catch (_) {}

  let ids = (context && context.ids) || {};
  // Fallback por título si no hay IDs (p. ej. paneles contribuidos)
  if ((!ids || (!ids.imdb && !ids.tmdb && !ids.tvdb)) && context.title) {
    const isEpisode = context.kind === "episode" || (typeof context.season === "number" && typeof context.episode === "number");
    const resolved = await resolveIdsFromTitle(context.title, isEpisode);
    ids = { ...ids, ...(resolved.imdb ? { imdb: resolved.imdb } : {}), ...(resolved.tmdb ? { tmdb: resolved.tmdb } : {}) };
  }
  // Si falta IMDb pero hay TMDB, resolver IMDb
  if (ids && !ids.imdb && ids.tmdb) {
    const isEpisode = context.kind === "episode" || (typeof context.season === "number" && typeof context.episode === "number");
    const imdb = await resolveImdbIfMissing(null, ids.tmdb, isEpisode);
    if (imdb) ids = { ...ids, imdb };
  }
  const isEpisode = context.kind === "episode" || (typeof context.season === "number" && typeof context.episode === "number");
  const imdbId = typeof ids.imdb === "string" ? ids.imdb : null;
  const tmdbId = typeof ids.tmdb === "number" ? ids.tmdb : null;
  const tvdbId = typeof ids.tvdb === "number" ? ids.tvdb : null;
  const malId = typeof ids.mal === "number" ? ids.mal : null;
  const anilistId = typeof ids.anilist === "number" ? ids.anilist : null;
  const showTitle = context.title || null;
  const durationMs = context.durationMs && Number.isInteger(context.durationMs) && context.durationMs > 0 ? context.durationMs : null;
  const season = typeof context.season === "number" ? context.season : null;
  const episode = typeof context.episode === "number" ? context.episode : null;

  // TheIntroDB raw
  let tidbRaw = null;
  let tidbError = null;
  let tidbUrl = null;
  if (imdbId || tmdbId || tvdbId) {
    try {
      const sp = [];
      if (imdbId && /^tt\d{5,10}$/.test(imdbId)) sp.push("imdb_id=" + encodeURIComponent(imdbId));
      else if (tmdbId) sp.push("tmdb_id=" + encodeURIComponent(tmdbId));
      else if (tvdbId) sp.push("tvdb_id=" + encodeURIComponent(tvdbId));
      if (isEpisode) {
        if (season !== null) sp.push("season=" + encodeURIComponent(season));
        if (episode !== null) sp.push("episode=" + encodeURIComponent(episode));
      }
      tidbUrl = THEINTRODB_API + "?" + sp.join("&");
      console.log("[JuanSkip][panel] TheIntroDB URL:", tidbUrl);
      const res = await kino.fetch(tidbUrl, { headers: { Accept: "application/json" } });
      console.log("[JuanSkip][panel] TheIntroDB status:", res && res.status);
      if (res && res.ok) {
        tidbRaw = await res.json();
        console.log("[JuanSkip][panel] TheIntroDB raw:", JSON.stringify(tidbRaw));
      } else {
        tidbError = "HTTP " + (res ? res.status : "sin respuesta");
      }
    } catch (e) {
      tidbError = String(e);
      console.log("[JuanSkip][panel] TheIntroDB error:", tidbError);
    }
  } else {
    tidbError = "Sin identificadores (imdb/tmdb/tvdb)";
  }

  // AniSkip raw
  let aniskipRaw = null;
  let aniskipError = null;
  let aniskipUrl = null;
  if (isEpisode && (malId || anilistId || showTitle)) {
    try {
      let finalMalId = malId;
      if (!finalMalId && (anilistId || showTitle)) {
        finalMalId = await resolveMalId(anilistId, showTitle);
      }
      if (finalMalId && episode !== null) {
        const episodeLength = durationMs && durationMs > 0 ? Math.round(durationMs / 1000) : 0;
        aniskipUrl = `${ANISKIP_API}/${encodeURIComponent(finalMalId)}/${encodeURIComponent(episode)}?types=op&types=ed&types=mixed-op&types=mixed-ed&types=recap&episodeLength=${episodeLength}`;
        console.log("[JuanSkip][panel] AniSkip URL:", aniskipUrl);
        const res = await kino.fetch(aniskipUrl, { headers: { Accept: "application/json" } });
        console.log("[JuanSkip][panel] AniSkip status:", res && res.status);
        if (res && res.ok) {
          aniskipRaw = await res.json();
          console.log("[JuanSkip][panel] AniSkip raw:", JSON.stringify(aniskipRaw));
        } else {
          aniskipError = "HTTP " + (res ? res.status : "sin respuesta");
        }
      } else {
        aniskipError = "Sin MAL id resuelto o episodio";
      }
    } catch (e) {
      aniskipError = String(e);
      console.log("[JuanSkip][panel] AniSkip error:", aniskipError);
    }
  } else {
    aniskipError = "No aplica (no es episodio o sin MAL/AniList/título)";
  }

  // IntroHater raw
  let introhaterRaw = null;
  let introhaterError = null;
  let introhaterUrl = null;
  if (imdbId) {
    try {
      let videoId = imdbId;
      if (isEpisode && season !== null && episode !== null) videoId = `${imdbId}:${season}:${episode}`;
      introhaterUrl = INTROHATER_API + "/" + encodeURIComponent(videoId);
      console.log("[JuanSkip][panel] IntroHater URL:", introhaterUrl);
      const res = await kino.fetch(introhaterUrl, { headers: { Accept: "application/json" } });
      console.log("[JuanSkip][panel] IntroHater status:", res && res.status);
      if (res && res.ok) {
        introhaterRaw = await res.json();
        console.log("[JuanSkip][panel] IntroHater raw:", JSON.stringify(introhaterRaw));
      } else {
        introhaterError = "HTTP " + (res ? res.status : "sin respuesta");
      }
    } catch (e) {
      introhaterError = String(e);
      console.log("[JuanSkip][panel] IntroHater error:", introhaterError);
    }
  } else {
    introhaterError = "Sin IMDb ID";
  }

  // Segmentos finales
  let finalSegments = [];
  try {
    finalSegments = await segments({
      kind: context.kind,
      season: context.season,
      episode: context.episode,
      title: context.title,
      show: { title: context.title, ids },
      ids,
      durationMs,
    });
  } catch (e) {
    console.log("[JuanSkip][panel] segments() error:", e);
  }

  // Resumen para usuarios normales
  const hasIntro = (finalSegments || []).some((s) => s.type === "intro");
  const hasCredits = (finalSegments || []).some((s) => s.type === "credits" || s.type === "outro");
  const sources = [];
  if (tidbRaw && (Array.isArray(tidbRaw.intro) || Array.isArray(tidbRaw.credits) || Array.isArray(tidbRaw.recap) || Array.isArray(tidbRaw.preview))) sources.push("TheIntroDB");
  if (Array.isArray(introhaterRaw) && introhaterRaw.length) sources.push("IntroHater");
  if (aniskipRaw && aniskipRaw.found) sources.push("AniSkip");
  const summaryLines = [];
  summaryLines.push(hasIntro ? "✓ Intro encontrada: se puede saltar." : "✗ No se encontró intro para este episodio.");
  summaryLines.push(hasCredits ? "✓ Créditos/outro encontrados: se pueden saltar." : "✗ No se encontraron créditos.");
  if (sources.length) summaryLines.push("Fuentes con datos: " + sources.join(", ") + ".");
  else summaryLines.push("Ninguna fuente tiene datos para este título.");
  summaryLines.push("El botón aparece al reproducir. Si no aparece, reinicia Kino (caché de sesión).")

  const nodes = [];
  nodes.push({ type: "section", title: "Resumen" });
  for (const l of summaryLines) nodes.push({ type: "text", text: l });
  nodes.push({ type: "section", title: "JuanSkip — datos obtenidos" });
  nodes.push({ type: "text", text: "Título: " + (context.title || "?") });
  nodes.push({ type: "text", text: "Tipo: " + context.kind + "  Temporada: " + (season !== null ? season : "-") + "  Episodio: " + (episode !== null ? episode : "-") });
  nodes.push({ type: "text", text: "Duración: " + (durationMs ? Math.round(durationMs / 1000) + "s" : "desconocida") });
  nodes.push({ type: "text", text: "IDs: " + truncateText(JSON.stringify(ids), 1800) });
  if (context.foreign) nodes.push({ type: "text", text: "Origen: " + (context.source ? context.source.pluginId + " / " + context.source.name : "contribuido") });

  nodes.push({ type: "section", title: "TheIntroDB (raw)" });
  if (tidbUrl) nodes.push({ type: "text", text: "URL: " + truncateText(tidbUrl, 500) });
  if (tidbError) nodes.push({ type: "text", text: "Error: " + tidbError });
  else if (tidbRaw) nodes.push({ type: "text", text: truncateText(JSON.stringify(tidbRaw), 1800) });
  else nodes.push({ type: "text", text: "Sin respuesta" });

  nodes.push({ type: "section", title: "AniSkip (raw)" });
  if (aniskipUrl) nodes.push({ type: "text", text: "URL: " + truncateText(aniskipUrl, 500) });
  if (aniskipError) nodes.push({ type: "text", text: "Info: " + aniskipError });
  else if (aniskipRaw) nodes.push({ type: "text", text: truncateText(JSON.stringify(aniskipRaw), 1800) });
  else nodes.push({ type: "text", text: "Sin respuesta" });

  nodes.push({ type: "section", title: "IntroHater (raw)" });
  if (introhaterUrl) nodes.push({ type: "text", text: "URL: " + truncateText(introhaterUrl, 500) });
  if (introhaterError) nodes.push({ type: "text", text: "Info: " + introhaterError });
  else if (introhaterRaw) nodes.push({ type: "text", text: truncateText(JSON.stringify(introhaterRaw), 1800) });
  else nodes.push({ type: "text", text: "Sin respuesta" });

  nodes.push({ type: "section", title: "Segmentos finales (JuanSkip)" });
  if (finalSegments && finalSegments.length) {
    for (const s of finalSegments) {
      nodes.push({ type: "text", text: s.type + ": " + Math.round(s.startMs / 1000) + "s → " + (s.endMs ? Math.round(s.endMs / 1000) + "s" : "fin") });
    }
  } else {
    nodes.push({ type: "text", text: "Ninguno" });
  }

  return { presentation: "panel", title: "JuanSkip", elements: nodes };
}
