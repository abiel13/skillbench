import { existsSync, globSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

const root = resolve('.');
const runtime = join(root, 'plugins/skillbench/runtime');
const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const check = process.argv.includes('--check');
const files = new Map();
const slash = path => path.split(sep).join('/');
const normalize = text => text.replaceAll('\r\n', '\n');

// The plugin cache is independent of the checkout. Copy only the assets shipped
// by the CLI, and place compiled modules in lib to keep them outside dist/.
for (const pattern of ['dist/**/*.js', ...pkg.files.filter(p => p.startsWith('examples/') || p.startsWith('ui/')),
  'docs/live-baseline.md', 'docs/mvp.md']) {
  const matches = globSync(pattern, { cwd: root });
  if (!matches.length) throw new Error('Missing plugin runtime input: ' + pattern);
  for (const path of matches) {
    const source = slash(path);
    if (!statSync(join(root, path)).isFile()) continue;
    const destination = source.startsWith('dist/') ? 'lib/' + source.slice(5) : source;
    files.set(destination, normalize(readFileSync(join(root, path), 'utf8')));
  }
}
files.set('LICENSE', normalize(readFileSync(join(root, 'LICENSE'), 'utf8')));
files.set('package.json', JSON.stringify({
  name: 'skillbench-plugin-runtime', version: pkg.version, private: true, type: 'module',
  scripts: {
    dev: 'node lib/cli.js',
    'build:cart-zero-runtime': 'docker build --platform=linux/amd64 -f examples/cart-zero/runtime/Dockerfile -t skillbench/codex-runner:0.177.1 .',
  },
}, null, 2) + '\n');

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [slash(relative(runtime, path))];
  });
}

const unexpected = walk(runtime).filter(path => !files.has(path));
if (unexpected.length) throw new Error('Unexpected generated runtime files: ' + unexpected.join(', '));
for (const [path, content] of files) {
  const destination = join(runtime, path);
  if (check) {
    if (!existsSync(destination) || normalize(readFileSync(destination, 'utf8')) !== content) {
      throw new Error('Plugin runtime is out of date: ' + path + '. Run npm run build:plugin.');
    }
  } else {
    mkdirSync(dirname(destination), { recursive: true });
    writeFileSync(destination, content);
  }
}
console.log((check ? 'Verified' : 'Generated') + ' plugin runtime (' + files.size + ' files).');
