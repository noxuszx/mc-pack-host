# mc-pack-host

Packwiz deploy repo for hosting Minecraft modpack metadata (`minecraft/pack.toml`, `minecraft/index.toml`, `minecraft/drx-index.json`) on Cloudflare Pages.

## Switching or updating a modpack

1. Export mods from any PrismLauncher instance into this repo:

   ```bash
   node scripts/export-pack.mjs "C:\Users\uhabc\AppData\Roaming\PrismLauncher\instances\DRX - Magic & Dragons"
   ```

   This reads `mmc-pack.json` and `instance.cfg`, reuses Prism's `mods/.index/*.pw.toml` metadata, hash-matches remaining `.jar` files against Modrinth, runs `packwiz refresh`, and generates `minecraft/drx-index.json`. Any unmatched `.jar` files (e.g. CurseForge-only or custom) are printed at the end.

2. Review, commit, and push:

   ```bash
   git status
   git add minecraft package.json scripts README.md
   git commit -m "Update pack"
   git push
   ```

Cloudflare Pages runs `npm run build` and serves `site/minecraft/`.
