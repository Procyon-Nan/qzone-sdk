import {
    QzoneAuthError,
    QzoneRequestError,
    QzoneValidationError
} from '../errors.js'
import type {
    QzoneId,
    QzoneSession,
    QzoneSessionInput,
    SessionChangeHandler,
    SessionInfo
} from '../types.js'
import {
    mergeCookies,
    parseAccountId,
    parseCookies,
    serializeCookies
} from './cookies.js'
import { computeGtk, gtkSourceOf } from './gtk.js'

interface SessionData {
    readonly accountId: QzoneId
    cookies: Map<string, string>
    readonly tokens: Map<QzoneId, string>
    updatedAt: string
}

export class SessionState {
    readonly #onSessionChange?: SessionChangeHandler
    readonly #boundAccountId: QzoneId
    #session: SessionData | null
    #persistencePending = false
    #persistenceTail: Promise<void> = Promise.resolve()

    constructor(
        input: QzoneSessionInput,
        onSessionChange?: SessionChangeHandler
    ) {
        this.#onSessionChange = onSessionChange
        this.#session = normalizeSession(input)
        this.#boundAccountId = this.#session.accountId
    }

    get accountId(): QzoneId {
        if (!this.#session)
            throw new QzoneValidationError('当前 Session 缺少账号')
        return this.#session.accountId
    }

    get cookieHeader(): string {
        return serializeCookies(this.#current.cookies)
    }

    get gtk(): number {
        return computeGtk(this.#current.cookies)
    }

    getToken(accountId: QzoneId): string | undefined {
        return this.#current.tokens.get(accountId)
    }

    getCookie(name: string): string | undefined {
        return this.#current.cookies.get(name)
    }

    getInfo(): SessionInfo {
        return {
            accountId: this.#session?.accountId ?? null,
            authenticated: this.#session !== null && this.gtk !== 0,
            gtkSource: this.#session
                ? gtkSourceOf(this.#session.cookies)
                : 'none',
            updatedAt: this.#session?.updatedAt ?? null,
            persistencePending: this.#persistencePending
        }
    }

    export(): QzoneSession {
        const { accountId, cookies, tokens, updatedAt } = this.#current
        return {
            accountId,
            cookies: Object.freeze(Object.fromEntries(cookies)),
            tokens: Object.freeze(Object.fromEntries(tokens)),
            updatedAt
        }
    }

    async update(input: QzoneSessionInput): Promise<void> {
        const session = normalizeSession(input)
        if (session.accountId !== this.#boundAccountId) {
            throw new QzoneValidationError('不能将 Session 更新为其他账号')
        }
        this.#session = session
        await this.#notifyChange()
    }

    async setToken(accountId: QzoneId, token: string): Promise<void> {
        const session = this.#current
        if (session.tokens.get(accountId) === token) return
        session.tokens.set(accountId, token)
        session.updatedAt = new Date().toISOString()
        await this.#notifyChange()
    }

    async mergeCookieUpdates(
        updates: ReadonlyMap<string, string | null>
    ): Promise<void> {
        const session = this.#current
        const cookies = mergeCookies(session.cookies, updates)
        resolveAccountId(cookies, session.accountId)
        session.cookies = cookies
        session.updatedAt = new Date().toISOString()
        await this.#notifyChange()
    }

    clear(): void {
        this.#session = null
        this.#persistencePending = false
    }

    get #current(): SessionData {
        if (!this.#session) {
            throw new QzoneAuthError('当前没有可用的 Session')
        }
        return this.#session
    }

    async #notifyChange(): Promise<void> {
        const onSessionChange = this.#onSessionChange
        if (!onSessionChange) return

        const snapshot = this.export()
        const persistence = this.#persistenceTail.then(async () => {
            try {
                await onSessionChange(snapshot)
                this.#persistencePending = false
            } catch (cause) {
                this.#persistencePending = true
                throw new QzoneRequestError('Session 持久化回调执行失败', {
                    cause,
                    context: { operation: 'session.persist' }
                })
            }
        })
        this.#persistenceTail = persistence.catch(() => undefined)
        await persistence
    }
}

function normalizeSession(input: QzoneSessionInput): SessionData {
    const cookies = parseCookies(input.cookies)
    const accountId = resolveAccountId(
        cookies,
        input.accountId && normalizeAccountId(input.accountId, '声明账号')
    )
    const tokens = new Map<QzoneId, string>()
    for (const [id, value] of Object.entries(input.tokens ?? {})) {
        const token = value.trim()
        if (token) tokens.set(normalizeAccountId(id, 'Token 账号'), token)
    }
    const timestamp = input.updatedAt ? new Date(input.updatedAt) : new Date()
    if (Number.isNaN(timestamp.getTime())) {
        throw new QzoneValidationError('Session 更新时间必须是有效时间')
    }
    return { accountId, cookies, tokens, updatedAt: timestamp.toISOString() }
}

function resolveAccountId(
    cookies: ReadonlyMap<string, string>,
    declared?: QzoneId
): QzoneId {
    const id = parseAccountId(cookies)
    if (id && declared && id !== declared) {
        throw new QzoneValidationError('Cookie 账号与声明账号不一致')
    }
    const accountId = id ?? declared
    if (!accountId) {
        throw new QzoneValidationError('无法从 Session 中确定账号')
    }
    return accountId
}

function normalizeAccountId(value: QzoneId, label: string): QzoneId {
    const normalized = value.trim().replace(/^[oO]+/u, '')
    if (!/^\d+$/u.test(normalized)) {
        throw new QzoneValidationError(`${label}必须是十进制数字字符串`)
    }
    return normalized
}
