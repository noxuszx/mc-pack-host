import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { preferModrinth } from './prefer-modrinth.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const outMinecraftDir = join(repoRoot, 'minecraft');
const outModsDir = join(outMinecraftDir, 'mods');

const LOADER_MAP = {
  'net.neoforged': 'neoforge',
  'net.fabricmc.fabric-loader': 'fabric',
  'net.minecraftforge': 'forge',
  'org.quiltmc.quilt-loader': 'quilt',
};

// Local dev-only mods that should never be hosted for players
const EXCLUDED_JARS = [/^probejs-/i];

const MODRINTH_API = 'https://api.modrinth.com/v2';
const USER_AGENT = 'mc-pack-host/1.0 (https://github.com/noxuszx/mc-pack-host)';

function usage() {
  console.error('Usage: node scripts/export-pack.mjs "<path-to-prism-instance>"');
  process.exit(1);
}

// Convert Windows paths (e.g. C:\Users\...) when running inside WSL
function normalizeInputPath(rawPath) {
  if (process.platform === 'linux') {
    const winMatch = rawPath.match(/^([a-zA-Z]):[\\/](.*)$/);
    if (winMatch) {
      const drive = winMatch[1].toLowerCase();
      const rest = winMatch[2].replace(/\\/g, '/');
      return `/mnt/${drive}/${rest}`;
    }
  }
  return resolve(rawPath);
}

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

    // Ignore arrays of tables like [[x-prismlauncher-dependencies]]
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

function parseInstanceCfg(path) {
  if (!existsSync(path)) return {};
  const info = {};
  for (const rawLine of readFileSync(path, 'utf8').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('name=')) info.name = line.slice(5).trim();
    if (line.startsWith('ExportVersion=')) info.version = line.slice(14).trim();
  }
  return info;
}

function readMmcPack(path) {
  if (!existsSync(path)) {
    throw new Error(`mmc-pack.json not found in instance folder: ${path}`);
  }
  const data = JSON.parse(readFileSync(path, 'utf8'));
  const components = Array.isArray(data.components) ? data.components : [];

  const mc = components.find((c) => c.uid === 'net.minecraft')?.version;
  if (!mc) {
    throw new Error('Could not find Minecraft version in mmc-pack.json');
  }

  let loaderName = null;
  let loaderVersion = null;
  for (const comp of components) {
    if (LOADER_MAP[comp.uid]) {
      loaderName = LOADER_MAP[comp.uid];
      loaderVersion = comp.version;
      break;
    }
  }

  if (!loaderName || !loaderVersion) {
    throw new Error('Could not find a supported mod loader (NeoForge/Fabric/Forge/Quilt) in mmc-pack.json');
  }

  return { minecraft: mc, loaderName, loaderVersion };
}

function sha512File(filePath) {
  const hash = createHash('sha512');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function loadPrismIndex(indexDir) {
  const byFileName = new Map();
  if (!existsSync(indexDir)) return byFileName;

  for (const entry of readdirSync(indexDir)) {
    if (!entry.endsWith('.pw.toml')) continue;
    const parsed = parseSimpleToml(readFileSync(join(indexDir, entry), 'utf8'));
    if (!parsed.filename || !parsed.download?.hash || !parsed.download?.['hash-format']) {
      continue;
    }
    byFileName.set(parsed.filename, {
      slugFile: entry,
      name: parsed.name || basename(parsed.filename, '.jar'),
      filename: parsed.filename,
      side: parsed.side || 'both',
      hashFormat: parsed.download['hash-format'],
      hash: parsed.download.hash,
      mode: parsed.download.mode || 'url',
      url: parsed.download.url || '',
      modrinth: parsed['update.modrinth'] || null,
      curseforge: parsed['update.curseforge'] || null,
    });
  }

  return byFileName;
}

function sanitizeSlug(value) {
  return value
    .toLowerCase()
    .replace(/\.jar$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'mod';
}

function uniqueSlugFile(used, baseName) {
  let candidate = `${baseName}.pw.toml`;
  let i = 2;
  while (used.has(candidate.toLowerCase())) {
    candidate = `${baseName}-${i}.pw.toml`;
    i++;
  }
  used.add(candidate.toLowerCase());
  return candidate;
}

function formatPwToml(mod) {
  const lines = [
    `name = ${quoteToml(mod.name)}`,
    `filename = ${quoteToml(mod.filename)}`,
    `side = ${quoteToml(mod.side || 'both')}`,
    '',
    '[download]',
  ];

  if (mod.url) {
    lines.push(`url = ${quoteToml(mod.url)}`);
  } else {
    lines.push(`mode = ${quoteToml(mod.mode || 'metadata:curseforge')}`);
  }
  lines.push(`hash-format = ${quoteToml(mod.hashFormat)}`);
  lines.push(`hash = ${quoteToml(mod.hash)}`);

  if (mod.modrinth?.['mod-id'] && mod.modrinth?.version) {
    lines.push(
      '',
      '[update]',
      '[update.modrinth]',
      `mod-id = ${quoteToml(mod.modrinth['mod-id'])}`,
      `version = ${quoteToml(mod.modrinth.version)}`
    );
  } else if (mod.curseforge?.['project-id'] && mod.curseforge?.['file-id']) {
    lines.push(
      '',
      '[update]',
      '[update.curseforge]',
      `file-id = ${mod.curseforge['file-id']}`,
      `project-id = ${mod.curseforge['project-id']}`
    );
  }

  return lines.join('\n') + '\n';
}

async function lookupModrinthByHashes(hashes) {
  const matched = new Map();
  const chunkSize = 100;

  for (let i = 0; i < hashes.length; i += chunkSize) {
    const chunk = hashes.slice(i, i + chunkSize);
    const res = await fetch(`${MODRINTH_API}/version_files`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': USER_AGENT,
      },
      body: JSON.stringify({ hashes: chunk, algorithm: 'sha512' }),
    });

    if (!res.ok) {
      throw new Error(`Modrinth version_files API failed: HTTP ${res.status}`);
    }

    const data = await res.json();
    for (const [hash, version] of Object.entries(data)) {
      matched.set(hash, version);
    }
  }

  return matched;
}

