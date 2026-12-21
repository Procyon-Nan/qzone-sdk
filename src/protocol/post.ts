import type { QzoneId } from '../types.js'
import { QzoneParseError } from '../errors.js'
import { parseCommentSnapshot } from './comment.js'
import { extractCreatedAt } from './time.js'
import type { ProtocolPost, ProtocolPostAction } from './types.js'
import { parseMedia } from './media.js'
import { normalizeUrl } from './media-url.js'
import { parseShareCard } from './share.js'
import {
    asRecord,
    firstRecord,
    firstValue,
    type ProtocolRecord,
    toBoolean,
    toInteger,
    toText
} from './value.js'
import {
    extractContent,
    extractMarkupAttribute,
    extractNickname,
    extractPostId,
    resolvePostAuthor
} from './post-fields.js'

const DETAIL_CONTAINER_KEYS = [
    'data',
    'feed',
    'feeds',
    'feedinfo',
    'feedInfo',
    'item',
    'items',
    'msg',
    'msglist',
    'cell',
    'cells',
    'shuoshuo'
] as const

export function mergeProtocolPost(
    list: ProtocolPost,
    detail: ProtocolRecord
): ProtocolPost {
    return parseProtocolPost(detail, list.authorId, 'detail', list)
}

export function parseProtocolPost(
    raw: ProtocolRecord,
    defaultAuthorId: QzoneId = '',
    source: 'feed' | 'detail' = 'feed',
    list?: ProtocolPost
): ProtocolPost {
    const common =
        firstRecord(raw, ['common', 'comm', 'cell_comm', 'cellComm']) ?? {}
    const author = resolvePostAuthor(raw)
    const authorId = author.id || defaultAuthorId
    const id = extractPostId(raw)
    const previous = list?.action
    const appId =
        toInteger(common.appid) ||
        toInteger(Object.hasOwn(raw, 'appid') ? raw.appid : previous?.appId) ||
        toInteger(extractMarkupAttribute(raw, 'data-appid')) ||
        311
    const operation = firstRecord(raw, ['operation', 'cell_operation']) ?? {}
    const parameters = asRecord(operation.busi_param) ?? {}
    const businessParameters =
        previous?.appId === 4
            ? { ...previous.businessParameters, ...parameters }
            : previous && !Object.hasOwn(operation, 'busi_param')
              ? previous.businessParameters
              : { ...parameters }
    const album = resolveAlbum(raw, source, appId, parameters, previous)
    const like = asRecord(raw.like) ?? {}
    const likeValue = (
        fields: string[],
        aliases: string[],
        attribute: string,
        fallback: unknown
    ) => {
        const value = firstValue(like, fields) ?? firstValue(raw, aliases)
        if (value !== undefined) return value
        const markup = extractMarkupAttribute(raw, attribute)
        if (
            markup ||
            fields.some((key) => Object.hasOwn(like, key)) ||
            aliases.some((key) => Object.hasOwn(raw, key))
        )
            return markup
        return fallback
    }
    const likeKey = (keys: string[], fallback?: string) => {
        if (
            fallback !== undefined &&
            !keys.some(
                (key) => Object.hasOwn(raw, key) || Object.hasOwn(common, key)
            )
        )
            return fallback
        return (
            toText(firstValue(raw, keys)).trim() ||
            toText(firstValue(common, keys)).trim() ||
            computeLikeKey(appId, authorId, id)
        )
    }

    const authorAvatarUrl =
        normalizeUrl(
            firstValue(author.user, [
                'avatar',
                'avatarUrl',
                'figureurl',
                'logimg'
            ]) ?? author.fields.logimg
        ) || list?.authorAvatarUrl
    const share = appId === 202 ? parseShareCard(raw) : undefined
    const media = parseMedia(raw, {
        postId: list?.id ?? id,
        authorId: list?.authorId ?? authorId
    })
    const snapshot = parseCommentSnapshot(raw)
    // 相册动态的评论由独立接口核对。
    const commentsComplete =
        source === 'detail' && appId !== 4 && snapshot.complete
    return Object.freeze({
        id: list?.id ?? id,
        authorId: list?.authorId ?? authorId,
        authorNickname:
            extractNickname(author.fields, author.user, authorId) ||
            list?.authorNickname ||
            '',
        ...(authorAvatarUrl ? { authorAvatarUrl } : {}),
        content: extractContent(raw, appId) || list?.content || '',
        ...(share || list?.share
            ? { share: Object.freeze({ ...list?.share, ...share }) }
            : {}),
        createdAt: extractCreatedAt(raw) ?? list?.createdAt ?? null,
        likeCount: toInteger(
            likeValue(
                ['num', 'likeNum', 'count'],
                ['likeNum', 'likenum', 'like_num'],
                'data-likecnt',
                list?.likeCount
            )
        ),
        liked: toBoolean(
            likeValue(
                ['isliked', 'ismylike', 'isLike', 'islike'],
                ['isliked', 'liked'],
                'data-islike',
                list?.liked
            )
        ),
        media: list && !media.length ? list.media : media,
        commentCount: Math.max(
            snapshot.rootCount,
            snapshot.reportedCount ?? 0,
            commentsComplete ? 0 : (list?.commentCount ?? 0)
        ),
        comments:
            list && !commentsComplete && !snapshot.items.length
                ? list.comments
                : snapshot.items,
        commentsComplete,
        action: Object.freeze({
            appId,
            ...album,
            currentLikeKey: likeKey(
                ['curkey', 'curlikekey'],
                previous?.currentLikeKey
            ),
            unlikeKey: likeKey(['unikey', 'unlikekey'], previous?.unlikeKey),
            businessParameters: Object.freeze(businessParameters)
        })
    })
}

