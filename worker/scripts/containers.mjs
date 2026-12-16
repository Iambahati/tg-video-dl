// Turns the free wrangler.toml into one that also runs yt-dlp on Cloudflare Containers
// (Workers Paid plan). Writes wrangler.containers.toml next to it; `npm run deploy:containers`
// then deploys with that file. Run `npm run setup` first so the D1 database_id is filled in.
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export function withContainers(toml, { dockerfile = '../extractor/Dockerfile', buildContext, extractors = 'cobalt,container,ytdlp' } = {}) {
  if (/\[\[containers\]\]/.test(toml)) return toml;
  const out = toml.replace(/^EXTRACTORS\s*=\s*"[^"]*"/m, `EXTRACTORS = "${extractors}"`);
  return (
    out.trimEnd() +
    `

# Added by scripts/containers.mjs: yt-dlp on Cloudflare Containers (Workers Paid plan).
[[containers]]
class_name = "YtdlpContainer"
scheduling_policy = "durable_object"

[containers.images.base]
dockerfile = "${dockerfile}"
${buildContext ? `build_context = "${buildContext}"\n` : ''}
[[durable_objects.bindings]]
name = "YTDLP_CONTAINER"
class_name = "YtdlpContainer"

[exports.YtdlpContainer]
type = "durable-object"
storage = "sqlite"
`
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = join(dirname(fileURLToPath(import.meta.url)), '..');
  const out = join(root, 'wrangler.containers.toml');
  writeFileSync(out, withContainers(readFileSync(join(root, 'wrangler.toml'), 'utf8')));
  console.log(`wrote ${out}`);
}
