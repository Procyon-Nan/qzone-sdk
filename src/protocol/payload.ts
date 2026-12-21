import {
    QzoneAuthError,
    QzoneParseError,
    QzoneRequestError
} from '../errors.js'
import { asRecord, firstValue, toText, type ProtocolRecord } from './value.js'

const AUTH_MESSAGE = /登录|失效|skey|g_tk|cookie|expired|login/iu

/** 只校验顶层和第一层 data，深层的 code 属于业务内容。 */
export function assertPayloadSuccess(
    value: unknown,
    endpoint: string
): ProtocolRecord | null {
    const root = asRecord(value)
    if (!root) return null
    assertStatus(root, endpoint)
    const data = asRecord(root.data)
    if (data) assertStatus(data, endpoint)
    return data
}

export function receiptRecords(
    value: unknown,
    endpoint: string
): readonly ProtocolRecord[] {
    const root = asRecord(value)
    if (!root || !Object.keys(root).length)
        throw new QzoneParseError('写操作响应缺少回执', {
            context: { endpoint }
        })
    const records = [root]
    let data = assertPayloadSuccess(root, endpoint)
    while (data) {
        records.push(data)
        if (records.length === 4) break
        data = asRecord(data.data)
    }
    return records
}

export interface MutationReceipt {
    readonly id: string | null
    readonly message?: string
}

export function parseMutationReceipt(
    value: unknown,
    endpoint: string
): MutationReceipt {
    const records = receiptRecords(value, endpoint)
    const keys =
        endpoint === 'post.publish'
            ? ['fid', 'tid']
            : ['commentid', 'commentId']
    const id = firstText(records, keys)
    const message = firstText(records, ['msg', 'message'])
    return { id: id && id !== '0' ? id : null, ...(message ? { message } : {}) }
}

export function firstText(
    records: readonly ProtocolRecord[],
    keys: readonly string[]
): string {
    for (const record of records) {
        for (const key of keys) {
            const value = record[key]
            if (typeof value === 'string' || typeof value === 'number') {
                const text = String(value).trim()
                if (text) {
                    return text
                }
            }
        }
    }
    return ''
}

function assertStatus(record: ProtocolRecord, endpoint: string): void {
    for (const key of ['ret', 'code', 'err', 'error']) {
        const status = record[key]
        if (
            status == null ||
            status === false ||
            status === 0 ||
            status === '0'
        )
            continue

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
