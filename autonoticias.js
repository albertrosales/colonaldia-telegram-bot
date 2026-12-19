// autonoticias.js — Publicación automática de noticias en colonaldia.hn
//
// Corre como Cron Job en Render (no necesita la Mac encendida). En cada corrida:
//   1. Revisa las fuentes (RSS si existe; si no, la portada del medio).
//   2. Descarta lo que ya se publicó en colonaldia.hn (por enlace de origen y por tema).
//   3. La IA elige las noticias más relevantes para Colón / Honduras.
//   4. Lee el artículo completo, lo reescribe con palabras propias y da crédito al medio.
//   5. Lo publica en WordPress con imagen, categorías y autor; avisa por Telegram (y opcionalmente en X).
//
// Uso:  node autonoticias.js            (corrida normal)
//       AUTO_MODO_PRUEBA=si node autonoticias.js   (redacta y avisa por Telegram, NO publica)

import 'dotenv/config';
import OpenAI from 'openai';
import fetch from 'node-fetch';
import FormData from 'form-data';
import * as cheerio from 'cheerio';
import sharp from 'sharp';
import { TwitterApi } from 'twitter-api-v2';
import { pathToFileURL } from 'node:url';
import { corregirDateline, buscarDepartamento, departamentosDeMunicipio, textoParaPrompt, norm } from './departamentos.js';

// ── Configuración ──────────────────────────────────────────────────────────
const {
  OPENAI_API_KEY, WP_URL, WP_USER, WP_APP_PASSWORD,
  TELEGRAM_BOT_TOKEN, ALLOWED_CHAT_ID,
} = process.env;