function resolveAlbum(
    raw: ProtocolRecord,
    source: 'feed' | 'detail',
    appId: number,
    parameters: ProtocolRecord,
    previous?: ProtocolPostAction
) {
    if (appId !== 4 && !previous?.batchId && !previous?.albumComments) return {}
    const id = firstRecord(raw, ['id', 'cell_id'])
    const subid = toText(id?.subid).trim()
    const reported = appId === 4 && subid && subid !== '0' ? subid : undefined
    const batchId = previous?.batchId ?? reported
    const target = previous?.albumComments
    if (
        reported &&
        (target?.kind === 'video' ||
            (previous?.batchId && previous.batchId !== reported))
    ) {
        throw new QzoneParseError('相册详情返回的上传批次与动态不一致', {
            context: { operation: 'post.detail', endpoint: 'post.detail.h5' }
        })
    }

    // 已知评论目标时，仍须核对未返回 subid 的详情中提供的素材定位。
    const detail =
        appId === 4 || (!target && batchId)
            ? albumComments(
                  raw,
                  source,
                  id,
                  parameters,
                  target ? reported : batchId
              )
            : undefined
    if (
        target &&
        detail &&
        (target.albumId !== detail.albumId ||
            (detail.kind === 'video' && target.photoId !== detail.photoId))
    ) {
        throw new QzoneParseError('相册详情返回的评论目标与动态不一致', {
            context: { operation: 'post.detail', endpoint: 'post.detail.h5' }
        })
    }
    const albumCommentsTarget = target ?? detail
    return {
        batchId,
        ...(albumCommentsTarget ? { albumComments: albumCommentsTarget } : {})
    }
}

function albumComments(
    raw: ProtocolRecord,
    source: 'feed' | 'detail',
    id: ProtocolRecord | null,
    parameters: ProtocolRecord,
    batchId: string | undefined
) {
    const video = firstRecord(raw, ['video', 'cell_video'])
    if (
        !batchId &&
        (!toText(video?.videoid).trim() ||
            (source === 'feed' && (!id || !Object.hasOwn(id, 'subid'))))
    )
        return undefined
    const pic = firstRecord(raw, ['pic', 'cell_pic'])
    const photoData = pic?.picdata
    const photos = Array.isArray(photoData)
        ? photoData
        : asRecord(photoData)?.pic
    const first = Array.isArray(photos) ? asRecord(photos[0]) : undefined
    const albumId =
        toText(pic?.albumid).trim() ||
        toText(video?.albumid).trim() ||
        toText(parameters['20']).trim()
    const photoId =
        toText(first?.lloc).trim() ||
        toText(video?.lloc).trim() ||
        toText(parameters['1']).trim()
    if (!albumId || !photoId) return undefined
    return Object.freeze(
        batchId
            ? { kind: 'batch' as const, albumId, photoId, batchId }
            : { kind: 'video' as const, albumId, photoId }
    )
}

export function findPostDetail(
    value: unknown,
    target: { readonly id: QzoneId; readonly authorId: QzoneId }
): ProtocolRecord | null {
    const visit = (node: unknown, depth: number): ProtocolRecord | null => {
        if (depth < 0 || typeof node !== 'object' || node === null) {
            return null
        }
        if (Array.isArray(node)) {
            const limit = Math.min(node.length, 100)
            for (let i = 0; i < limit; i++) {
                const found = visit(node[i], depth - 1)
                if (found) {
                    return found
                }
            }
            return null
        }

        const record = asRecord(node)!
        if (extractPostId(record) === target.id) {
            const { id } = resolvePostAuthor(record)
            if (!id || id === target.authorId) return record
        }
        for (const key of DETAIL_CONTAINER_KEYS) {
            const found = visit(record[key], depth - 1)
            if (found) {
                return found
            }
        }
        return null
    }

    const exact = visit(value, 6)
    if (exact) {
        return exact
    }

    let candidate = asRecord(value)
    for (let depth = 0; candidate && depth < 3; depth += 1) {
        const nested = asRecord(candidate.data)
        if (!nested) {
            break
        }
        candidate = nested
    }
    if (
        !candidate ||
        extractPostId(candidate) ||
        !looksLikePostDetail(candidate) ||
        DETAIL_CONTAINER_KEYS.some((key) => Object.hasOwn(candidate, key))
    )
        return null
    const author = resolvePostAuthor(candidate).id
    return !author || author === target.authorId ? candidate : null
}

function computeLikeKey(appId: number, authorId: string, id: string): string {
    if (!authorId || !id) {
        return ''
    }
    return appId === 311
        ? `http://user.qzone.qq.com/${authorId}/mood/${id}`
        : `http://user.qzone.qq.com/${authorId}/app/${appId}/${id}`
}

function looksLikePostDetail(record: ProtocolRecord): boolean {
    return [
        'content',
        'con',
        'summary',
        'cell_summary',
        'commentlist',
        'comments',
        'like',
        'pic',
        'pics'
    ].some((key) => Object.hasOwn(record, key))
}
