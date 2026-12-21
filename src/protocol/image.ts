import { QzoneValidationError } from '../errors.js'
import type { PublishImageInput } from '../types.js'

const MIN_IMAGE_SIDE = 16

export interface MediaSnapshot {
    readonly name: string
    readonly data: Buffer<ArrayBuffer> | Blob
}

export interface PreparedPublishImage {
    readonly data: Buffer
    readonly name: string
    readonly width: number
    readonly height: number
    readonly qqType: number
}

export function snapshotMedia(input: PublishImageInput): MediaSnapshot {
    const name = typeof input?.name === 'string' ? input.name.trim() : ''
    if (!name) throw new QzoneValidationError('发布媒体文件名不能为空')
    if (input.mimeType !== undefined && typeof input.mimeType !== 'string') {
        throw new QzoneValidationError('发布媒体 MIME 类型必须是字符串')
    }
    const { data } = input
    if (data instanceof Blob) return { name, data }
    if (data instanceof Uint8Array || data instanceof ArrayBuffer) {
        const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data
        return { name, data: Buffer.from(bytes) }
    }
    throw new QzoneValidationError(
        '发布媒体数据必须是 Uint8Array、ArrayBuffer 或 Blob'
    )
}

export async function publishBytes(
    data: MediaSnapshot['data']
): Promise<Buffer<ArrayBuffer>> {
    if (!(data instanceof Blob)) return data
    try {
        return Buffer.from(await data.arrayBuffer())
    } catch (cause) {
        throw new QzoneValidationError('无法读取发布媒体数据', { cause })
    }
}

export async function preparePublishImage(
    input: MediaSnapshot
): Promise<PreparedPublishImage> {
    const { name } = input
    const data = await publishBytes(input.data)
    if (data.length === 0) {
        throw new QzoneValidationError(`图片 ${name} 的内容不能为空`)
    }
    const format = detectImageFormat(data)
    if (!format) {
        throw new QzoneValidationError(`图片 ${name} 的文件签名不受支持`)
    }
    const dimensions = readImageDimensions(data, format)
    if (!dimensions || dimensions.width <= 0 || dimensions.height <= 0) {
        throw new QzoneValidationError(`无法读取图片 ${name} 的有效尺寸`)
    }
    if (Math.min(dimensions.width, dimensions.height) < MIN_IMAGE_SIDE) {
        throw new QzoneValidationError(
            `图片 ${name} 的最短边不能小于 ${MIN_IMAGE_SIDE} 像素`
        )
    }

    return Object.freeze({
        data,
        name,
        ...dimensions,
        qqType: IMAGE_TYPES[format]
    })
}

const IMAGE_TYPES = { jpeg: 1, png: 3, gif: 2, bmp: 4, webp: 1 }
type ImageFormat = keyof typeof IMAGE_TYPES
const PNG_SIGNATURE = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a
])

function detectImageFormat(data: Buffer): ImageFormat | null {
    if (data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) {
        return 'jpeg'
    }
    if (data.subarray(0, 8).equals(PNG_SIGNATURE)) {
        return 'png'
    }
    const signature = data.toString('latin1', 0, 6)
    if (signature === 'GIF87a' || signature === 'GIF89a') {
        return 'gif'
    }
    if (data.toString('latin1', 0, 2) === 'BM') {
        return 'bmp'
    }
    if (
        data.toString('latin1', 0, 4) === 'RIFF' &&
        data.toString('latin1', 8, 12) === 'WEBP'
    ) {
        return 'webp'
    }
    return null
}

function readImageDimensions(
    data: Buffer,
    format: ImageFormat
): { readonly width: number; readonly height: number } | null {
    switch (format) {
        case 'png':
            return data.length >= 24 &&
                data.toString('latin1', 12, 16) === 'IHDR'
                ? {
                      width: data.readUInt32BE(16),
                      height: data.readUInt32BE(20)
                  }
                : null
        case 'gif':
            return data.length >= 10
                ? {
                      width: data.readUInt16LE(6),
                      height: data.readUInt16LE(8)
                  }
                : null
        case 'bmp':
            return data.length >= 26
                ? {
                      width: Math.abs(data.readInt32LE(18)),
                      height: Math.abs(data.readInt32LE(22))
                  }
                : null
        case 'jpeg':
            return readJpegDimensions(data)
        case 'webp':
            return readWebpDimensions(data)
    }
}

function readJpegDimensions(
    data: Buffer
): { readonly width: number; readonly height: number } | null {
    let index = 2
    while (index + 1 < data.length) {
        if (data[index] !== 0xff) {
            index += 1
            continue
        }
        while (data[index] === 0xff) {
            index += 1
        }
        const marker = data[index]
        index += 1
        if (marker === undefined || marker === 0xd9 || marker === 0xda) {
            return null
        }
        if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) {
            continue
        }
        if (index + 2 > data.length) {
            return null
        }
        const length = data.readUInt16BE(index)
        if (length < 2 || index + length > data.length) {
            return null
        }
        if (isStartOfFrame(marker) && length >= 7) {
            return {
                width: data.readUInt16BE(index + 5),
                height: data.readUInt16BE(index + 3)
            }
        }
        index += length
    }
    return null
}

function isStartOfFrame(marker: number): boolean {
    return [
        0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce,
        0xcf
    ].includes(marker)
}

function readWebpDimensions(
    data: Buffer
): { readonly width: number; readonly height: number } | null {
    const chunk = data.toString('latin1', 12, 16)
    if (chunk === 'VP8X' && data.length >= 30) {
        return {
            width: 1 + data.readUIntLE(24, 3),
            height: 1 + data.readUIntLE(27, 3)
        }
    }
    if (chunk === 'VP8 ' && data.length >= 30) {
        return {
            width: data.readUInt16LE(26) & 0x3fff,
            height: data.readUInt16LE(28) & 0x3fff
        }
    }
    if (chunk === 'VP8L' && data.length >= 25 && data[20] === 0x2f) {
        const value = data.readUInt32LE(21)
        return {
            width: 1 + (value & 0x3fff),
            height: 1 + ((value >>> 14) & 0x3fff)
        }
    }
    return null
}