async function fetchModrinthProjectTitles(projectIds) {
  const titles = new Map();
  const uniqueIds = [...new Set(projectIds)];
  const chunkSize = 100;

  for (let i = 0; i < uniqueIds.length; i += chunkSize) {
    const chunk = uniqueIds.slice(i, i + chunkSize);
    const url = `${MODRINTH_API}/projects?ids=${encodeURIComponent(JSON.stringify(chunk))}`;
    const res = await fetch(url, {
      headers: { 'User-Agent': USER_AGENT },
    });

    if (!res.ok) {
      console.warn(`[export] Warning: Modrinth projects API returned HTTP ${res.status}; using filenames as names.`);
      return titles;
    }

    const projects = await res.json();
    for (const proj of projects) {
      if (proj?.id && proj?.title) {
        titles.set(proj.id, proj.title);
      }
    }
  }

  return titles;
}

function writePackToml(packName, packVersion, versions) {
  const content = [
    `name = ${quoteToml(packName)}`,
    `version = ${quoteToml(packVersion)}`,
    `pack-format = "packwiz:1.1.0"`,
    '',
    '[index]',
    'file = "index.toml"',
    'hash-format = "sha256"',
    '',
    '[versions]',
    `minecraft = ${quoteToml(versions.minecraft)}`,
    `${versions.loaderName} = ${quoteToml(versions.loaderVersion)}`,
    '',
  ].join('\n');

  writeFileSync(join(outMinecraftDir, 'pack.toml'), content);
  writeFileSync(join(outMinecraftDir, 'index.toml'), 'hash-format = "sha256"\n');
}

