/**
 * Descarga automática de feeds GTFS desde el Punto de Acceso Nacional (NAP)
 * del Ministerio de Transportes y Movilidad Sostenible (nap.transportes.gob.es).
 *
 * Conjuntos de datos oficiales de Granada:
 *   - metro       -> ConjuntoDato 1370
 *   - urbano      -> ConjuntoDato 1367
 *   - interurbano -> ConjuntoDato 1365
 *
 * Uso:
 *   NAP_API_KEY="tu-clave" node scripts/fetch-nap-gtfs.mjs [--force] [--optional]
 */

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const GTFS_DIR = path.join(ROOT, 'gtfs');
const OUT_DIR = path.join(ROOT, 'public', 'data');
const STATE_PATH = path.join(GTFS_DIR, 'nap-state.json');

const NAP_BASE = 'https://nap.transportes.gob.es/api';

const GRANADA_DATASETS = [
  { mode: 'metro', conjuntoDatoId: 1370, label: 'Metro de Granada' },
  { mode: 'urbano', conjuntoDatoId: 1367, label: 'Bus Urbano de Granada' },
  { mode: 'interurbano', conjuntoDatoId: 1365, label: 'Bus Interurbano / CTAGR' },
];

function readDotEnvKey(keyName) {
  const envPath = path.join(ROOT, '.env');
  if (!fs.existsSync(envPath)) return '';
  const content = fs.readFileSync(envPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx === -1) continue;
    const k = line.slice(0, eqIdx).trim();
    if (k !== keyName) continue;
    return line.slice(eqIdx + 1).trim().replace(/^['"]|['"]$/g, '');
  }
  return '';
}

function writeGithubOutput(key, value) {
  const outputFile = process.env.GITHUB_OUTPUT;
  if (!outputFile) return;
  fs.appendFileSync(outputFile, `${key}=${value}\n`, 'utf8');
}

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { updatedAt: null, datasets: {} };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
    return {
      updatedAt: parsed?.updatedAt || null,
      datasets: parsed?.datasets && typeof parsed.datasets === 'object' ? parsed.datasets : {},
    };
  } catch {
    return { updatedAt: null, datasets: {} };
  }
}

function saveState(state) {
  fs.mkdirSync(GTFS_DIR, { recursive: true });
  fs.writeFileSync(STATE_PATH, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
}

function hasProcessedSchedules() {
  const schedulesPath = path.join(OUT_DIR, 'schedules.json');
  const networkPath = path.join(OUT_DIR, 'network.json');
  if (!fs.existsSync(networkPath) || !fs.existsSync(schedulesPath)) return false;
  try {
    const stat = fs.statSync(schedulesPath);
    return stat.size > 16;
  } catch {
    return false;
  }
}

async function napFetchJson(endpointPath, apiKey) {
  const url = `${NAP_BASE}${endpointPath}`;
  const res = await fetch(url, {
    headers: {
      ApiKey: apiKey,
      accept: 'application/json',
    },
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`NAP API HTTP ${res.status} en ${endpointPath}: ${body.slice(0, 200)}`);
  }
  return res.json();
}

function normalizeFileCandidate(rawFile, fallbackDatasetId) {
  if (!rawFile || typeof rawFile !== 'object') return null;
  const ficheroId = Number(
    rawFile.ficheroId ?? rawFile.idFichero ?? rawFile.fileId ?? rawFile.id
  );
  if (!Number.isFinite(ficheroId) || ficheroId <= 0) return null;

  const nombreFichero = String(
    rawFile.nombreFichero ?? rawFile.nombre ?? rawFile.fileName ?? ''
  ).trim();
  const tipoFichero = String(
    rawFile.tipoFichero ?? rawFile.tipo ?? rawFile.formato ?? ''
  ).trim();
  const fechaActualizacion = String(
    rawFile.fechaActualizacion ??
      rawFile.fechaModificacion ??
      rawFile.fechaCreacion ??
      rawFile.updatedAt ??
      ''
  ).trim();
  const urlDescargaDirecta = String(
    rawFile.urlDescargaDirecta ?? rawFile.downloadUrl ?? ''
  ).trim();
  const conjuntoDatoId = Number(
    rawFile.conjuntoDatoId ??
      rawFile.idConjuntoDato ??
      rawFile.conjuntoDato?.id ??
      fallbackDatasetId
  );

  return {
    conjuntoDatoId,
    ficheroId,
    nombreFichero,
    tipoFichero,
    fechaActualizacion,
    validadoCorrectamente: rawFile.validadoCorrectamente !== false,
    urlDescargaDirecta,
  };
}

function pickBestGtfsFile(candidates) {
  if (!candidates.length) return null;

  const isGtfsOrZip = (f) => {
    const kind = `${f.tipoFichero} ${f.nombreFichero}`.toLowerCase();
    return kind.includes('gtfs') || f.nombreFichero.toLowerCase().endsWith('.zip');
  };

  const gtfsPool = candidates.filter(isGtfsOrZip);
  const pool = gtfsPool.length > 0 ? gtfsPool : candidates;

  return [...pool].sort((a, b) => {
    if (a.validadoCorrectamente !== b.validadoCorrectamente) {
      return a.validadoCorrectamente ? -1 : 1;
    }
    const ta = a.fechaActualizacion ? Date.parse(a.fechaActualizacion) || 0 : 0;
    const tb = b.fechaActualizacion ? Date.parse(b.fechaActualizacion) || 0 : 0;
    if (tb !== ta) return tb - ta;
    return b.ficheroId - a.ficheroId;
  })[0];
}

function findDatasetCandidatesInList(listPayload, conjuntoDatoId) {
  const items = Array.isArray(listPayload)
    ? listPayload
    : Array.isArray(listPayload?.data)
      ? listPayload.data
      : Array.isArray(listPayload?.items)
        ? listPayload.items
        : [];

  const candidates = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const itemDatasetId = Number(
      item.conjuntoDatoId ?? item.idConjuntoDato ?? item.conjuntoDato?.id ?? item.id
    );
    const nestedFiles = item.ficheros || item.listaFicheros || item.files;

    if (Array.isArray(nestedFiles)) {
      if (itemDatasetId === conjuntoDatoId) {
        for (const f of nestedFiles) {
          const norm = normalizeFileCandidate(f, conjuntoDatoId);
          if (norm) candidates.push(norm);
        }
      }
      continue;
    }

    if (itemDatasetId === conjuntoDatoId) {
      const norm = normalizeFileCandidate(item, conjuntoDatoId);
      if (norm) candidates.push(norm);
    }
  }

  return candidates;
}

