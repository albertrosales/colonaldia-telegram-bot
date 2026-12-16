// Genera una imagen de portada con la marca de Colón al Día cuando la nota no tiene
// una foto utilizable (sin marca de agua de otros medios). El texto se dibuja como
// trazos (opentype.js), así no depende de fuentes instaladas en el servidor.
import opentype from 'opentype.js';
import sharp from 'sharp';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const dir = path.dirname(fileURLToPath(import.meta.url));
const cargar = f => { const b = fs.readFileSync(path.join(dir, 'fuentes', f)); return opentype.parse(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength)); };
const F = {
  titulo: cargar('Poppins_800ExtraBold.ttf'),
  marca: cargar('Poppins_700Bold.ttf'),
  texto: cargar('Poppins_600SemiBold.ttf'),
};

const W = 1600, H = 900;
const AZUL = '#0a1f6e', AZUL_OSCURO = '#04103f', ROJO = '#d91f26';

function ancho(fuente, texto, tam) { return fuente.getAdvanceWidth(texto, tam); }

function trazo(fuente, texto, x, y, tam, color) {
  const p = fuente.getPath(texto, x, y, tam);
  return `<path d="${p.toPathData(2)}" fill="${color}"/>`;
}

// Parte el título en líneas que caben en el ancho, bajando el tamaño si hace falta
function acomodar(texto, maxAncho, maxLineas) {
  const palabras = String(texto).replace(/\s+/g, ' ').trim().split(' ');
  for (let tam = 86; tam >= 46; tam -= 4) {
    const lineas = [];
    let actual = '';
    for (const w of palabras) {
      const prueba = actual ? `${actual} ${w}` : w;
      if (ancho(F.titulo, prueba, tam) <= maxAncho) actual = prueba;
      else { if (actual) lineas.push(actual); actual = w; }
    }
    if (actual) lineas.push(actual);
    if (lineas.length <= maxLineas) return { tam, lineas };
  }
  // Muy largo: recorta con puntos suspensivos
  const tam = 46, lineas = [];
  let actual = '';
  for (const w of palabras) {
    const prueba = actual ? `${actual} ${w}` : w;
    if (ancho(F.titulo, prueba, tam) <= maxAncho) actual = prueba;
    else { lineas.push(actual); actual = w; if (lineas.length === maxLineas) break; }
  }
  if (lineas.length < maxLineas && actual) lineas.push(actual);
  lineas[lineas.length - 1] = lineas[lineas.length - 1].replace(/[,.;:]?$/, '…');
  return { tam, lineas: lineas.slice(0, maxLineas) };
}

/**
 * @param {string} titulo
 * @param {string} categoria  ej. "Sucesos"
 * @param {Buffer|null} fondo  foto (aunque tenga marca de agua): se usa muy desenfocada de fondo
 */
export async function crearPortada(titulo, categoria = '', fondo = null) {
  const margen = 110;
  const { tam, lineas } = acomodar(titulo, W - margen * 2, 4);
  const alto = tam * 1.18;
  const bloque = lineas.length * alto;
  const y0 = Math.round(H / 2 - bloque / 2 + tam * 0.85) + 30;

  const cat = String(categoria || 'Noticias').toUpperCase();
  const tamCat = 30;
  const anchoCat = ancho(F.texto, cat, tamCat) + 48;
  const yCat = y0 - tam - 42;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="${AZUL}" stop-opacity="${fondo ? 0.82 : 1}"/>
      <stop offset="1" stop-color="${AZUL_OSCURO}" stop-opacity="${fondo ? 0.92 : 1}"/>
    </linearGradient>
  </defs>
  <rect width="${W}" height="${H}" fill="url(#g)"/>
  <rect x="0" y="0" width="${W}" height="14" fill="${ROJO}"/>
  ${trazo(F.marca, 'Colón al Día', margen, 120, 54, '#ffffff')}
  ${trazo(F.texto, 'EL PRIMER PERIÓDICO DIGITAL DE COLÓN', margen + 2, 160, 20, '#c9d3ff')}
  <rect x="${margen}" y="${yCat - tamCat - 14}" width="${anchoCat}" height="${tamCat + 28}" rx="6" fill="${ROJO}"/>
  ${trazo(F.texto, cat, margen + 24, yCat, tamCat, '#ffffff')}
  ${lineas.map((l, i) => trazo(F.titulo, l, margen, y0 + i * alto, tam, '#ffffff')).join('\n  ')}
  <rect x="0" y="${H - 86}" width="${W}" height="86" fill="#000000" fill-opacity="0.35"/>
  ${trazo(F.texto, 'colonaldia.hn', margen, H - 32, 30, '#ffffff')}
</svg>`;

  let base;
  if (fondo) {
    // Desenfoque fuerte: la marca de agua de la foto original queda ilegible
    base = await sharp(fondo).resize(W, H, { fit: 'cover' }).blur(40).modulate({ brightness: 0.7 }).toBuffer();
  } else {
    base = await sharp({ create: { width: W, height: H, channels: 3, background: AZUL } }).png().toBuffer();
  }
  return sharp(base).composite([{ input: Buffer.from(svg) }]).jpeg({ quality: 88, mozjpeg: true }).toBuffer();
}
