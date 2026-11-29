import type { QzoneId } from '../types.js'
import { QzoneParseError } from '../errors.js'
import { parseCommentSnapshot } from './comment.js'
import { extractCreatedAt } from './time.js'
import type { ProtocolPost } from './types.js'
import { parseMedia, type MediaTarget } from './media.js'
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
    resolvePostAuthor,
    normalizeUrl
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

export function parseProtocolPost(
    value: unknown,
    defaultAuthorId: QzoneId = '',
    source: 'feed' | 'detail' = 'feed',
    mediaTarget?: MediaTarget
): ProtocolPost {
    const raw = asRecord(value) ?? {}
    const common =
        firstRecord(raw, ['common', 'comm', 'cell_comm', 'cellComm']) ?? {}
    const author = resolvePostAuthor(raw)
    const like = firstRecord(raw, ['like']) ?? {}
    const comment = firstRecord(raw, ['comment']) ?? {}
    const operation = firstRecord(raw, ['operation', 'cell_operation']) ?? {}
    const authorId = author.id || defaultAuthorId
    const id = extractPostId(raw)
    const appId =
        toInteger(common.appid) ||
        toInteger(raw.appid) ||
        toInteger(extractMarkupAttribute(raw, 'data-appid')) ||
        311
    const createdAt = extractCreatedAt(raw)
    const share = appId === 202 ? parseShareCard(raw) : undefined
    const commentSnapshot = parseCommentSnapshot(raw)
    const comments = commentSnapshot.items
    const commentCount = Math.max(
        toInteger(firstValue(comment, ['num', 'commentcount'])),
        toInteger(firstValue(raw, ['cmtnum', 'commentnum'])),
        commentSnapshot.reportedCount ?? 0,
        commentSnapshot.rootCount
    )
    const markupLikeCount = extractMarkupAttribute(raw, 'data-likecnt')
    const markupLiked = extractMarkupAttribute(raw, 'data-islike')
    const structuredLikeCount = firstValue(like, ['num', 'likeNum', 'count'])
    const rawLikeCount = firstValue(raw, ['likeNum', 'likenum', 'like_num'])
    const fallbackKey = computeLikeKey(appId, authorId, id)
    const businessParameters = asRecord(operation.busi_param) ?? {}
    const batchId = appId === 4 ? uploadBatchId(raw) : undefined
    const target = appId === 4 ? albumComments(raw, source, batchId) : undefined
    const authorAvatarUrl = normalizeUrl(
        firstValue(author.user, [
            'avatar',
            'avatarUrl',
            'figureurl',
            'logimg'
        ]) ?? author.fields.logimg
    )
    return Object.freeze({
        id,
        authorId,
        authorNickname: extractNickname(author.fields, author.user, authorId),
        ...(authorAvatarUrl ? { authorAvatarUrl } : {}),
        content: extractContent(raw, appId),
        ...(share ? { share } : {}),
        createdAt,
        likeCount: toInteger(
            structuredLikeCount ?? rawLikeCount ?? markupLikeCount
        ),
        commentCount,
        liked: toBoolean(
            firstValue(like, ['isliked', 'ismylike', 'isLike', 'islike']) ??
                firstValue(raw, ['isliked', 'liked']) ??
                markupLiked
        ),
        media: parseMedia(raw, mediaTarget ?? { postId: id, authorId }),
        comments,
        // 相册动态的评论由独立接口核对。
        commentsComplete:
            source === 'detail' && appId !== 4 && commentSnapshot.complete,
        commentSnapshotPresent: commentSnapshot.present,
        action: Object.freeze({
            appId,
            batchId,
            ...(target ? { albumComments: target } : {}),
            currentLikeKey:
                toText(firstValue(raw, ['curkey', 'curlikekey'])).trim() ||
                toText(firstValue(common, ['curkey', 'curlikekey'])).trim() ||
                fallbackKey,
            unlikeKey:
                toText(firstValue(raw, ['unikey', 'unlikekey'])).trim() ||
                toText(firstValue(common, ['unikey', 'unlikekey'])).trim() ||
                fallbackKey,
            topicId:
                appId === 311
                    ? `${authorId}_${id}__1`
                    : `${authorId}_${createdAt ? Date.parse(createdAt) / 1_000 : ''}`,
            businessParameters: Object.freeze({ ...businessParameters })
        })
    })
}

