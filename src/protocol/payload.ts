import { QzoneAuthError, QzoneRequestError } from '../errors.js'
import { asRecord, firstValue, toText, type ProtocolRecord } from './value.js'

const STATUS_KEYS = ['ret', 'code', 'err', 'error']
const AUTH_MESSAGE = /登录|失效|skey|g_tk|cookie|expired|login/iu

/** 只校验顶层和第一层 data，深层的 code 属于业务内容。 */
export function assertPayloadSuccess(value: unknown, endpoint: string) {
    const root = asRecord(value)
    const data = asRecord(root?.data)
    let hasStatus = false
    for (const record of [root, data]) {
        if (!record) continue
        for (const key of STATUS_KEYS) {
            const status = record[key]
            if (status == null) continue
            if (status !== 0 && status !== '0' && status !== false)
                throwServiceError(record, endpoint, status)
            hasStatus = true
        }
    }
    return { root, data, hasStatus }
}

export function readReceipt(value: unknown, endpoint: string) {
    const { root, data, hasStatus } = assertPayloadSuccess(value, endpoint)
    const records = root ? [root] : []
    let current = data
    while (current) {
        records.push(current)
        if (records.length === 4) break
        current = asRecord(current.data)
    }
    return { records, hasStatus }
}

export interface MutationReceipt {
    readonly id: string | null
    readonly message?: string
}

export function parseMutationReceipt(
    value: unknown,
    endpoint: string
): MutationReceipt | undefined {
    const { records, hasStatus } = readReceipt(value, endpoint)
    let id = ''
    if (endpoint === 'post.publish')
        id = firstText(records, ['fid', 'tid'], '0')
    else if (endpoint.startsWith('comment.'))
        id = firstText(records, ['commentid', 'commentId'], '0')
    if (!id && !hasStatus) return

    const message = firstText(records, ['msg', 'message'])
    return { id: id || null, ...(message ? { message } : {}) }
}

export function firstText(
    records: readonly ProtocolRecord[],
    keys: readonly string[],
    ignore?: string
): string {
    for (const record of records) {
        for (const key of keys) {
            const value = record[key]
            if (typeof value === 'string' || typeof value === 'number') {
                const text = String(value).trim()
                if (text && text !== ignore) return text
            }
        }
    }
    return ''
}

function throwServiceError(
    record: ProtocolRecord,
    endpoint: string,
    status: unknown
): never {
    const serviceCode = toServiceCode(status)
    const message = toText(
        firstValue(record, ['msg', 'message', 'text'])
    ).trim()
    const context = {
        endpoint,
        ...(serviceCode === undefined ? {} : { serviceCode })
    }
    if (serviceCode === -3000 || AUTH_MESSAGE.test(message)) {
        throw new QzoneAuthError(message || 'QQ 空间登录态已失效', {
            context
        })
    }
    throw new QzoneRequestError('QQ 空间接口返回错误', { context })
}

function toServiceCode(value: unknown): number | undefined {
    if (
        typeof value !== 'number' &&
        !(typeof value === 'string' && value.trim())
    )
        return undefined
    const numeric = Number(value)
    return Number.isFinite(numeric) ? numeric : undefined
}