async function resolveFileForDataset(listPayload, dataset, apiKey) {
  let candidates = findDatasetCandidatesInList(listPayload, dataset.conjuntoDatoId);

  if (candidates.length === 0) {
    try {
      const hist = await napFetchJson(`/Fichero/historico/${dataset.conjuntoDatoId}`, apiKey);
      const histItems = Array.isArray(hist) ? hist : Array.isArray(hist?.data) ? hist.data : [];
      for (const h of histItems) {
        const norm = normalizeFileCandidate(h, dataset.conjuntoDatoId);
        if (norm) candidates.push(norm);
      }
    } catch {
      // Fallback silencioso: si tampoco responde el histórico se notificará abajo
    }
  }

  return pickBestGtfsFile(candidates);
}

async function downloadZipBuffer(fileMeta, apiKey) {
  const downloadUrl =
    fileMeta.urlDescargaDirecta &&
    fileMeta.urlDescargaDirecta.startsWith('https://nap.transportes.gob.es/')
      ? fileMeta.urlDescargaDirecta
      : `${NAP_BASE}/Fichero/download/${fileMeta.ficheroId}`;

  const res = await fetch(downloadUrl, {
    headers: {
      ApiKey: apiKey,
      accept: 'application/octet-stream',
    },
    signal: AbortSignal.timeout(120_000),
  });

  if (!res.ok) {
    throw new Error(`Error descargando ficheroId=${fileMeta.ficheroId} (HTTP ${res.status})`);
  }

  const buf = Buffer.from(await res.arrayBuffer());
  // Verificar cabecera PK\x03\x04 de archivo ZIP válido
  if (
    buf.length < 100 ||
    buf[0] !== 0x50 ||
    buf[1] !== 0x4b ||
    buf[2] !== 0x03 ||
    buf[3] !== 0x04
  ) {
    throw new Error(
      `La respuesta de ficheroId=${fileMeta.ficheroId} no es un ZIP válido (${buf.length} bytes).`
    );
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  return { buf, sha256 };
}

function writeModeZip(mode, zipBuffer) {
  const modeDir = path.join(GTFS_DIR, mode);
  fs.mkdirSync(modeDir, { recursive: true });

  for (const entry of fs.readdirSync(modeDir)) {
    if (/^nap-.*\.zip$/i.test(entry)) {
      fs.unlinkSync(path.join(modeDir, entry));
    }
  }

  const dest = path.join(modeDir, `nap-${mode}.zip`);
  fs.writeFileSync(dest, zipBuffer);
  return dest;
}

async function main() {
  const force = process.argv.includes('--force');
  const optional = process.argv.includes('--optional');

  const apiKey = (process.env.NAP_API_KEY || readDotEnvKey('NAP_API_KEY') || '').trim();
  if (!apiKey) {
    const msg =
      'NAP_API_KEY no está configurada. Añádela en GitHub Secrets (Settings -> Secrets -> Actions) o en .env local.';
    writeGithubOutput('updated', 'false');
    if (optional) {
      console.log(`Aviso: ${msg} Se omite la descarga automática.`);
      return;
    }
    throw new Error(msg);
  }

  const state = loadState();
  const schedulesReady = hasProcessedSchedules();

  console.log('Consultando catálogo actualizado en nap.transportes.gob.es...');
  const listPayload = await napFetchJson('/Fichero/GetList', apiKey);

  let anyUpdated = false;
  const nowIso = new Date().toISOString();

  for (const dataset of GRANADA_DATASETS) {
    const fileMeta = await resolveFileForDataset(listPayload, dataset, apiKey);
    if (!fileMeta) {
      console.warn(
        `  ! [${dataset.mode}] No se encontró fichero GTFS para ConjuntoDato ${dataset.conjuntoDatoId}.`
      );
      continue;
    }

    const prev = state.datasets[dataset.mode];
    const sameRemoteMeta =
      !force &&
      schedulesReady &&
      prev &&
      prev.ficheroId === fileMeta.ficheroId &&
      prev.fechaActualizacion === fileMeta.fechaActualizacion &&
      Boolean(prev.sha256);

    if (sameRemoteMeta) {
      console.log(
        `  = [${dataset.mode}] Sin cambios (ConjuntoDato ${dataset.conjuntoDatoId}, ficheroId ${fileMeta.ficheroId}, ${fileMeta.fechaActualizacion || 'sin fecha'}).`
      );
      state.datasets[dataset.mode] = {
        ...prev,
        checkedAt: nowIso,
      };
      continue;
    }

    console.log(
      `  ↓ [${dataset.mode}] Descargando ConjuntoDato ${dataset.conjuntoDatoId} -> ficheroId ${fileMeta.ficheroId} (${fileMeta.nombreFichero || 'gtfs.zip'})...`
    );
    const { buf, sha256 } = await downloadZipBuffer(fileMeta, apiKey);

    if (!force && schedulesReady && prev && prev.sha256 === sha256) {
      console.log(
        `  = [${dataset.mode}] Contenido idéntico (SHA-256 sin cambios); se actualiza solo metadato.`
      );
      state.datasets[dataset.mode] = {
        conjuntoDatoId: dataset.conjuntoDatoId,
        ficheroId: fileMeta.ficheroId,
        nombreFichero: fileMeta.nombreFichero,
        fechaActualizacion: fileMeta.fechaActualizacion,
        sha256,
        checkedAt: nowIso,
        downloadedAt: prev.downloadedAt || nowIso,
      };
      continue;
    }

    const savedPath = writeModeZip(dataset.mode, buf);
    const mb = (buf.length / (1024 * 1024)).toFixed(2);
    console.log(`  ✓ [${dataset.mode}] Guardado (${mb} MB) en ${path.relative(ROOT, savedPath)}`);

    state.datasets[dataset.mode] = {
      conjuntoDatoId: dataset.conjuntoDatoId,
      ficheroId: fileMeta.ficheroId,
      nombreFichero: fileMeta.nombreFichero,
      fechaActualizacion: fileMeta.fechaActualizacion,
      sha256,
      checkedAt: nowIso,
      downloadedAt: nowIso,
    };
    anyUpdated = true;
  }

  state.updatedAt = nowIso;
  saveState(state);

  writeGithubOutput('updated', anyUpdated ? 'true' : 'false');
  console.log(
    anyUpdated
      ? 'Descarga NAP completada: hay nuevos GTFS listos para procesar.'
      : 'Descarga NAP completada: todos los GTFS de Granada estaban ya al día.'
  );
}

main().catch((err) => {
  console.error('Error sincronizando GTFS desde NAP:', err);
  process.exit(1);
});