export function mergeProtocolPost(
    listPost: ProtocolPost,
    detail: unknown
): ProtocolPost {
    const raw = asRecord(detail) ?? {}
    const detailPost = parseProtocolPost(
        { appid: listPost.action.appId, ...raw },
        listPost.authorId,
        'detail',
        { postId: listPost.id, authorId: listPost.authorId }
    )
    const listTarget = listPost.action.albumComments
    // 已知评论目标时，仍须核对未返回 subid 的详情中提供的素材定位。
    const reportedBatch = detailPost.action.batchId
    const batchId = listPost.action.batchId ?? reportedBatch
    const detailTarget =
        !listTarget && batchId && !reportedBatch
            ? albumComments(raw, 'detail', batchId)
            : detailPost.action.albumComments
    if (
        reportedBatch &&
        (listTarget?.kind === 'video' ||
            (listPost.action.batchId &&
                listPost.action.batchId !== reportedBatch))
    ) {
        throw new QzoneParseError('相册详情返回的上传批次与动态不一致', {
            context: { operation: 'post.detail', endpoint: 'post.detail.h5' }
        })
    }
    if (
        listTarget &&
        detailTarget &&
        (listTarget.albumId !== detailTarget.albumId ||
            (detailTarget.kind === 'video' &&
                listTarget.photoId !== detailTarget.photoId))
    ) {
        throw new QzoneParseError('相册详情返回的评论目标与动态不一致', {
            context: { operation: 'post.detail', endpoint: 'post.detail.h5' }
        })
    }
    const common = firstRecord(raw, ['common', 'comm', 'cell_comm', 'cellComm'])
    const operation = firstRecord(raw, ['operation', 'cell_operation'])
    const hasAppId = hasAnyKey(raw, ['appid']) || hasAnyKey(common, ['appid'])
    const target = listTarget ?? detailTarget
    const action = Object.freeze({
        batchId,
        ...(target ? { albumComments: target } : {}),
        appId: hasAppId ? detailPost.action.appId : listPost.action.appId,
        currentLikeKey:
            hasAnyKey(raw, ['curkey', 'curlikekey']) ||
            hasAnyKey(common, ['curkey', 'curlikekey'])
                ? detailPost.action.currentLikeKey
                : listPost.action.currentLikeKey,
        unlikeKey:
            hasAnyKey(raw, ['unikey', 'unlikekey']) ||
            hasAnyKey(common, ['unikey', 'unlikekey'])
                ? detailPost.action.unlikeKey
                : listPost.action.unlikeKey,
        topicId:
            hasAppId || detailPost.createdAt !== null
                ? detailPost.action.topicId
                : listPost.action.topicId,
        businessParameters:
            listPost.action.appId === 4
                ? Object.freeze({
                      ...listPost.action.businessParameters,
                      ...detailPost.action.businessParameters
                  })
                : hasAnyKey(operation, ['busi_param'])
                  ? detailPost.action.businessParameters
                  : listPost.action.businessParameters
    })
    const useDetailComments =
        detailPost.commentsComplete ||
        (detailPost.commentSnapshotPresent && detailPost.comments.length > 0)
    return Object.freeze({
        ...listPost,
        authorNickname: detailPost.authorNickname || listPost.authorNickname,
        ...(detailPost.authorAvatarUrl || listPost.authorAvatarUrl
            ? {
                  authorAvatarUrl:
                      detailPost.authorAvatarUrl ?? listPost.authorAvatarUrl
              }
            : {}),
        content: detailPost.content || listPost.content,
        ...(listPost.share || detailPost.share
            ? {
                  share: Object.freeze({
                      ...listPost.share,
                      ...detailPost.share
                  })
              }
            : {}),
        createdAt: detailPost.createdAt ?? listPost.createdAt,
        likeCount: hasLikeCount(raw)
            ? detailPost.likeCount
            : listPost.likeCount,
        commentCount: detailPost.commentsComplete
            ? detailPost.commentCount
            : Math.max(detailPost.commentCount, listPost.commentCount),
        liked: hasLiked(raw) ? detailPost.liked : listPost.liked,
        media: detailPost.media.length ? detailPost.media : listPost.media,
        comments: useDetailComments ? detailPost.comments : listPost.comments,
        commentsComplete: detailPost.commentsComplete,
        commentSnapshotPresent:
            detailPost.commentSnapshotPresent ||
            listPost.commentSnapshotPresent,
        action
    })
}

