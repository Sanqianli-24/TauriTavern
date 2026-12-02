import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);
const scriptPath = fileURLToPath(import.meta.url);
const lockPath = path.join(path.dirname(scriptPath), 'android-preinstalled-extensions.json');
const cacheRoot = path.resolve(path.dirname(scriptPath), '../.cache/android-preinstalled-extensions');
const MAX_RESOURCE_BYTES = 32 * 1024 * 1024;

async function git(directory, ...args) {
    const { stdout } = await run('git', ['-C', directory, ...args], {
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
        maxBuffer: 8 * 1024 * 1024,
    });
    return stdout;
}

async function prepareRepository(extension) {
    const { folder, repository, commit } = extension;
    const source = path.join(cacheRoot, folder + '-' + commit);
    if (await stat(source, { throwIfNoEntry: false })) {
        return source;
    }

    const staging = await mkdtemp(path.join(cacheRoot, '.fetch-'));
    try {
        await git(staging, 'init', '--bare', '--quiet', '--initial-branch=bundled');
        await git(staging, 'fetch', '--quiet', '--depth=1', '--no-tags', '--no-recurse-submodules',
            'https://github.com/' + repository + '.git', '+' + commit + ':refs/heads/bundled');
        await git(staging, 'repack', '-ad');
        await git(staging, 'fsck', '--connectivity-only', '--no-reflogs');
        await rename(staging, source);
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
    return source;
}

async function validateRepository(source, { commit, license }) {
    if ((await git(source, 'rev-parse', 'HEAD')).trim() !== commit) {
        throw new Error('Cached extension does not match the locked commit');
    }
    const manifest = JSON.parse(await git(source, 'show', 'HEAD:manifest.json'));
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
        throw new Error('Extension manifest must be a JSON object');
    }
    const files = new Set();
    for (const entry of (await git(source, 'ls-tree', '-rlz', 'HEAD')).split('\0').filter(Boolean)) {
        const separator = entry.indexOf('\t');
        const [mode, type, , size] = entry.slice(0, separator).split(/\s+/);
        const file = entry.slice(separator + 1);
        if (type === 'blob' && Number(size) > MAX_RESOURCE_BYTES) {
            throw new Error(file + ' exceeds the Android extension resource limit');
        }
        if (mode === '100644' || mode === '100755') {
            files.add(file);
        }
    }
    for (const entry of [license, ...[manifest.js, manifest.css].flat().filter(Boolean)]) {
        if (!files.has(entry)) {
            throw new Error('Missing extension entry or license ' + entry);
        }
    }
    if (!manifest.js) {
        throw new Error('Extension manifest has no JavaScript entry');
    }
    return manifest;
}

function validateLock(extensions) {
    const folders = new Set();
    for (const { folder, repository, branch, commit, previousFolder } of extensions) {
        if (!/^[a-z0-9_.-]+$/i.test(folder) || folder.startsWith('.') || folders.has(folder.toLowerCase())
            || !/^[a-z0-9-]+\/[a-z0-9_.-]+$/i.test(repository)
            || !/^[a-z0-9_/-]+$/i.test(branch) || !/^[a-f0-9]{40}$/.test(commit)
            || (previousFolder !== undefined && !/^[a-z0-9_-]+$/i.test(previousFolder))) {
            throw new Error('Invalid Android extension lock entry ' + folder);
        }
        folders.add(folder.toLowerCase());
    }
}

async function prepareExtension(extension) {
    const source = await prepareRepository(extension);
    const manifest = await validateRepository(source, extension);
    const packDir = path.join(source, 'objects', 'pack');
    const packs = (await readdir(packDir)).filter(file => /^pack-[a-f0-9]{40}\.pack$/.test(file));
    if (packs.length !== 1) {
        throw new Error('Expected a single Git object pack');
    }
    const packName = packs[0].slice(0, -'.pack'.length);
    await git(source, 'verify-pack', path.join(packDir, packName + '.idx'));
    console.log('Prepared ' + manifest.display_name + ' ' + manifest.version + ' (' + extension.commit.slice(0, 12) + ')');
    return { extension, source, packDir, packName };
}

