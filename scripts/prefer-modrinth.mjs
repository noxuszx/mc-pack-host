import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const defaultMinecraftDir = join(repoRoot, 'minecraft');

const MODRINTH_API = 'https://api.modrinth.com/v2';
const USER_AGENT = 'mc-pack-host/1.0 (https://github.com/noxuszx/mc-pack-host)';
const SUPPORTED_LOADERS = ['neoforge', 'fabric', 'forge', 'quilt'];

function unquoteToml(value) {
  const v = value.trim();
  if (v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1);
  }
  if (v.startsWith('"') && v.endsWith('"')) {
    return v.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return v;
}

function quoteToml(value) {
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function parseSimpleToml(text) {
  const result = {};
  let section = null;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    if (line.startsWith('[[')) {
      section = '__skip__';
      continue;
    }

    const sectionMatch = line.match(/^\[([^\]]+)\]$/);
    if (sectionMatch) {
      section = sectionMatch[1].trim();
      result[section] = result[section] || {};
      continue;
    }

    if (section === '__skip__') continue;

    const eq = line.indexOf('=');
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim();
    const value = unquoteToml(line.slice(eq + 1));

    if (section) {
      result[section][key] = value;
    } else {
      result[key] = value;
    }
  }

  return result;
}

function readPackVersions(minecraftDir) {
  const packTomlPath = join(minecraftDir, 'pack.toml');
  if (!existsSync(packTomlPath)) {
    throw new Error(`pack.toml not found in ${minecraftDir}`);
  }
  const parsed = parseSimpleToml(readFileSync(packTomlPath, 'utf8'));
  const versions = parsed.versions || {};
  const minecraft = versions.minecraft;
  if (!minecraft) {
    throw new Error('pack.toml is missing [versions].minecraft');
  }

  const loader = SUPPORTED_LOADERS.find((name) => Boolean(versions[name]));
  if (!loader) {
    throw new Error(`pack.toml has no supported loader (${SUPPORTED_LOADERS.join(', ')})`);
  }

  return { minecraft, loader };
}

function formatModrinthPwToml({ name, filename, side, url, sha512, projectId, versionId }) {
  return [
    `name = ${quoteToml(name)}`,
    `filename = ${quoteToml(filename)}`,
    `side = ${quoteToml(side || 'both')}`,
    '',
    '[download]',
    `url = ${quoteToml(url)}`,
    'hash-format = "sha512"',
    `hash = ${quoteToml(sha512)}`,
    '',
    '[update]',
    '[update.modrinth]',
    `mod-id = ${quoteToml(projectId)}`,
    `version = ${quoteToml(versionId)}`,
    '',
  ].join('\n');
}

async function fetchJson(url, options = {}) {
  for (let attempt = 0; attempt < 3; attempt++) {
    const res = await fetch(url, {
      ...options,
      headers: {
        'User-Agent': USER_AGENT,
        ...(options.headers || {}),
      },
    });

    if (res.status === 429) {
      const resetSec = Number(res.headers.get('X-Ratelimit-Reset')) || 5;
      await new Promise((r) => setTimeout(r, Math.min(resetSec, 15) * 1000));
      continue;
    }

    if (!res.ok) {
      throw new Error(`Modrinth API ${res.status} for ${url}`);
    }

    return res.json();
  }
  throw new Error(`Modrinth API rate limited for ${url}`);
}

async function lookupModrinthByHashes(hashes, algorithm) {
  const matched = new Map();
  const chunkSize = 100;

  for (let i = 0; i < hashes.length; i += chunkSize) {
    const chunk = hashes.slice(i, i + chunkSize);
    const data = await fetchJson(`${MODRINTH_API}/version_files`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ hashes: chunk, algorithm }),
    });
    for (const [hash, version] of Object.entries(data)) {
      matched.set(hash.toLowerCase(), version);
    }
  }

  return matched;
}

async function fetchProjectTitles(projectIds) {
  const titles = new Map();
  const uniqueIds = [...new Set(projectIds)];
  const chunkSize = 100;

  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const url = `${MODRINTH_API}/projects?ids=${encodeURIComponent(JSON.stringify(chunk))}`;
    const projects = await fetchJson(url);
    for (const proj of projects) {
      if (proj?.id && proj?.title) {
        titles.set(proj.id, proj.title);
      }
    }
  }

  return titles;
}

function pickExactFile(version, targetFilename) {
  const files = version?.files || [];
  const lower = targetFilename.toLowerCase();
  const exact = files.find((f) => f.filename?.toLowerCase() === lower);
  if (exact?.url && exact?.hashes?.sha512) {
    return exact;
  }
  return null;
}

async function findExactFilenameMatchOnModrinth(mod, { minecraft, loader }, versionCache) {
  const facets = JSON.stringify([
    [`categories:${loader}`],
    [`versions:${minecraft}`],
    ['project_type:mod'],
  ]);
  const searchUrl =
    `${MODRINTH_API}/search?query=${encodeURIComponent(mod.name)}` +
    `&facets=${encodeURIComponent(facets)}&limit=5`;

  const searchData = await fetchJson(searchUrl);
  const hits = searchData?.hits || [];

  for (const hit of hits) {
    let versions = versionCache.get(hit.project_id);
    if (!versions) {
      const verUrl =
        `${MODRINTH_API}/project/${hit.project_id}/version` +
        `?loaders=${encodeURIComponent(JSON.stringify([loader]))}` +
        `&game_versions=${encodeURIComponent(JSON.stringify([minecraft]))}`;
      versions = await fetchJson(verUrl);
      versionCache.set(hit.project_id, versions);
    }

    for (const ver of versions) {
      const file = pickExactFile(ver, mod.filename);
      if (file) {
        return {
          title: hit.title || mod.name,
          slug: hit.slug,
          projectId: hit.project_id,
          versionId: ver.id,
          filename: file.filename,
          url: file.url,
          sha512: file.hashes.sha512,
        };
      }
    }
  }

  return null;
}