function uploadBatchId(raw: ProtocolRecord) {
    const id = toText(firstRecord(raw, ['id', 'cell_id'])?.subid).trim()
    return id && id !== '0' ? id : undefined
}

function albumComments(
    raw: ProtocolRecord,
    source: 'feed' | 'detail',
    batchId: string | undefined
) {
    const id = firstRecord(raw, ['id', 'cell_id'])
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
    const operation = firstRecord(raw, ['operation', 'cell_operation'])
    const parameters = asRecord(operation?.busi_param)
    const albumId =
        toText(pic?.albumid).trim() ||
        toText(video?.albumid).trim() ||
        toText(parameters?.['20']).trim()
    const photoId =
        toText(first?.lloc).trim() ||
        toText(video?.lloc).trim() ||
        toText(parameters?.['1']).trim()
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
    const visited = new Set<object>()

    const visit = (node: unknown, depth: number): ProtocolRecord | null => {
        if (depth < 0 || typeof node !== 'object' || node === null) {
            return null
        }
        if (visited.has(node)) {
            return null
        }
        visited.add(node)

        if (Array.isArray(node)) {
            for (const item of node.slice(0, 100)) {
                const found = visit(item, depth - 1)
                if (found) {
                    return found
                }
            }
            return null
        }

        const record = asRecord(node)
        if (!record) {
            return null
        }
        const postId = extractPostId(record)
        const authorId = resolvePostAuthor(record).id
        if (
            postId === target.id &&
            (!authorId || authorId === target.authorId)
        ) {
            return record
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
    return candidate &&
        !extractPostId(candidate) &&
        looksLikePostDetail(candidate) &&
        !DETAIL_CONTAINER_KEYS.some((key) => Object.hasOwn(candidate, key))
        ? candidate
        : null
}

function computeLikeKey(appId: number, authorId: string, id: string): string {
    if (!authorId || !id) {
        return ''
    }
    return appId === 311
        ? `http://user.qzone.qq.com/${authorId}/mood/${id}`
        : `http://user.qzone.qq.com/${authorId}/app/${appId}/${id}`
}

function hasLikeCount(raw: ProtocolRecord): boolean {
    const like = firstRecord(raw, ['like'])
    return (
        hasAnyKey(like, ['num', 'likeNum', 'count']) ||
        hasAnyKey(raw, ['likeNum', 'likenum', 'like_num']) ||
        extractMarkupAttribute(raw, 'data-likecnt') !== ''
    )
}

function hasLiked(raw: ProtocolRecord): boolean {
    const like = firstRecord(raw, ['like'])
    return (
        hasAnyKey(like, ['isliked', 'ismylike', 'isLike', 'islike']) ||
        hasAnyKey(raw, ['isliked', 'liked']) ||
        extractMarkupAttribute(raw, 'data-islike') !== ''
    )
}

function hasAnyKey(
    record: ProtocolRecord | null,
    keys: readonly string[]
): boolean {
    return record !== null && keys.some((key) => Object.hasOwn(record, key))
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
