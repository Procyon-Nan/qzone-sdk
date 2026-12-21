import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, win32 } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const dist = [
    'index.cjs',
    'index.cjs.map',
    'index.d.cts',
    'index.d.ts',
    'index.js',
    'index.js.map'
]
const files = [
    'LICENSE',
    'README.md',
    'package.json',
    ...dist.map((name) => 'dist/' + name)
].sort()
const errorCodes = {
    QzoneAuthError: 'QZONE_AUTH',
    QzoneCancelledError: 'QZONE_CANCELLED',
    QzoneNotFoundError: 'QZONE_NOT_FOUND',
    QzoneParseError: 'QZONE_PARSE',
    QzonePermissionError: 'QZONE_PERMISSION',
    QzoneRateLimitError: 'QZONE_RATE_LIMIT',
    QzoneRequestError: 'QZONE_REQUEST',
    QzoneValidationError: 'QZONE_VALIDATION'
}

const consumer = mkdtempSync(join(tmpdir(), 'qzone-sdk-smoke-'))
try {
    const [pack] = JSON.parse(
        npm(
            root,
            'pack',
            '--json',
            '--ignore-scripts',
            '--pack-destination',
            consumer
        )
    )
    const entries = pack.files
        .map(({ path }) => path.replaceAll('\\', '/'))
        .sort()
    assert.deepEqual(entries, files, 'Unexpected npm package contents')
    writeFileSync(join(consumer, 'package.json'), '{"private":true}')
    npm(
        consumer,
        'install',
        '--ignore-scripts',
        '--no-audit',
        '--no-fund',
        '--package-lock=false',
        join(consumer, pack.filename)
    )
    verifyBuild()
    verifyImports()
    console.log('Package contents and ESM/CommonJS imports are valid.')
} finally {
    rmSync(consumer, { recursive: true, force: true })
}

function verifyBuild() {
    const directory = join(consumer, 'node_modules', 'qzone-sdk', 'dist')
    const read = (name) => readFileSync(join(directory, name), 'utf8')
    assert.equal(
        read('index.d.ts'),
        read('index.d.cts'),
        'ESM and CommonJS declarations differ'
    )
    for (const name of dist) {
        const contents = read(name)
        for (const path of [
            root,
            root.replaceAll('\\', '/'),
            root.replaceAll('/', '\\')
        ])
            assert.ok(
                !contents.includes(path),
                `${name} exposes the local package path`
            )
        assert.doesNotMatch(
            contents,
            /(?:file:\/\/\/|(?:^|[^A-Za-z])[A-Za-z]:[\\/])/mu
        )
        if (name.endsWith('.map')) {
            for (const path of JSON.parse(contents).sources)
                assert.ok(
                    !win32.isAbsolute(path) && !path.startsWith('file:'),
                    `${name} contains absolute source path ${path}`
                )
        }
    }
}

function verifyImports() {
    const source = `import { QzoneClient, QzoneNotFoundError } from 'qzone-sdk'
import type { QzoneClientOptions, QzoneErrorCode, MutationOutcome } from 'qzone-sdk'
declare const options: QzoneClientOptions
const client = new QzoneClient(options)
const code: QzoneErrorCode = new QzoneNotFoundError('missing').code
const outcomes: Record<MutationOutcome, boolean> = {
    verified: true, accepted: false, unknown: false, 'already-applied': true
}
client.listFeeds({ scope: 'profile', userId: '10001' })
// @ts-expect-error 自己的动态流不接受 userId
client.listFeeds({ scope: 'self', userId: '10001' })
// @ts-expect-error 导出的会话只读
client.exportSession().cookies.uin = '10002'
`
    const typeFiles = []
    for (const [ext, load] of [
        ['mts', 'await import'],
        ['cts', 'require']
    ]) {
        const script = `const assert = ${load}('node:assert/strict')
const sdk = ${load}('qzone-sdk')
const codes = ${JSON.stringify(errorCodes)}
assert.deepEqual(Object.keys(sdk).sort(), ['QzoneClient', 'QzoneError', ...Object.keys(codes)].sort())
assert.equal(typeof sdk.QzoneClient, 'function')
for (const [key, code] of Object.entries(codes)) {
    const error = new sdk[key]('failure')
    assert.ok(error instanceof sdk.QzoneError)
    assert.equal(error.code, code)
}
const cause = new Error('network')
const context = { statusCode: 404 }
const missing = new sdk.QzoneNotFoundError('missing', { cause, context })
context.statusCode = 200
assert.ok(missing instanceof sdk.QzoneRequestError)
assert.equal(missing.cause, cause)
assert.equal(missing.context.statusCode, 404)
assert.ok(Object.isFrozen(missing.context))
`
        const mode = ext === 'mts' ? 'module' : 'commonjs'
        node('--input-type=' + mode, '-e', script)
        const path = join(consumer, 'consumer.' + ext)
        writeFileSync(path, source)
        typeFiles.push(path)
    }
    node(
        fileURLToPath(import.meta.resolve('typescript/bin/tsc')),
        '--noEmit',
        '--strict',
        '--target',
        'ES2022',
        '--module',
        'NodeNext',
        ...typeFiles
    )
}

function node(...args) {
    execFileSync(process.execPath, args, { cwd: consumer, stdio: 'inherit' })
}

function npm(cwd, ...args) {
    const env = { ...process.env }
    for (const key of Object.keys(env)) {
        if (
            /^npm_config_(argv|dry_run|version_commit_hooks|version_git_message|version_git_tag|version_tag_prefix)$/iu.test(
                key
            )
        )
            delete env[key]
    }
    const options = { cwd, encoding: 'utf8', env }
    if (process.platform !== 'win32') return execFileSync('npm', args, options)
    const cli = join(
        dirname(process.execPath),
        'node_modules',
        'npm',
        'bin',
        'npm-cli.js'
    )
    return execFileSync(process.execPath, [cli, ...args], options)
}
