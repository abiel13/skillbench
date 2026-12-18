import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve, sep, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { hashTree } from './cart-zero/runner.js';
import { cartZeroTask } from './cart-zero/task.js';
export const packageRoot = fileURLToPath(new URL('../', import.meta.url));
export const version = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')).version;
export const taskRoot = join(packageRoot, 'examples', cartZeroTask.id);
export const exampleSkill = join(packageRoot, 'examples', 'skills', 'boundary-testing');
export const sha = (value) => createHash('sha256').update(value).digest('hex');
export function defaults() {
    return {
        schemaVersion: 1,
        id: 'boundary-skill',
        question: 'Does offering a boundary-testing skill change whether the cart repair passes?',
        task: 'cart-zero',
        agent: { adapter: 'simulated', model: 'gpt-5-codex' },
        baseline: { skills: [] },
        treatment: { skills: ['./skills/boundary-testing'] },
        repetitions: 1,
        orderSeed: 42,
        limits: { agentSeconds: 300, artifactMiB: 32 },
        output: '.skillbench/runs',
    };
}
function requireShape(value, sample, field) {
    if (Array.isArray(sample)) {
        if (!Array.isArray(value) || value.length !== sample.length || value.some(item => typeof item !== 'string' || !item.trim())) {
            throw new Error(field + ' must contain exactly ' + sample.length + ' skill paths.');
        }
    }
    else if (sample && typeof sample === 'object') {
        if (!value || typeof value !== 'object' || Array.isArray(value))
            throw new Error('Expected object at ' + field);
        for (const key of Object.keys(value)) {
            if (!Object.hasOwn(sample, key))
                throw new Error('Remove unknown field ' + field + '.' + key);
        }
        for (const [key, item] of Object.entries(sample)) {
            requireShape(value[key], item, field + '.' + key);
        }
    }
    else if (typeof value !== typeof sample || (typeof value === 'string' && (!value.trim() || value.length > 512 || /\p{Cc}/u.test(value)))) {
        throw new Error('Missing or invalid ' + field + ' (expected ' + typeof sample + ').');
    }
}
export function validate(value) {
    requireShape(value, defaults(), 'experiment');
    const cfg = value;
    if (cfg.schemaVersion !== 1)
        throw new Error('Use schemaVersion 1.');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(cfg.id))
        throw new Error('Use a simple experiment id of 1–64 letters, numbers, underscores or hyphens.');
    if (cfg.task !== 'cart-zero')
        throw new Error('Use the bundled task cart-zero.');
    if (!['simulated', 'codex'].includes(cfg.agent.adapter))
        throw new Error('agent.adapter must be simulated or codex.');
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,99}$/.test(cfg.agent.model))
        throw new Error('Specify a model ID such as gpt-5-codex.');
    if (!/^\.skillbench\/runs(?:\/[a-zA-Z0-9_-]+)*$/.test(cfg.output))
        throw new Error('Use .skillbench/runs or a subdirectory for output.');
    for (const [key, n, min, max] of [
        ['repetitions', cfg.repetitions, 1, 50], ['orderSeed', cfg.orderSeed, 0, 2147483647],
        ['limits.agentSeconds', cfg.limits.agentSeconds, 1, 3600], ['limits.artifactMiB', cfg.limits.artifactMiB, 1, 32],
    ]) {
        if (!Number.isSafeInteger(n) || n < min || n > max)
            throw new Error(key + ' must be an integer from ' + min + ' to ' + max + '.');
    }
    return cfg;
}
export function readJson(path) {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 1024 * 1024)
        throw new Error('Expected a regular JSON file up to 1 MiB at ' + path);
    try {
        return JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    }
    catch (error) {
        throw new Error('Check JSON syntax in ' + path + '. ' + String(error), { cause: error });
    }
}
export function inside(root, path) {
    const absolute = resolve(root, path);
    const rel = relative(resolve(root), absolute);
    if (!rel || isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || rel.includes(':')) {
        throw new Error('Path must stay inside the project: ' + path);
    }
    let current = resolve(root);
    for (const part of rel.split(sep)) {
        current = join(current, part);
        const stat = lstatSync(current, { throwIfNoEntry: false });
        if (stat?.isSymbolicLink())
            throw new Error('Symbolic links are unsupported: ' + current);
    }
    return absolute;
}
export function checkTree(path) {
    let bytes = 0;
    let entries = 0;
    function visit(directory, depth) {
        if (!lstatSync(directory).isDirectory() || depth > 12)
            throw new Error('Expected a local directory up to 12 levels deep: ' + directory);
        for (const name of readdirSync(directory)) {
            const file = join(directory, name);
            if (++entries > 200 || /^(?:\.git|\.skillbench|\.env(?:\..*)?|auth\.json|credentials|.*\.(?:pem|key))$/i.test(name) || /[\\:\p{Cc}]/u.test(name)) {
                throw new Error('Remove private files or reduce the input tree (200 entries max): ' + file);
            }
            const stat = lstatSync(file);
            if (stat.isDirectory())
                visit(file, depth + 1);
            else if (!stat.isFile() || stat.nlink !== 1 || (bytes += stat.size) > 768 * 1024) {
                throw new Error('Use only regular input files up to 768 KiB combined: ' + file);
            }
        }
    }
    visit(path, 0);
    return hashTree(path);
}
export function loadSkill(path) {
    if (!existsSync(path))
        throw new Error('Skill directory missing. Supply a directory containing SKILL.md: ' + path);
    const hash = checkTree(path);
    const file = join(path, 'SKILL.md');
    if (!existsSync(file))
        throw new Error('Add SKILL.md to ' + path);
    const content = readFileSync(file, 'utf8').replace(/^\uFEFF/, '').replaceAll('\r\n', '\n');
    const front = /^---\n([\s\S]+?)\n---\s*\n([\s\S]+)$/.exec(content);
    if (!front || !front[2].trim())
        throw new Error('SKILL.md needs --- frontmatter and instructions.');
    const metadata = (field) => {
        const matches = front[1].split('\n').filter(line => line.startsWith(field + ':'));
        if (matches.length !== 1)
            throw new Error('Set exactly one ' + field + ' in SKILL.md.');
        const raw = matches[0].slice(field.length + 1).trim();
        if (!raw || /^[#|>[{&*!]/.test(raw) || /^(null|true|false|~)$/i.test(raw))
            throw new Error('Use single-line text for skill ' + field);
        if (/^["']/.test(raw)) {
            if (raw.at(-1) !== raw[0] || !raw.slice(1, -1).trim())
                throw new Error('Check quotes in skill ' + field);
            return raw.slice(1, -1);
        }
        return raw;
    };
    const name = metadata('name');
    if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name) || name.length > 64 || metadata('description').length > 1024) {
        throw new Error('Use a lowercase hyphenated skill name up to 64 characters and description up to 1024.');
    }
    for (const match of front[2].matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        const target = match[1].split('#')[0];
        if (target && !/^(https?:|mailto:)/i.test(target) && !existsSync(inside(path, decodeURIComponent(target)))) {
            throw new Error('Missing linked skill resource: ' + target);
        }
    }
    return { name, path, hash };
}
export function taskIdentity() {
    return {
        ...cartZeroTask, promptSha256: sha(cartZeroTask.prompt),
        fixtureSha256: checkTree(join(taskRoot, 'fixture')),
        graderSha256: checkTree(join(taskRoot, 'grader')),
        referenceSha256: checkTree(join(taskRoot, 'reference')),
    };
}
export function initialize(target) {
    const root = resolve(target);
    const config = join(root, 'experiment.json');
    const skill = inside(root, defaults().treatment.skills[0]);
    const task = inside(root, 'cart-zero');
    for (const dest of [config, skill, task]) {
        if (lstatSync(dest, { throwIfNoEntry: false }))
            throw new Error('Refusing to overwrite ' + dest + '. Run init with a fresh directory.');
    }
    loadSkill(exampleSkill);
    const identity = taskIdentity();
    mkdirSync(root, { recursive: true });
    const write = (file, data) => writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { flag: 'wx' });
    mkdirSync(task);
    for (const folder of ['fixture', 'grader'])
        cpSync(join(taskRoot, folder), join(task, folder), { recursive: true, force: false, errorOnExist: true });
    write(join(task, 'task.json'), identity);
    cpSync(exampleSkill, skill, { recursive: true, force: false, errorOnExist: true });
    const local = inside(root, '.skillbench');
    mkdirSync(local, { recursive: true, mode: 0o700 });
    if (!existsSync(join(local, '.gitignore')))
        writeFileSync(join(local, '.gitignore'), 'runs/\n', { flag: 'wx' });
    write(config, defaults());
    return root;
}
export function configAt(file) {
    const config = validate(readJson(file));
    const root = dirname(resolve(file));
    const task = inside(root, 'cart-zero');
    if (existsSync(task)) {
        const fixed = taskIdentity();
        if (JSON.stringify(readJson(join(task, 'task.json'))) !== JSON.stringify(fixed) ||
            checkTree(join(task, 'fixture')) !== fixed.fixtureSha256 || checkTree(join(task, 'grader')) !== fixed.graderSha256) {
            throw new Error('Bundled cart-zero files differ from the installed benchmark. Restore them or run init in a fresh directory.');
        }
    }
    return config;
}