function toWslPath(winPath) {
  const match = winPath.match(/^([a-zA-Z]):[\\/](.*)$/);
  if (!match) return winPath;
  return `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}`;
}

function runPackwizRefresh(minecraftDir) {
  try {
    execFileSync('packwiz', ['refresh'], { cwd: minecraftDir, stdio: 'inherit' });
    return;
  } catch (err) {
    if (err.code !== 'ENOENT' || process.platform !== 'win32') {
      throw err;
    }
  }

  const wslDir = toWslPath(minecraftDir);
  execFileSync(
    'wsl',
    ['bash', '-lc', `export PATH="$HOME/go/bin:$PATH"; cd "${wslDir}" && packwiz refresh`],
    { cwd: minecraftDir, stdio: 'inherit' }
  );
}

export async function preferModrinth({
  minecraftDir = defaultMinecraftDir,
  refresh = true,
} = {}) {
  const modsDir = join(minecraftDir, 'mods');
  if (!existsSync(modsDir)) {
    throw new Error(`Mods folder not found: ${modsDir}`);
  }

  const packVersions = readPackVersions(minecraftDir);
  const files = readdirSync(modsDir)
    .filter((f) => f.endsWith('.pw.toml'))
    .sort((a, b) => a.localeCompare(b));

  const curseForgeMods = [];
  for (const file of files) {
    const fullPath = join(modsDir, file);
    const parsed = parseSimpleToml(readFileSync(fullPath, 'utf8'));
    const isCurseForge =
      Boolean(parsed['update.curseforge']) ||
      parsed.download?.mode === 'metadata:curseforge';
    if (!isCurseForge || !parsed.filename) continue;

    curseForgeMods.push({
      pwFile: file,
      fullPath,
      name: parsed.name || file.replace(/\.pw\.toml$/, ''),
      filename: parsed.filename,
      side: parsed.side || 'both',
      hashFormat: (parsed.download?.['hash-format'] || '').toLowerCase(),
      hash: (parsed.download?.hash || '').toLowerCase(),
    });
  }

  if (curseForgeMods.length === 0) {
    console.log('[prefer-modrinth] No CurseForge mods found.');
    return { switched: [], remaining: [] };
  }

  console.log(
    `[prefer-modrinth] Checking ${curseForgeMods.length} CurseForge mod(s) for exact Modrinth matches (${packVersions.minecraft} / ${packVersions.loader})...`
  );

  // Pass 1: exact hash match on Modrinth (sha1 / sha512)
  const hashMatches = new Map();
  for (const algo of ['sha512', 'sha1']) {
    const candidates = curseForgeMods.filter((m) => m.hashFormat === algo && m.hash);
    if (candidates.length === 0) continue;
    const found = await lookupModrinthByHashes(
      candidates.map((m) => m.hash),
      algo
    );
    for (const mod of candidates) {
      const ver = found.get(mod.hash);
      if (!ver) continue;
      const file =
        (ver.files || []).find((f) => f.hashes?.[algo]?.toLowerCase() === mod.hash) ||
        pickExactFile(ver, mod.filename);
      if (file?.url && file?.hashes?.sha512) {
        hashMatches.set(mod.pwFile, { ver, file });
      }
    }
  }

  const hashTitles =
    hashMatches.size > 0
      ? await fetchProjectTitles([...hashMatches.values()].map((m) => m.ver.project_id))
      : new Map();

  // Pass 2: exact filename match via Modrinth search for remaining CurseForge mods
  const versionCache = new Map();
  const switched = [];
  const remaining = [];

  for (const mod of curseForgeMods) {
    let match = null;
    const byHash = hashMatches.get(mod.pwFile);

    if (byHash) {
      match = {
        title: hashTitles.get(byHash.ver.project_id) || mod.name,
        projectId: byHash.ver.project_id,
        versionId: byHash.ver.id,
        filename: byHash.file.filename,
        url: byHash.file.url,
        sha512: byHash.file.hashes.sha512,
        method: 'hash',
      };
    } else {
      const byFilename = await findExactFilenameMatchOnModrinth(mod, packVersions, versionCache);
      if (byFilename) {
        match = { ...byFilename, method: 'filename' };
      }
    }

    if (match) {
      writeFileSync(
        mod.fullPath,
        formatModrinthPwToml({
          name: match.title,
          filename: match.filename,
          side: mod.side,
          url: match.url,
          sha512: match.sha512,
          projectId: match.projectId,
          versionId: match.versionId,
        })
      );
      switched.push({ pwFile: mod.pwFile, name: match.title, filename: match.filename, method: match.method });
      console.log(`[prefer-modrinth] Switched ${mod.pwFile} -> Modrinth (${match.filename}, via ${match.method})`);
    } else {
      remaining.push(mod);
    }
  }

  console.log(
    `[prefer-modrinth] Switched ${switched.length} mod(s) to Modrinth; ${remaining.length} remain on CurseForge.`
  );

  if (refresh && switched.length > 0) {
    console.log('[prefer-modrinth] Running packwiz refresh...');
    runPackwizRefresh(minecraftDir);
    console.log('[prefer-modrinth] Regenerating drx-index.json...');
    execFileSync(process.execPath, [join(__dirname, 'generate-drx-index.mjs')], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }

  return { switched, remaining };
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  preferModrinth().catch((err) => {
    console.error(`[prefer-modrinth] ERROR: ${err.message}`);
    process.exit(1);
  });
}
