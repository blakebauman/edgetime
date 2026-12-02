// Fails unless every package's version equals the release tag, given as `v1.2.3` or `1.2.3`.
import { readdirSync, readFileSync } from 'node:fs';

const tag = process.argv[2] ?? '';
const want = tag.replace(/^v/, '');
const wrong = readdirSync(new URL('../packages', import.meta.url))
  .map((dir) =>
    JSON.parse(readFileSync(new URL(`../packages/${dir}/package.json`, import.meta.url), 'utf8')),
  )
  .filter((pkg) => pkg.version !== want)
  .map((pkg) => `${pkg.name}@${pkg.version}`);
if (!want || wrong.length > 0) {
  console.error(`Tag ${tag || '(none)'} does not match: ${wrong.join(', ')}`);
  process.exit(1);
}
console.log(`All packages are at ${want}`);