// IA: OpenAI por defecto. Con GEMINI_API_KEY usa Gemini (endpoint compatible con OpenAI).
const USAR_GEMINI = !!(process.env.GEMINI_API_KEY || '').trim();
const MODELO_PRINCIPAL = USAR_GEMINI
  ? (process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite')
  : (process.env.OPENAI_MODEL || 'gpt-5.4');
const MODELO_RAPIDO = USAR_GEMINI
  ? (process.env.GEMINI_MODEL_RAPIDO || process.env.GEMINI_MODEL || 'gemini-3.5-flash-lite')
  : (process.env.OPENAI_MODEL_RAPIDO || 'gpt-4o-mini');
const ZONA_HORARIA = 'America/Tegucigalpa';

const env = (k, d) => (process.env[k] ?? '').trim() || d;
const esSi = v => ['si', 'sí', 'true', '1', 'yes'].includes(String(v).toLowerCase());

const NOTICIAS_POR_CORRIDA = Number(env('AUTO_NOTICIAS_POR_CORRIDA', '2'));
const MAX_HORAS = Number(env('AUTO_MAX_HORAS', '12'));          // antigüedad máxima de la noticia
const HORARIO = env('AUTO_HORARIO', '6-22');                     // horas (Honduras) en que publica
const AUTOR_ID = Number(env('AUTO_AUTOR_ID', '0')) || null;      // autor en WordPress (opcional)
const ESTADO = env('AUTO_ESTADO', 'publish');                    // publish | draft
const USAR_IMAGEN = esSi(env('AUTO_IMAGEN', 'si'));              // foto del medio, con crédito
const PUBLICAR_X = esSi(env('AUTO_PUBLICAR_X', 'no'));
const MODO_PRUEBA = esSi(env('AUTO_MODO_PRUEBA', 'no'));
const FORZAR = esSi(env('AUTO_IGNORAR_HORARIO', 'no'));
// Prueba manual: publica el titular que contenga este texto (o esta URL), aunque sea viejo
const FORZAR_NOTA = env('AUTO_FORZAR_NOTA', '');
const REVISAR_MARCA = esSi(env('AUTO_REVISAR_MARCA_AGUA', 'si'));
const MOSTRAR_FUENTE = esSi(env('AUTO_MOSTRAR_FUENTE', 'si'));     // crédito visible (texto y pie de foto)

// Temas que NO se toman de ciertos medios (p. ej. TuNota sella las notas de la ENEE).
// Formato de AUTO_EXCLUIR: Medio|palabra1,palabra2 ; Otro medio|palabra
const EXCLUSIONES = env('AUTO_EXCLUIR',
  'TuNota|ENEE,Empresa Nacional de Energía Eléctrica,Empresa Nacional de Energia Electrica')
  .split(';').map(par => {
    const [medio, palabras = ''] = par.split('|').map(x => x.trim());
    return { medio: claveMedio(medio), palabras: palabras.split(',').map(x => x.trim()).filter(Boolean) };
  }).filter(e => e.medio && e.palabras.length);

// "Tu Nota", "TuNota", "tunota.com" → "tunota"
function claveMedio(m) {
  return quitarTildesBasico(m).replace(/\.(com|hn|net|org)\b.*$/, '').replace(/[^a-z0-9]/g, '');
}

function quitarTildesBasico(t) {
  return String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
}

// Devuelve la palabra que provocó la exclusión, o null
export function temaExcluido(fuente, ...textos) {
  const medio = claveMedio(fuente);
  for (const e of EXCLUSIONES) {
    if (e.medio !== medio) continue;
    const texto = textos.filter(Boolean).join(' ');
    for (const palabra of e.palabras) {
      // "ENEE" en mayúsculas exactas (evita falsos positivos); el resto sin importar mayúsculas ni tildes
      const hit = /^[A-Z]{2,6}$/.test(palabra)
        ? new RegExp(`\\b${palabra}\\b`).test(texto)
        : quitarTildesBasico(texto).includes(quitarTildesBasico(palabra));
      if (hit) return palabra;
    }
  }
  return null;
}

const FUENTES_POR_DEFECTO = [
  { nombre: 'La Tribuna', url: 'https://www.latribuna.hn', rss: 'https://www.latribuna.hn/feed/' },
  { nombre: 'El Heraldo', url: 'https://www.elheraldo.hn' },
  { nombre: 'TuNota', url: 'https://tunota.com', rss: 'https://tunota.com/feed' },
];
// AUTO_FUENTES opcional, formato: Nombre|https://portada|https://rss ; Otro|https://...
function leerFuentes() {
  const crudo = env('AUTO_FUENTES', '');
  if (!crudo) return FUENTES_POR_DEFECTO;
  return crudo.split(';').map(s => s.trim()).filter(Boolean).map(s => {
    const [nombre, url, rss] = s.split('|').map(v => v?.trim());
    return { nombre, url, rss: rss || undefined };
  }).filter(f => f.nombre && f.url);
}

const NAVEGADOR = {
  'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36',
  'Accept-Language': 'es-HN,es;q=0.9',
};

let openai;
let wpAuth;

// ── Utilidades ─────────────────────────────────────────────────────────────
const log = (...a) => console.log(new Date().toISOString(), ...a);

function limpiarHtml(s) {
  return cheerio.load(`<div>${String(s ?? '')}</div>`)('div').text().replace(/\s+/g, ' ').trim();
}

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function fechaHoy() {
  return new Date().toLocaleDateString('es-HN', {
    timeZone: ZONA_HORARIA, weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  });
}

function horaHonduras() {
  return Number(new Date().toLocaleString('en-US', { timeZone: ZONA_HORARIA, hour: 'numeric', hour12: false })) % 24;
}

function dentroDeHorario() {
  const [ini, fin] = HORARIO.split('-').map(Number);
  const h = horaHonduras();
  return ini <= fin ? h >= ini && h <= fin : h >= ini || h <= fin;
}

// Normaliza un enlace para compararlo (sin query, sin barra final, sin www)
function normalizarUrl(u) {
  try {
    const x = new URL(u);
    return (x.hostname.replace(/^www\./, '') + x.pathname).replace(/\/+$/, '').toLowerCase();
  } catch { return String(u || '').toLowerCase(); }
}

function horasDesde(fecha) {
  const t = new Date(fecha).getTime();
  return Number.isFinite(t) ? (Date.now() - t) / 36e5 : null;
}

// Respeta la codificación del sitio (algunos usan ISO-8859-1 y se perdían ñ y tildes)
function decodificar(buffer, contentType) {
  let charset = (/charset=["']?([\w-]+)/i.exec(contentType || '') || [])[1];
  if (!charset) {
    const cabecera = buffer.subarray(0, 4096).toString('latin1');
    charset = (/<meta[^>]+charset=["']?([\w-]+)/i.exec(cabecera) || /encoding=["']([\w-]+)/i.exec(cabecera) || [])[1];
  }
  charset = (charset || 'utf-8').toLowerCase();
  if (charset === 'iso-8859-1' || charset === 'latin1') charset = 'windows-1252';
  try {
    const texto = new TextDecoder(charset).decode(buffer);
    // Si dice UTF-8 pero trae caracteres inválidos, probamos Windows-1252
    if (charset === 'utf-8' && (texto.match(/\uFFFD/g) || []).length > 3) return new TextDecoder('windows-1252').decode(buffer);
    return texto;
  } catch { return buffer.toString('utf8'); }
}

async function traer(url, { timeout = 20000, como = 'text' } = {}) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeout);
  try {
    const res = await fetch(url, { headers: NAVEGADOR, signal: ctrl.signal, redirect: 'follow' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const buffer = Buffer.from(await res.arrayBuffer());
    if (como === 'buffer') return { buffer, tipo: res.headers.get('content-type') };
    return decodificar(buffer, res.headers.get('content-type'));
  } finally { clearTimeout(t); }
}

// ── Fuentes: RSS o portada ────────────────────────────────────────────────
export function parsearRss(xml, fuente) {
  const $ = cheerio.load(xml, { xmlMode: true });
  const items = [];
  $('item').each((_, el) => {
    const it = $(el);
    const titulo = limpiarHtml(it.find('title').first().text());
    const link = it.find('link').first().text().trim() || it.find('guid').first().text().trim();
    const fecha = it.find('pubDate').first().text().trim() || null;
    const imagen = it.find('media\\:content, enclosure').first().attr('url') || null;
    if (titulo && /^https?:\/\//.test(link)) items.push({ fuente: fuente.nombre, titulo, link, fecha, imagen });
  });
  return items;
}

export function parsearPortada(html, fuente) {
  const $ = cheerio.load(html);
  const base = new URL(fuente.url);
  const vistos = new Set();
  const items = [];
  $('a[href]').each((_, el) => {
    let href = $(el).attr('href');
    let link;
    try { link = new URL(href, base).toString(); } catch { return; }
    const u = new URL(link);
    if (u.hostname.replace(/^www\./, '') !== base.hostname.replace(/^www\./, '')) return;
    if (u.pathname.split('/').filter(Boolean).length < 1 || u.pathname.length < 25) return; // secciones/portada
    if (/\/(tag|tags|categoria|category|autor|author|seccion|page|opinion|columnas|horoscopo|meta)\//i.test(u.pathname)) return;
    const titulo = ($(el).attr('title') || $(el).text()).replace(/\s+/g, ' ').trim();
    if (titulo.length < 30 || titulo.length > 220) return;
    const clave = normalizarUrl(link);
    if (vistos.has(clave)) return;
    vistos.add(clave);
    items.push({ fuente: fuente.nombre, titulo, link, fecha: null, imagen: null });
  });
  return items.slice(0, 40);
}

async function candidatosDeFuente(fuente) {
  if (fuente.rss) {
    try {
      const items = parsearRss(await traer(fuente.rss), fuente)
        .filter(i => { const h = horasDesde(i.fecha); return h === null || h <= MAX_HORAS; });
      if (items.length >= 5) return items.slice(0, 25);
      log(`[${fuente.nombre}] RSS con pocas noticias recientes (${items.length}); también reviso la portada.`);
      try {
        const extra = parsearPortada(await traer(fuente.url), fuente);
        const vistos = new Set(items.map(i => normalizarUrl(i.link)));
        return [...items, ...extra.filter(i => !vistos.has(normalizarUrl(i.link)))].slice(0, 40);
      } catch { if (items.length) return items; }
    } catch (e) {
      log(`[${fuente.nombre}] RSS falló (${e.message}); reviso la portada.`);
    }
  }
  try {
    return parsearPortada(await traer(fuente.url), fuente);
  } catch (e) {
    log(`[${fuente.nombre}] Portada falló: ${e.message}`);
    return [];
  }
}

// ── Artículo completo ─────────────────────────────────────────────────────
export function extraerArticulo(html, url) {
  const $ = cheerio.load(html);
  const meta = n => $(`meta[property="${n}"]`).attr('content') || $(`meta[name="${n}"]`).attr('content') || null;

  let fecha = meta('article:published_time') || meta('og:published_time') || meta('date') ||
    $('time[datetime]').first().attr('datetime') || null;
  if (!fecha) {
    $('script[type="application/ld+json"]').each((_, el) => {
      const m = $(el).text().match(/"datePublished"\s*:\s*"([^"]+)"/);
      if (m && !fecha) fecha = m[1];
    });
  }

  $('script, style, noscript, iframe, aside, nav, footer, header, form, figure figcaption, .related, .relacionadas, .share, .social, .ads, .publicidad, .newsletter, .comments').remove();
  const selectores = ['article .entry-content', '.entry-content', '.td-post-content', '.article-body', '.story-body', '.cuerpo', '.content-body', '[itemprop="articleBody"]', 'article', 'main'];
  let parrafos = [];
  for (const sel of selectores) {
    const ps = $(sel).first().find('p').map((_, p) => $(p).text().replace(/\s+/g, ' ').trim()).get();
    const buenos = ps.filter(t => t.length > 40);
    if (buenos.join(' ').length > 400) { parrafos = buenos; break; }
  }
  if (!parrafos.length) {
    parrafos = $('p').map((_, p) => $(p).text().replace(/\s+/g, ' ').trim()).get().filter(t => t.length > 60);
  }
  // Otras fotos del cuerpo de la nota (respaldo si la principal tiene marca de agua)
  const imagenes = [];
  const agregar = src => {
    if (!src) return;
    try { src = new URL(src.trim(), url).toString(); } catch { return; }
    if (/\.svg|\.gif|logo|avatar|icon|sprite|placeholder|pixel|banner|publicidad|ads?\//i.test(src)) return;
    if (!imagenes.includes(src)) imagenes.push(src);
  };
  agregar(meta('og:image')); agregar(meta('twitter:image'));
  const cuerpo = $(selectores.join(',')).first();
  (cuerpo.length ? cuerpo : $('body')).find('img').each((_, img) => {
    const el = $(img);
    const set = el.attr('data-srcset') || el.attr('srcset');
    const mayor = set ? set.split(',').map(x => x.trim().split(/\s+/)[0]).pop() : null;
    const w = Number(el.attr('width') || 0);
    if (w && w < 300) return;
    agregar(mayor || el.attr('data-src') || el.attr('data-lazy-src') || el.attr('src'));
  });

  // Quita líneas típicas de cierre/promoción
  parrafos = parrafos.filter(t => !/(síguenos|suscr[ií]bete|lee también|lea también|te puede interesar|whatsapp|derechos reservados)/i.test(t));

  return {
    url,
    titulo: limpiarHtml(meta('og:title') || $('h1').first().text()),
    descripcion: limpiarHtml(meta('og:description') || meta('description') || ''),
    imagen: meta('og:image') || meta('twitter:image') || null,
    imagenes: imagenes.slice(0, 8),
    fecha,
    texto: parrafos.join('\n\n').slice(0, 12000),
  };
}

// ── Departamentales ────────────────────────────────────────────────────────
const CATEGORIA_DEPTOS = env('AUTO_CATEGORIA_DEPARTAMENTALES', 'Departamentales');
const CATEGORIA_PORTADA = env('AUTO_CATEGORIA_PORTADA', 'Portada');
const CATEGORIA_DEPORTES = env('AUTO_CATEGORIA_DEPORTES', 'Deportes');
const DEPORTES_CADA_HORAS = Number(env('AUTO_DEPORTES_CADA_HORAS', '1'));   // 0 = desactivado
const DEPTOS_ZONA = env('AUTO_DEPARTAMENTOS', 'Atlántida,Yoro,Colón').split(',').map(d => d.trim()).filter(Boolean);
const quitarTildes = t => String(t || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
export function esDeptoZona(nota) {
  const deptos = DEPTOS_ZONA.map(quitarTildes);
  if (deptos.includes(quitarTildes(nota.departamento))) return true;
  // Respaldo: el dateline del primer párrafo ("Ciudad, Departamento: -")
  const dateline = quitarTildes(String(nota.cuerpo || '').split(':')[0]).slice(0, 80);
  return deptos.some(d => new RegExp(`(^|[ ,])${d}$`).test(dateline));
}

// ── WordPress ─────────────────────────────────────────────────────────────
async function getCategories() {
  const res = await fetch(`${WP_URL}/wp-json/wp/v2/categories?per_page=100&_fields=id,name`);
  if (!res.ok) throw new Error(`No se pudieron obtener categorías: ${res.status}`);
  return (await res.json()).map(c => ({ id: c.id, name: limpiarHtml(c.name) }));
}

// Últimos posts del sitio: títulos (para no repetir temas) y enlaces de origen ya usados
async function publicacionesRecientes() {
  const res = await fetch(`${WP_URL}/wp-json/wp/v2/posts?per_page=50&_fields=id,title,link,date,content`, {
    headers: { Authorization: wpAuth },
  });
  if (!res.ok) throw new Error(`No se pudieron leer los posts recientes: ${res.status}`);
  const posts = await res.json();
  const enlaces = new Set();
  for (const p of posts) {
    const html = p.content?.rendered || '';
    for (const m of html.matchAll(/href="([^"]+)"/g)) enlaces.add(normalizarUrl(m[1]));
    for (const m of html.matchAll(/autonoticias-origen:\s*(\S+)/g)) enlaces.add(normalizarUrl(m[1]));
  }
  return {
    titulos: posts.map(p => limpiarHtml(p.title.rendered)),
    enlaces,
  };
}

// Quita otras categorías (Internacionales, Nacionales, etc.) a las notas deportivas del robot
async function limpiarDeportes(categorias) {
  const dep = categorias.find(c => quitarTildes(c.name) === quitarTildes(CATEGORIA_DEPORTES));
  const por = categorias.find(c => quitarTildes(c.name) === quitarTildes(CATEGORIA_PORTADA));
  if (!dep) return;
  let arreglados = 0;
  for (let pagina = 1; pagina <= 5; pagina++) {
    const res = await fetch(`${WP_URL}/wp-json/wp/v2/posts?categories=${dep.id}&per_page=100&page=${pagina}&context=edit&_fields=id,categories,content`, { headers: { Authorization: wpAuth } });
    if (!res.ok) break;
    const posts = await res.json();
    if (!posts.length) break;
    for (const p of posts) {
      if (!String(p.content?.raw || '').includes('autonoticias-origen')) continue;   // solo notas del robot
      const nuevas = p.categories.filter(id => id === dep.id || id === por?.id);
      if (nuevas.length === p.categories.length) continue;
      const u = await fetch(`${WP_URL}/wp-json/wp/v2/posts/${p.id}`, {
        method: 'POST', headers: { Authorization: wpAuth, 'Content-Type': 'application/json' },
        body: JSON.stringify({ categories: nuevas }),
      });
      if (u.ok) arreglados++;
    }
    if (posts.length < 100) break;
  }
  log(`Limpieza deportes: ${arreglados} nota(s) dejadas solo en Deportes.`);
  if (arreglados) await avisar(`🧹 Quité Internacionales/Nacionales a ${arreglados} nota(s) de deportes. Ahora están solo en Deportes.`);
}

function esCuotaAgotada(e) {
  return /quota|RESOURCE_EXHAUSTED|per day/i.test(`${e?.message}`) && !/credit|billing/i.test(`${e?.message}`.replace(/check your plan and billing details/i, ''));
}

// Errores pasajeros de la IA (saturación, cortes): no vale la pena avisar, la próxima corrida reintenta
function esErrorTemporal(e) {
  // Falta de saldo o cuota agotada NO es pasajero: hay que avisar
  if (/credit|quota|billing|exceeded/i.test(`${e?.message}`)) return false;
  return /\b(429|500|502|503|504)\b|high demand|overloaded|UNAVAILABLE|timeout|ECONNRESET/i.test(`${e?.status} ${e?.message}`);
}

async function horasDesdeUltimoPost(categoriaId) {
  const res = await fetch(`${WP_URL}/wp-json/wp/v2/posts?categories=${categoriaId}&per_page=1&_fields=date_gmt`);
  if (!res.ok) return null;
  const [p] = await res.json();
  return p ? horasDesde(p.date_gmt + 'Z') : null;
}

async function extraerPalabrasClave(titulo, cuerpo) {
  const c = await openai.chat.completions.create({
    model: MODELO_RAPIDO,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'Extrae de 2 a 4 términos de búsqueda cortos que identifiquen el HECHO concreto (personas, instituciones, lugares, tema). Responde SOLO un JSON: {"terminos": ["..."]}.' },
      { role: 'user', content: `Título: ${titulo}\n\n${cuerpo.slice(0, 3000)}` },
    ],
  });
  const p = JSON.parse(c.choices[0].message.content);
  return Array.isArray(p.terminos) ? p.terminos.filter(Boolean) : [];
}

async function buscarPosibleDuplicado(titulo, cuerpo) {
  const consultas = [titulo, ...(await extraerPalabrasClave(titulo, cuerpo))];
  const porId = new Map();
  for (const q of consultas) {
    try {
      const res = await fetch(`${WP_URL}/wp-json/wp/v2/posts?search=${encodeURIComponent(q)}&per_page=4&_fields=id,title,link,date`);
      if (!res.ok) continue;
      for (const p of await res.json()) if (!porId.has(p.id)) porId.set(p.id, { titulo: limpiarHtml(p.title.rendered), link: p.link });
    } catch { /* seguimos */ }
  }
  const cands = [...porId.values()].slice(0, 10);
  if (!cands.length) return null;
  const c = await openai.chat.completions.create({
    model: MODELO_RAPIDO,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: 'Te doy una noticia nueva y títulos ya publicados. Responde SOLO un JSON: {"duplicado": true/false, "indice": N|null}: true solo si un título trata del MISMO hecho concreto (mismo suceso, personas y lugar).' },
      { role: 'user', content: JSON.stringify({ tituloNuevo: titulo, cuerpoNuevo: cuerpo.slice(0, 3000), publicados: cands.map(x => x.titulo) }) },
    ],
  });
  const p = JSON.parse(c.choices[0].message.content);
  return p.duplicado && cands[p.indice] ? cands[p.indice] : null;
}

// Descarga una foto y la pasa a JPEG (WordPress no acepta WebP/AVIF y X también lo prefiere)
async function prepararImagen(url) {
  const original = await traer(url, { como: 'buffer', timeout: 30000 });
  if (original.buffer.length < 5000) throw new Error('imagen demasiado pequeña');
  const img = sharp(original.buffer).rotate();
  const { width = 0, height = 0 } = await img.metadata();
  if (width && width < 400) throw new Error('imagen demasiado pequeña');
  if (width && height && (width / height > 3 || height / width > 2)) throw new Error('proporción rara (banner)');
  return img.resize({ width: 1600, withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 85, mozjpeg: true })
    .toBuffer();
}

// La IA mira la foto: ¿tiene logo o marca de agua de otro medio? ¿dónde?
async function revisarMarcaDeAgua(buffer) {
  const mini = await sharp(buffer).resize({ width: 768, withoutEnlargement: true }).jpeg({ quality: 80 }).toBuffer();
  const c = await openai.chat.completions.create({
    model: MODELO_RAPIDO,
    response_format: { type: 'json_object' },
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text:
          'Revisa esta foto de una noticia. ¿Tiene marca de agua, logo, nombre o sello de un medio de comunicación, ' +
          'canal de TV, periódico, página de redes sociales o agencia (ej. "El Heraldo", "HCH", "TN5", "Hondudiario", ' +
          'un @usuario, una URL)? También cuenta un cintillo/rótulo de TV con el logo del canal. NO cuentan: logos ' +
          'que son parte de la escena (camisetas, rótulos de tiendas, uniformes, vehículos oficiales, escudos de ' +
          'equipos, banderas). Responde SOLO un JSON: {"marca": true|false, "medio": "", ' +
          '"zona": "arriba-izquierda|arriba-derecha|abajo-izquierda|abajo-derecha|arriba|abajo|centro|toda"}' },
        { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${mini.toString('base64')}` } },
      ],
    }],
  });
  return JSON.parse(c.choices[0].message.content);
}

// Si la marca está en una orilla o esquina, se recorta esa franja
async function recortarMarca(buffer, zona) {
  const { width, height } = await sharp(buffer).metadata();
  const fx = Math.round(width * 0.2), fy = Math.round(height * 0.2);
  let left = 0, top = 0, w = width, h = height;
  if (/arriba/.test(zona)) { top = fy; h -= fy; }
  if (/abajo/.test(zona)) { h -= fy; }
  if (/izquierda/.test(zona)) { left = fx; w -= fx; }
  if (/derecha/.test(zona)) { w -= fx; }
  if (w === width && h === height) return null;   // centro o toda: no se puede recortar
  return sharp(buffer).extract({ left, top, width: w, height: h }).jpeg({ quality: 85 }).toBuffer();
}

// Prueba las fotos disponibles y devuelve la primera sin marca de agua de otro medio
let primeraConMarca = null;   // foto original: se usa si todas tienen marca de agua
async function elegirImagenLimpia(urls) {
  primeraConMarca = null;
  for (const url of urls.slice(0, 3)) {
    let buffer;
    try { buffer = await prepararImagen(url); } catch (e) { log('Foto descartada:', e.message); continue; }
    primeraConMarca ??= buffer;
    if (!REVISAR_MARCA) return buffer;
    try {
      const r = await revisarMarcaDeAgua(buffer);
      if (!r.marca) return buffer;
      log(`Foto con marca de agua${r.medio ? ` (${r.medio})` : ''} en ${r.zona}; busco otra.`);
      const recortada = await recortarMarca(buffer, r.zona || '');
      if (recortada) {
        const r2 = await revisarMarcaDeAgua(recortada);
        if (!r2.marca) { log('Marca de agua eliminada recortando la orilla.'); return recortada; }
      }
    } catch (e) {
      log('No pude revisar la foto:', e.message);   // si la IA falla, mejor no arriesgar
    }
  }
  return null;
}

async function subirImagen(buffer, credito) {
  const tipo = 'image/jpeg';
  const ext = 'jpg';
  const nombre = `auto-${Date.now()}.${ext}`;
  const form = new FormData();
  form.append('file', buffer, { filename: nombre, contentType: tipo || `image/${ext}` });
  const res = await fetch(`${WP_URL}/wp-json/wp/v2/media`, {
    method: 'POST',
    headers: { Authorization: wpAuth, 'Content-Disposition': `attachment; filename="${nombre}"`, ...form.getHeaders() },
    body: form,
  });
  if (!res.ok) throw new Error(`subiendo imagen: ${res.status} ${await res.text()}`);
  const data = await res.json();
  const extra = { buffer, tipo: (tipo || `image/${ext}`).split(';')[0] };
  if (!credito) return { id: data.id, url: data.source_url, ...extra };
  // Pie de foto con crédito
  await fetch(`${WP_URL}/wp-json/wp/v2/media/${data.id}`, {
    method: 'POST',
    headers: { Authorization: wpAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ caption: credito, alt_text: credito }),
  }).catch(() => {});
  return { id: data.id, url: data.source_url, ...extra };
}

async function crearPost({ titulo, descripcion, cuerpoHtml, categoriaIds, mediaId }) {
  const res = await fetch(`${WP_URL}/wp-json/wp/v2/posts`, {
    method: 'POST',
    headers: { Authorization: wpAuth, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      title: titulo,
      excerpt: descripcion,
      content: cuerpoHtml,
      status: ESTADO,
      categories: categoriaIds,
      ...(mediaId ? { featured_media: mediaId } : {}),
      ...(AUTOR_ID ? { author: AUTOR_ID } : {}),
    }),
  });
  if (!res.ok) throw new Error(`creando post: ${res.status} ${await res.text()}`);
  return res.json();
}

// ── IA ────────────────────────────────────────────────────────────────────
async function elegirNoticias(candidatos, titulosPublicados, cuantas, { deportes = false } = {}) {
  const c = await openai.chat.completions.create({
    model: MODELO_RAPIDO,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content: deportes ? (
          'Eres el editor de DEPORTES de colonaldia.hn, periódico regional de Tocoa, Colón, Honduras. ' +
          `Hoy es ${fechaHoy()}. De la lista, elige SOLO noticias deportivas, las más atractivas para el público ` +
          'hondureño, en orden de prioridad: 1) Selección de Honduras y legionarios hondureños; 2) Liga Nacional ' +
          '(Olimpia, Motagua, Real España, Marathón, Victoria, Platense, Vida, Génesis, Olancho FC, Lobos UPNFM, etc.) ' +
          'y equipos de la zona norte/Atlántico; 3) fútbol internacional de gran interés (Champions, LaLiga, Premier, ' +
          'MLS, Mundial, Messi, Real Madrid, Barcelona), NBA, MLB, boxeo. ' +
          'EXCLUYE opinión, galerías, videos sin texto, apuestas y temas de "ya_publicado". No repitas el mismo hecho. ' +
          `Devuelve hasta ${cuantas} índices. Responde SOLO un JSON: {"elegidos": [i, j, ...]}.`
        ) : (
          'Eres el editor de colonaldia.hn, periódico regional de Tocoa, Colón, Honduras. ' +
          `Hoy es ${fechaHoy()}. De la lista de titulares de otros medios, elige las noticias más valiosas para ` +
          'publicar ahora, en orden de prioridad. Prioriza: 1) hechos en Colón, Atlántida, Islas de la Bahía, ' +
          'Gracias a Dios, Yoro u Olancho; 2) noticias nacionales de alto interés (gobierno, economía, precios, ' +
          'clima y emergencias, seguridad, salud, educación, servicios públicos). ' +
          'EXCLUYE: columnas de opinión, editoriales, horóscopos, farándula, contenido patrocinado, galerías, ' +
          'videos sin texto, deportes (tienen su propia selección), notas internacionales sin relación con Honduras, notas viejas, ' +
          'y cualquier tema que ya aparezca en la lista "ya_publicado". No elijas dos titulares sobre el mismo hecho. ' +
          `Devuelve hasta ${cuantas} índices. Responde SOLO un JSON: {"elegidos": [i, j, ...]}.`
        ),
      },
      {
        role: 'user',
        content: JSON.stringify({
          ya_publicado: titulosPublicados.slice(0, 40),
          candidatos: candidatos.map((x, i) => ({ i, medio: x.fuente, titulo: x.titulo, fecha: x.fecha })),
        }),
      },
    ],
  });
  const p = JSON.parse(c.choices[0].message.content);
  return (Array.isArray(p.elegidos) ? p.elegidos : []).map(Number).filter(i => candidatos[i]);
}

async function redactar(articulo, fuente, categorias) {
  const c = await openai.chat.completions.create({
    model: MODELO_PRINCIPAL,
    response_format: { type: 'json_object' },
    messages: [
      {
        role: 'system',
        content:
          'Eres redactor de colonaldia.hn, periódico regional con sede en Tocoa, Colón, Honduras. ' +
          `Hoy es ${fechaHoy()}. Te doy una noticia publicada por ${fuente}. Escríbela como nota propia del ` +
          'periódico, con estas reglas obligatorias:\n' +
          '- Reescribe TODO con tus propias palabras y tu propia estructura. No copies frases ni párrafos del original. ' +
          'Las citas textuales de personas se pueden mantener entre comillas, atribuidas a quien las dijo (máximo 2).\n' +
          '- Usa SOLO los datos del texto original. No inventes nombres, cifras, fechas, lugares ni declaraciones. ' +
          'No agregues contexto que no esté en el original.\n' +
          '- Atribuye lo delicado (víctimas, causas, acusaciones): "según la Policía", "informaron las autoridades". ' +
          'Personas señaladas de delitos: "presunto", "supuesto".\n' +
          '- Tono afirmativo, claro, sin adornos. Primer párrafo: qué pasó, quién, dónde y cuándo. 3 a 7 párrafos.\n' +
          '- No menciones al otro medio dentro del texto (el crédito se agrega aparte).\n' +
          '- Determina el lugar real del hecho a partir del texto. El primer párrafo empieza con un dateline:\n' +
          '  · Municipio o ciudad concreta: "Municipio, Departamento: -" (ej. "Tocoa, Colón: -", "Tegucigalpa, Francisco Morazán: -").\n' +
          '  · Si la noticia habla del departamento en general (sin municipio concreto): solo "Departamento: -" ' +
          '(ej. "Francisco Morazán: -", "Colón: -"). NUNCA repitas el departamento como si fuera ciudad ("Colón, Colón" está MAL).\n' +
          '  · Hecho nacional: "Honduras: -". Fuera de Honduras: "Ciudad, País: -".\n' +
          '  · El municipio debe pertenecer a ese departamento según esta lista oficial:\n' + textoParaPrompt() + '\n' +
          '- Si el texto original está incompleto, es publicidad, opinión o no es una noticia, responde {"apta": false, "motivo": "..."}.\n\n' +
          'Si es apta, responde SOLO un JSON con: "apta": true, ' +
          '"titulo" (informativo y concreto, distinto al original, sin comillas), ' +
          '"subtitulo" (bajada corta que amplía el título), ' +
          '"descripcion" (1-2 frases para SEO/redes), ' +
          '"cuerpo" (párrafos separados por doble salto de línea), ' +
          '"departamento" (departamento de Honduras donde ocurrió el hecho, sin tilde ni acentos opcionales, ej. "Colón", "Atlántida"; "" si es nacional o de otro país), ' +
          '"portada" (true SOLO si es una noticia muy relevante que merece estar en la portada del periódico: ' +
          'hechos graves o de alto impacto en Colón, Atlántida o Yoro; emergencias, desastres o alertas; muertes ' +
          'violentas o capturas importantes en la zona; decisiones del gobierno, precios, combustibles, salarios o ' +
          'servicios que afectan a mucha gente; noticias nacionales de primer nivel. false para notas menores, ' +
          'deportes rutinarios, farándula, internacionales sin impacto en Honduras o temas de poco interés), ' +
          '(Si la noticia es de deportes, su única categoría es "Deportes", aunque sea de otro país.) ' +
          `"categorias" (1 a 3 nombres EXACTOS de esta lista: ${categorias.filter(x => quitarTildes(x.name) !== quitarTildes(CATEGORIA_PORTADA)).map(x => x.name).join(', ')}).`,
      },
      {
        role: 'user',
        content: `TÍTULO ORIGINAL: ${articulo.titulo}\nFECHA: ${articulo.fecha || 'desconocida'}\n\nTEXTO ORIGINAL:\n${articulo.texto}`,
      },
    ],
  });
  return JSON.parse(c.choices[0].message.content);
}

async function redactarTuit({ titulo, descripcion }) {
  const c = await openai.chat.completions.create({
    model: MODELO_RAPIDO,
    messages: [
      { role: 'system', content: 'Escribe un tuit informativo (máximo 260 caracteres) para la cuenta de Más Televisión de Colón sobre esta noticia. Sin enlaces, sin hashtags excesivos (máximo 1), sin emojis de más. Responde solo el texto del tuit.' },
      { role: 'user', content: `${titulo}\n\n${descripcion}` },
    ],
  });
  return c.choices[0].message.content.trim().replace(/https?:\/\/\S+/g, '').slice(0, 275);
}

// ── Avisos por Telegram ───────────────────────────────────────────────────
async function avisar(html) {
  if (!TELEGRAM_BOT_TOKEN || !ALLOWED_CHAT_ID) return;
  const chatId = ALLOWED_CHAT_ID.split(',')[0].trim();
  try {
    await fetch(`https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, text: html.slice(0, 4000), parse_mode: 'HTML', disable_web_page_preview: false }),
    });
  } catch (e) { log('No se pudo avisar por Telegram:', e.message); }
}

// ── Proceso principal ─────────────────────────────────────────────────────
async function procesarCandidato(cand, categorias, enlacesUsados, { ignorarAntiguedad = false, categoriaExtra = null } = {}) {
  const html = await traer(cand.link);
  const art = extraerArticulo(html, cand.link);

  if (art.texto.length < 400) return { saltar: 'texto muy corto o detrás de un muro de pago' };
  const temaEx = temaExcluido(cand.fuente, cand.titulo, art.titulo, art.texto);
  if (temaEx) return { saltar: `${cand.fuente} no se usa para este tema ("${temaEx}")` };
  const h = horasDesde(art.fecha);
  if (!ignorarAntiguedad && h !== null && h > MAX_HORAS) return { saltar: `es de hace ${Math.round(h)} horas` };
  if (enlacesUsados.has(normalizarUrl(art.url))) return { saltar: 'ya publicada (mismo enlace)' };

  const nota = await redactar(art, cand.fuente, categorias);
  if (!nota.apta) return { saltar: `la IA la descartó: ${nota.motivo || 'no apta'}` };

  const dup = await buscarPosibleDuplicado(nota.titulo, nota.cuerpo);
  if (dup) return { saltar: `ya existe en el sitio: "${dup.titulo}"` };

  // Corrige el lugar: sin repetir departamento y con el departamento correcto del municipio
  const fix = corregirDateline(nota.cuerpo);
  nota.cuerpo = fix.cuerpo;
  if (fix.departamento) nota.departamento = fix.departamento;

  const nombres = Array.isArray(nota.categorias) ? nota.categorias : [nota.categorias].filter(Boolean);
  let catIds = nombres.map(n => categorias.find(c => c.name.toLowerCase() === String(n).toLowerCase())?.id).filter(Boolean);
  if (!catIds.length) catIds = [categorias[0].id];

  // La IA no elige "Portada" por su cuenta: solo entra si la marcó como relevante
  const portadaCat = categorias.find(c => quitarTildes(c.name) === quitarTildes(CATEGORIA_PORTADA));
  if (portadaCat) catIds = catIds.filter(id => id !== portadaCat.id);
  if (portadaCat && (nota.portada === true || nota.portada === 'true')) catIds.push(portadaCat.id);
  if (!catIds.length) catIds = [categorias[0].id];

  if (categoriaExtra && !catIds.includes(categoriaExtra)) catIds.push(categoriaExtra);

  // Las notas deportivas van SOLO en Deportes (y Portada si aplica), nunca en Internacionales/Nacionales
  const catDeportes = categorias.find(c => quitarTildes(c.name) === quitarTildes(CATEGORIA_DEPORTES));
  const esDeporte = catDeportes && catIds.includes(catDeportes.id);
  if (esDeporte) catIds = catIds.filter(id => id === catDeportes.id || id === portadaCat?.id);

  // Noticias de los departamentos de la zona → también en "Departamentales"
  if (!esDeporte && esDeptoZona(nota)) {
    const dep = categorias.find(c => quitarTildes(c.name) === quitarTildes(CATEGORIA_DEPTOS));
    if (dep && !catIds.includes(dep.id)) catIds.push(dep.id);
  }

  const credito = `Con información de <a href="${esc(art.url)}" target="_blank" rel="noopener">${esc(cand.fuente)}</a>.`;
  const parrafos = String(nota.cuerpo).split(/\n{2,}/).map(p => p.trim()).filter(Boolean);
  const cuerpoHtml =
    (nota.subtitulo ? `<p><em>${esc(nota.subtitulo)}</em></p>` : '') +
    parrafos.map(p => `<p>${esc(p)}</p>`).join('') +
    (MOSTRAR_FUENTE ? `<p><small>${credito}</small></p>` : '') +
    // Marca interna (no se ve en la página) para no repetir la misma nota
    `<!-- autonoticias-origen: ${art.url} -->`;

  if (MODO_PRUEBA) {
    return { prueba: true, nota, fuente: cand.fuente, origen: art.url, imagen: art.imagen || cand.imagen };
  }

  let mediaId = null;
  let foto = null;
  if (USAR_IMAGEN) {
    const urls = [...new Set([...(art.imagenes || []), art.imagen, cand.imagen].filter(Boolean))];
    try {
      let imagen = await elegirImagenLimpia(urls);
      let credito = MOSTRAR_FUENTE ? `Foto: ${cand.fuente}` : null;
      if (!imagen && primeraConMarca) {
        // La foto es obligatoria: si todas tienen marca de agua, se usa la original
        imagen = primeraConMarca;
        log('Sin foto limpia: uso la foto original (con marca de agua).');
      }
      if (!imagen) throw new Error('ninguna foto se pudo descargar');
      foto = await subirImagen(imagen, credito);
      mediaId = foto.id;
    } catch (e) { log('Imagen no subida:', e.message); }
  }
  // Sin foto no se publica: es obligatoria
  if (USAR_IMAGEN && !mediaId) return { saltar: 'no se pudo subir ninguna imagen' };

  const post = await crearPost({ titulo: nota.titulo, descripcion: nota.descripcion, cuerpoHtml, categoriaIds: catIds, mediaId });
  enlacesUsados.add(normalizarUrl(art.url));

  let tuit = null;
  if (PUBLICAR_X && ESTADO === 'publish') {
    try {
      const { X_API_KEY, X_API_SECRET, X_ACCESS_TOKEN, X_ACCESS_SECRET } = process.env;
      if (X_API_KEY && X_API_SECRET && X_ACCESS_TOKEN && X_ACCESS_SECRET) {
        const x = new TwitterApi({ appKey: X_API_KEY, appSecret: X_API_SECRET, accessToken: X_ACCESS_TOKEN, accessSecret: X_ACCESS_SECRET }).readWrite;
        tuit = await redactarTuit(nota);
        let mediaIds;
        if (foto?.buffer) {
          try {
            const tipoX = /png|webp|gif/.test(foto.tipo) ? foto.tipo : 'image/jpeg';
            mediaIds = [await x.v2.uploadMedia(foto.buffer, { media_type: tipoX })];
          } catch (e) { log('Foto no subida a X:', e.message); }
        }
        await x.v2.tweet({ text: tuit, ...(mediaIds ? { media: { media_ids: mediaIds } } : {}) });
      }
    } catch (e) { log('No se pudo publicar en X:', e.message); tuit = null; }
  }

  return { publicado: true, post, nota, fuente: cand.fuente, tuit };
}

async function main() {
  const requeridas = [USAR_GEMINI ? 'GEMINI_API_KEY' : 'OPENAI_API_KEY', 'WP_URL', 'WP_USER', 'WP_APP_PASSWORD', 'TELEGRAM_BOT_TOKEN', 'ALLOWED_CHAT_ID'];
  const faltan = requeridas.filter(k => !(process.env[k] || '').trim());
  if (faltan.length) {
    const parecidas = Object.keys(process.env).filter(k => /OPENAI|GEMINI|WP_|TELEGRAM|ALLOWED/i.test(k));
    console.error(`Faltan variables: ${faltan.join(', ')}. Nombres que sí existen: ${parecidas.join(', ') || '(ninguno)'}`);
    if (faltan.some(k => ['OPENAI_API_KEY', 'GEMINI_API_KEY', 'WP_URL', 'WP_USER', 'WP_APP_PASSWORD'].includes(k))) process.exit(1);
  }
  openai = USAR_GEMINI
    ? new OpenAI({ apiKey: process.env.GEMINI_API_KEY, baseURL: 'https://generativelanguage.googleapis.com/v1beta/openai/', maxRetries: 4 })
    : new OpenAI({ apiKey: OPENAI_API_KEY });
  log(`IA: ${USAR_GEMINI ? 'Gemini' : 'OpenAI'} (${MODELO_PRINCIPAL} / ${MODELO_RAPIDO})`);

  // Si un modelo de Gemini está saturado (503) o no existe, probamos con otros modelos
  if (USAR_GEMINI) {
    const respaldo = env('GEMINI_MODELOS_RESPALDO', 'gemini-3.5-flash,gemini-flash-latest,gemini-flash-lite-latest')
      .split(',').map(m => m.trim()).filter(Boolean);
    const original = openai.chat.completions.create.bind(openai.chat.completions);
    const modelosAgotados = new Set();
    openai.chat.completions.create = async (params, opts) => {
      const modelos = [params.model, ...respaldo.filter(m => m !== params.model)].filter(m => !modelosAgotados.has(m));
      if (!modelos.length) throw new Error('quota: todos los modelos de Gemini sin cuota diaria (RESOURCE_EXHAUSTED)');
      let ultimo;
      for (const modelo of modelos) {
        try {
          // Sin reintentos internos: si un modelo falla pasamos rápido al siguiente
          return await original({ ...params, model: modelo }, { ...opts, maxRetries: modelo === modelos.at(-1) ? 2 : 0 });
        } catch (e) {
          ultimo = e;
          // Saturado, inexistente o sin cuota diaria (cada modelo tiene su propia cuota gratis): probar otro
          if (!esErrorTemporal(e) && !esCuotaAgotada(e) && !/404|not.?found|no longer available/i.test(`${e.status} ${e.message}`)) throw e;
          if (esCuotaAgotada(e)) modelosAgotados.add(modelo);   // no volver a intentarlo en esta corrida
          log(`Modelo ${modelo} no disponible (${String(e.message).slice(0, 70)}); pruebo otro.`);
        }
      }
      throw ultimo;
    };
  }
  wpAuth = 'Basic ' + Buffer.from(`${WP_USER}:${WP_APP_PASSWORD}`).toString('base64');

  if (!FORZAR && !FORZAR_NOTA && !dentroDeHorario()) {
    log(`Fuera de horario (${HORARIO} hora de Honduras, ahora ${horaHonduras()}h). No publico.`);
    return;
  }
  log(`Inicio. Meta: ${NOTICIAS_POR_CORRIDA} noticia(s). ${MODO_PRUEBA ? 'MODO PRUEBA (no publica).' : ''}`);

  const [categorias, recientes] = await Promise.all([getCategories(), publicacionesRecientes()]);

  if (esSi(env('AUTO_LIMPIAR_DEPORTES', 'no'))) await limpiarDeportes(categorias);

  const fuentes = leerFuentes();
  const listas = await Promise.all(fuentes.map(candidatosDeFuente));
  listas.forEach((l, i) => log(`[${fuentes[i].nombre}] ${l.length} titulares`));
  const candidatos = listas.flat()
    .filter(c => !recientes.enlaces.has(normalizarUrl(c.link)))
    .filter(c => {
      const tema = temaExcluido(c.fuente, c.titulo, c.link.replace(/[-/_.]/g, ' ').toUpperCase());
      if (tema) log(`Excluida (${c.fuente}, tema "${tema}"): ${c.titulo}`);
      return !tema;
    });
  if (!candidatos.length) {
    log('No hay titulares nuevos.');
    return;
  }

  // La IA ordena por relevancia; pedimos de más por si algunos se descartan.
  let orden;
  const forzada = FORZAR_NOTA.toLowerCase();
  if (forzada) {
    const i = candidatos.findIndex(c => c.titulo.toLowerCase().includes(forzada) || c.link.toLowerCase().includes(forzada));
    if (i === -1) {
      log(`AUTO_FORZAR_NOTA: no encontré "${FORZAR_NOTA}" entre los titulares (o ya está publicada).`);
      await avisar(`🧪 No encontré la noticia "${esc(FORZAR_NOTA)}" en las portadas, o ya está publicada en el sitio.`);
      return;
    }
    orden = [i];
    log('AUTO_FORZAR_NOTA:', candidatos[i].titulo, candidatos[i].link);
  } else {
    orden = await elegirNoticias(candidatos, recientes.titulos, NOTICIAS_POR_CORRIDA * 4);
  }
  log(`La IA preseleccionó ${orden.length}: ${orden.map(i => candidatos[i].titulo).join(' | ')}`);

  const hechos = [];
  const saltadas = [];
  const procesarLista = async (orden, limite, extra = {}) => {
  let hechosAqui = 0;
  for (const i of orden) {
    if (hechosAqui >= limite) break;
    const cand = candidatos[i];
    try {
      const r = await procesarCandidato(cand, categorias, recientes.enlaces, { ignorarAntiguedad: !!forzada, ...extra });
      if (r.saltar) { saltadas.push(`${cand.titulo} — ${r.saltar}`); log('Saltada:', cand.titulo, '→', r.saltar); continue; }
      hechos.push(r);
      hechosAqui++;
      if (r.prueba) {
        log('PRUEBA:', r.nota.titulo);
        await avisar(
          `🧪 <b>Prueba (no publicada)</b>\n\n<b>${esc(r.nota.titulo)}</b>\n<i>${esc(r.nota.subtitulo || '')}</i>\n\n` +
          `${esc(String(r.nota.cuerpo).slice(0, 2500))}\n\nOrigen: ${esc(r.fuente)} — ${esc(r.origen)}`,
        );
      } else {
        log('Publicada:', r.post.link);
        await avisar(
          `🤖 <b>Publicada automáticamente</b>${ESTADO === 'draft' ? ' (borrador)' : ''}\n\n<b>${esc(r.nota.titulo)}</b>\n` +
          `${esc(r.post.link)}\n\nFuente: ${esc(r.fuente)}${r.nota.portada === true || r.nota.portada === 'true' ? '\n⭐ En Portada' : ''}${r.tuit ? '\n🐦 También en X' : ''}`,
        );
      }
    } catch (e) {
      saltadas.push(`${cand.titulo} — error: ${e.message}`);
      log('Error con', cand.link, e.message);
    }
  }
  };

  await procesarLista(orden, NOTICIAS_POR_CORRIDA);

  // ── Deportes: una nota deportiva si hace rato que no se publica ninguna ──
  if (!forzada && DEPORTES_CADA_HORAS > 0) {
    try {
      const catDep = categorias.find(c => quitarTildes(c.name) === quitarTildes(CATEGORIA_DEPORTES));
      const horas = catDep ? await horasDesdeUltimoPost(catDep.id) : 0;
      if (!catDep) log(`No existe la categoría "${CATEGORIA_DEPORTES}"; omito deportes.`);
      else if (horas !== null && horas < DEPORTES_CADA_HORAS) log(`Deportes: última nota hace ${horas.toFixed(1)} h; espero.`);
      else {
        const usados = new Set(hechos.map(h => h.origen || h.post?.link));
        const ordenDep = (await elegirNoticias(candidatos, recientes.titulos, 4, { deportes: true }))
          .filter(i => !usados.has(candidatos[i].link));
        log(`Deportes preseleccionados: ${ordenDep.map(i => candidatos[i].titulo).join(' | ')}`);
        await procesarLista(ordenDep, 1, { categoriaExtra: catDep.id });
      }
    } catch (e) { log('Deportes: error', e.message); }
  }

  log(`Fin. ${hechos.length} ${MODO_PRUEBA ? 'redactada(s) en prueba' : 'publicada(s)'}, ${saltadas.length} saltada(s).`);
  // Solo avisa si no publicó nada por errores (no por falta de noticias nuevas)
  const errores = saltadas.filter(x => x.includes(' — error: ') && !esErrorTemporal({ message: x }));
  if (!hechos.length && errores.length) {
    await avisar(`⚠️ Autonoticias: no pude publicar por errores.\n\n${esc(errores.slice(0, 6).join('\n'))}`);
  }
}

// Solo corre si se ejecuta directamente (permite importar funciones en pruebas)
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(async e => {
    console.error(e);
    if (esCuotaAgotada(e)) {
      // Sin cuota: avisar solo una vez cada 3 horas, no en cada corrida
      const ahora = new Date();
      if (ahora.getUTCHours() % 3 === 0 && ahora.getUTCMinutes() < 20)
        await avisar('⚠️ Autonoticias: se acabó la cuota gratis diaria de Gemini en todos los modelos. Se reanuda solo cuando Google la reinicie.');
    } else if (!esErrorTemporal(e)) await avisar(`⚠️ Autonoticias falló: ${esc(String(e.message).slice(0, 500))}`);
    process.exit(1);
  });
}
