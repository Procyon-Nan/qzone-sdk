import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import {
    QzoneError,
    QzoneValidationError,
    type QzoneLogEvent,
    type QzoneSession,
    type QzoneSessionInput
} from '../../src/index.js'

type Summary = Readonly<Record<string, unknown>>

export class E2eEvidence {
    readonly #logs: QzoneLogEvent[] = []
    #requestSequence = 0
    #writeTail: Promise<void> = Promise.resolve()
    private constructor(
        readonly directory: string,
        private readonly baseFetch: typeof globalThis.fetch
    ) {}

    static async create(runId: string, baseFetch = globalThis.fetch) {
        const directory = resolve('tmp', 'e2e', runId)
        await mkdir(directory, { recursive: true })
        return new E2eEvidence(directory, baseFetch)
    }

    readonly logger = (event: QzoneLogEvent) => this.#logs.push(event)

    readonly fetch: typeof globalThis.fetch = (input, init) => {
        const request = new Request(input, init)
        return this.#record(
            'requests.ndjson',
            { sequence: ++this.#requestSequence, method: request.method },
            () => this.baseFetch(request),
            (response) => ({ statusCode: response.status })
        )
    }

    step<T>(
        name: string,
        run: () => Promise<T> | T,
        summarize: (result: T) => Summary
    ) {
        return this.#record('steps.ndjson', { name }, run, (result) => ({
            status: 'passed',
            details: summarize(result)
        }))
    }

    async #record<T>(
        file: string,
        fields: Summary,
        run: () => Promise<T> | T,
        summarize: (result: T) => Summary
    ): Promise<T> {
        const startedAt = new Date().toISOString()
        const started = performance.now()
        const finish = (entry: Summary) =>
            this.#append(file, {
                ...fields,
                startedAt,
                durationMs: Math.round(performance.now() - started),
                ...entry
            })
        let result: T
        try {
            result = await run()
        } catch (error) {
            await finish({ status: 'failed', error: serializeError(error) })
            throw error
        }
        await finish(summarize(result))
        return result
    }

    note(name: string, details: Summary) {
        return this.#append('steps.ndjson', {
            name,
            status: 'recorded',
            startedAt: new Date().toISOString(),
            durationMs: 0,
            details
        })
    }

    saveSession(session: QzoneSession) {
        return this.#save('session-summary.json', {
            updatedAt: session.updatedAt,
            cookieCount: Object.keys(session.cookies).length,
            tokenCount: Object.keys(session.tokens).length
        })
    }

    async finish(error?: unknown) {
        await this.#save('sdk-logs.json', this.#logs)
        await this.#save('result.json', {
            status: error === undefined ? 'passed' : 'failed',
            finishedAt: new Date().toISOString(),
            requestCount: this.#requestSequence,
            ...(error === undefined ? {} : { error: serializeError(error) })
        })
    }

    #append(file: string, entry: Summary) {
        const path = resolve(this.directory, file)
        const write = this.#writeTail.then(() =>
            appendFile(path, JSON.stringify(entry) + '\n')
        )
        this.#writeTail = write.catch(() => undefined)
        return write
    }
    #save(file: string, value: unknown) {
        return writeFile(
            resolve(this.directory, file),
            JSON.stringify(value, null, 2) + '\n'
        )
    }
}

export async function loadE2eConfig() {
    const env = process.env
    if (env.QZONE_E2E_ALLOW_WRITES !== '1')
        throw new QzoneValidationError(
            '真实 E2E 写操作需要 QZONE_E2E_ALLOW_WRITES=1'
        )
    const expectedAccountId = env.QZONE_E2E_EXPECTED_ACCOUNT_ID?.trim()
    if (!expectedAccountId)
        throw new QzoneValidationError(
            '真实 E2E 写操作需要 QZONE_E2E_EXPECTED_ACCOUNT_ID'
        )
    const text =
        env.QZONE_E2E_SESSION_JSON ??
        (await readFile(
            env.QZONE_E2E_SESSION_FILE ?? 'tmp/qzone-session.json',
            'utf8'
        ))
    const session: unknown = JSON.parse(text)
    if (!session || typeof session !== 'object' || !('cookies' in session))
        throw new TypeError('E2E Session JSON 必须是包含 cookies 的对象')
    return {
        session: session as QzoneSessionInput,
        expectedAccountId,
        profileUserId: env.QZONE_E2E_PROFILE_USER_ID?.trim() || undefined
    }
}

export function createBmpImage() {
    // 32 像素宽的 24 位像素行已按四字节对齐。
    const pixels = 32 * 32 * 3
    const bytes = Buffer.alloc(54 + pixels)
    bytes.write('BM')
    bytes.writeUInt32LE(bytes.length, 2)
    bytes.writeUInt32LE(54, 10)
    bytes.writeUInt32LE(40, 14)
    bytes.writeUInt32LE(32, 18)
    bytes.writeUInt32LE(32, 22)
    bytes.writeUInt16LE(1, 26)
    bytes.writeUInt16LE(24, 28)
    bytes.writeUInt32LE(pixels, 34)
    return bytes.fill(Buffer.from([0x40, 0x80, 0xc0]), 54)
}

export function serializeError(error: unknown): Summary {
    if (!(error instanceof QzoneError))
        return { name: error instanceof Error ? error.name : 'UnknownError' }
    const { name, code, context } = error
    if (!context) return { name, code }
    const { operation, endpoint, statusCode, serviceCode, retryCount } = context
    return {
        name,
        code,
        context: { operation, endpoint, statusCode, serviceCode, retryCount }
    }
}