async function writeCatalog(prepared) {
    const fields = [];
    const literal = JSON.stringify;
    const bytes = file => 'include_bytes!(' + literal(path.relative(cacheRoot, file).split(path.sep).join('/')) + ')';
    for (const { extension, source, packDir, packName } of prepared) {
        const { folder, repository, branch, commit, enabledByDefault, previousFolder } = extension;
        const shallow = path.join(source, 'shallow');
        fields.push([
            '    PreinstalledExtension {',
            '        folder: ' + literal(folder) + ',',
            '        previous_folder: ' + (previousFolder ? 'Some(' + literal(previousFolder) + ')' : 'None') + ',',
            '        remote_url: ' + literal('https://github.com/' + repository + '.git') + ',',
            '        branch: ' + literal(branch) + ',',
            '        commit: ' + literal(commit) + ',',
            '        enabled_by_default: ' + Boolean(enabledByDefault) + ',',
            '        pack_name: ' + literal(packName) + ',',
            '        pack: ' + bytes(path.join(packDir, packName + '.pack')) + ',',
            '        index: ' + bytes(path.join(packDir, packName + '.idx')) + ',',
            '        shallow: ' + (await stat(shallow, { throwIfNoEntry: false }) ? bytes(shallow) : 'b""') + ',',
            '    },',
        ].join('\n'));
    }
    const catalog = '&[\n' + fields.join('\n') + '\n]\n';
    const destination = path.join(cacheRoot, 'catalog.rs');
    if (!(await stat(destination, { throwIfNoEntry: false })) || await readFile(destination, 'utf8') !== catalog) {
        await writeFile(destination, catalog);
    }
}

export async function prepareAndroidExtensions() {
    const lock = await readFile(lockPath, 'utf8');
    const extensions = JSON.parse(lock);
    validateLock(extensions);
    await mkdir(cacheRoot, { recursive: true });
    const prepared = await Promise.all(extensions.map(async extension => {
        try {
            return await prepareExtension(extension);
        } catch (error) {
            throw new Error('Preparing ' + extension.folder + ': ' + error.message, { cause: error });
        }
    }));
    await writeCatalog(prepared);
    const cachedLock = path.join(cacheRoot, 'catalog.lock.json');
    if (!(await stat(cachedLock, { throwIfNoEntry: false })) || await readFile(cachedLock, 'utf8') !== lock) {
        await writeFile(cachedLock, lock);
    }
    return prepared;
}

async function writeSources(prepared, destination) {
    const { zipSync, strToU8 } = await import('fflate');
    const staging = await mkdtemp(path.join(cacheRoot, '.sources-'));
    try {
        const archive = {
            'android-preinstalled-extensions.json': await readFile(lockPath),
            'README.txt': strToU8([
                'Each ZIP contains the pinned upstream extension with source, build files, and license notices.',
                'See android-preinstalled-extensions.json for revisions.',
                'Includes LittleWhiteBox by biex.',
                '',
            ].join('\n')),
        };
        for (const { extension, source } of prepared) {
            const name = extension.folder + '.zip';
            const output = path.join(staging, name);
            await git(source, 'archive', '--format=zip', '--prefix=' + extension.folder + '/',
                '--output=' + output, extension.commit);
            archive[name] = await readFile(output);
        }
        await writeFile(destination, zipSync(archive, { level: 0 }));
    } finally {
        await rm(staging, { recursive: true, force: true });
    }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptPath) {
    const [flag, destination] = process.argv.slice(2);
    if (flag !== undefined && (flag !== '--sources' || !destination)) {
        throw new Error('Usage: node scripts/prepare-android-extensions.mjs [--sources destination.zip]');
    }
    const prepared = await prepareAndroidExtensions();
    if (destination) {
        await writeSources(prepared, path.resolve(destination));
    }
}