function runCommand(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

function toWslPath(winPath) {
  const match = winPath.match(/^([a-zA-Z]):[\\/](.*)$/);
  if (!match) return winPath;
  return `/mnt/${match[1].toLowerCase()}/${match[2].replace(/\\/g, '/')}`;
}

let useWslPackwiz = false;

function runPackwiz(args, cwd) {
  if (!useWslPackwiz) {
    try {
      runCommand('packwiz', args, cwd);
      return;
    } catch (err) {
      if (err.code !== 'ENOENT' || process.platform !== 'win32') {
        throw err;
      }
      console.log('[export] packwiz not found on Windows PATH; using WSL...');
      useWslPackwiz = true;
    }
  }

  const wslDir = toWslPath(cwd);
  const quotedArgs = args.map((a) => `'${a.replace(/'/g, "'\\''")}'`).join(' ');
  runCommand(
    'wsl',
    ['bash', '-lc', `export PATH="$HOME/go/bin:$PATH"; cd "${wslDir}" && packwiz ${quotedArgs}`],
    cwd
  );
}

async function main() {
  const rawArg = process.argv[2];
  if (!rawArg) usage();

  const instanceDir = normalizeInputPath(rawArg);
  const srcModsDir = join(instanceDir, 'minecraft', 'mods');
  const srcIndexDir = join(srcModsDir, '.index');

  if (!existsSync(instanceDir)) {
    throw new Error(`Instance folder does not exist: ${instanceDir}`);
  }
  if (!existsSync(srcModsDir)) {
    throw new Error(`Mods folder not found: ${srcModsDir}`);
  }

  const versions = readMmcPack(join(instanceDir, 'mmc-pack.json'));
  const cfg = parseInstanceCfg(join(instanceDir, 'instance.cfg'));
  const packName = cfg.name || basename(instanceDir);
  const packVersion = cfg.version || '1.0.0';

  const jars = readdirSync(srcModsDir)
    .filter((f) => f.toLowerCase().endsWith('.jar'))
    .filter((f) => !EXCLUDED_JARS.some((pattern) => pattern.test(f)))
    .sort((a, b) => a.localeCompare(b));

  console.log(`[export] Pack: ${packName} (${versions.minecraft} / ${versions.loaderName} ${versions.loaderVersion})`);
  console.log(`[export] Found ${jars.length} mod jar(s) in ${srcModsDir}`);

  const prismIndex = loadPrismIndex(srcIndexDir);
  const resolvedMods = [];
  const needModrinth = [];
  let fromPrism = 0;

  for (const jar of jars) {
    const existing = prismIndex.get(jar);
    if (existing) {
      resolvedMods.push(existing);
      fromPrism++;
    } else {
      const fullPath = join(srcModsDir, jar);
      needModrinth.push({ filename: jar, hash: sha512File(fullPath) });
    }
  }

  console.log(`[export] Matched from Prism .index/: ${fromPrism}`);

  let fromModrinth = 0;
  const unmatched = [];

  if (needModrinth.length > 0) {
    console.log(`[export] Looking up ${needModrinth.length} remaining jar(s) on Modrinth...`);
    const versionByHash = await lookupModrinthByHashes(needModrinth.map((m) => m.hash));
    const projectIds = [...versionByHash.values()].map((v) => v.project_id).filter(Boolean);
    const titles = projectIds.length > 0 ? await fetchModrinthProjectTitles(projectIds) : new Map();

    for (const item of needModrinth) {
      const ver = versionByHash.get(item.hash);
      if (!ver) {
        unmatched.push(item.filename);
        continue;
      }

      const fileInfo = (ver.files || []).find((f) => f.hashes?.sha512 === item.hash) || ver.files?.[0];
      if (!fileInfo?.url) {
        unmatched.push(item.filename);
        continue;
      }

      const title = titles.get(ver.project_id) || basename(item.filename, '.jar');
      resolvedMods.push({
        slugFile: null,
        name: title,
        filename: item.filename,
        side: 'both',
        hashFormat: 'sha512',
        hash: item.hash,
        mode: 'url',
        url: fileInfo.url,
        modrinth: {
          'mod-id': ver.project_id,
          version: ver.id,
        },
        curseforge: null,
      });
      fromModrinth++;
    }
  }

  console.log(`[export] Matched from Modrinth: ${fromModrinth}`);

  // Rebuild minecraft/ cleanly in the deploy repo
  rmSync(outMinecraftDir, { recursive: true, force: true });
  mkdirSync(outModsDir, { recursive: true });

  writePackToml(packName, packVersion, versions);

  const usedSlugs = new Set();
  for (const mod of resolvedMods.sort((a, b) => a.filename.localeCompare(b.filename))) {
    const slugBase = mod.slugFile
      ? basename(mod.slugFile, '.pw.toml')
      : sanitizeSlug(mod.name);
    const slugFile = uniqueSlugFile(usedSlugs, slugBase);
    writeFileSync(join(outModsDir, slugFile), formatPwToml(mod));
  }

  let fromCurseForge = 0;
  let stillUnmatched = [];

  if (unmatched.length > 0) {
    console.log(`[export] Looking up ${unmatched.length} remaining jar(s) on CurseForge via packwiz...`);
    for (const fileName of unmatched) {
      copyFileSync(join(srcModsDir, fileName), join(outModsDir, fileName));
    }

    // Refresh once so packwiz knows about the copied jars, then run CurseForge detect
    runPackwiz(['refresh'], outMinecraftDir);
    runPackwiz(['curseforge', 'detect', '-y'], outMinecraftDir);

    // Any .jar still left in outModsDir was not matched by CurseForge — remove it so we don't commit jars
    const remainingJars = readdirSync(outModsDir)
      .filter((f) => f.toLowerCase().endsWith('.jar'))
      .sort((a, b) => a.localeCompare(b));

    for (const jar of remainingJars) {
      rmSync(join(outModsDir, jar), { force: true });
    }

    stillUnmatched = remainingJars;
    fromCurseForge = unmatched.length - stillUnmatched.length;
    console.log(`[export] Matched from CurseForge: ${fromCurseForge}`);
  }

  if (stillUnmatched.length > 0) {
    console.warn(`[export] ${stillUnmatched.length} jar(s) could not be matched on Modrinth or CurseForge:`);
    for (const name of stillUnmatched) {
      console.warn(`  - ${name}`);
    }
  }

  // Prefer Modrinth over CurseForge whenever an exact same-version counterpart exists
  await preferModrinth({ minecraftDir: outMinecraftDir, refresh: false });

  console.log('[export] Running packwiz refresh...');
  runPackwiz(['refresh'], outMinecraftDir);

  console.log('[export] Generating drx-index.json...');
  runCommand(process.execPath, [join(__dirname, 'generate-drx-index.mjs')], repoRoot);

  const totalManifests = readdirSync(outModsDir).filter((f) => f.endsWith('.pw.toml')).length;
  console.log('');
  console.log(`[export] Done! Wrote ${totalManifests} mod manifest(s) to ${outMinecraftDir}`);
}

main().catch((err) => {
  console.error(`[export] ERROR: ${err.message}`);
  process.exit(1);
});
