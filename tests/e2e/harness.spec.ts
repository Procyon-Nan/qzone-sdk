import { randomUUID } from 'node:crypto'
import { readFile, rm } from 'node:fs/promises'
import { resolve } from 'node:path'
import { expect, it } from 'vitest'
import { QzoneRequestError } from '../../src/index.js'
import { E2eEvidence } from './harness.js'

it('logs request status and SDK error context without credentials or bodies', async () => {
    const evidence = await E2eEvidence.create(
        'harness-' + randomUUID(),
        async () =>
            new Response('response-secret', {
                status: 404,
                headers: { 'set-cookie': 'p_skey=response-cookie' }
            })
    )
    try {
        const failed = evidence.step(
            'post.detail',
            async () => {
                const response = await evidence.fetch(
                    'https://h5.qzone.qq.com/detail?g_tk=query-secret',
                    {
                        method: 'POST',
                        headers: { cookie: 'p_skey=request-cookie' },
                        body: 'content=body-secret'
                    }
                )
                throw new QzoneRequestError('secret message', {
                    context: {
                        endpoint: 'post.detail.h5',
                        statusCode: response.status,
                        responseSnippet: await response.text()
                    }
                })
            },
            () => ({})
        )
        await expect(failed).rejects.toBeInstanceOf(QzoneRequestError)
        const read = (file: string) =>
            readFile(resolve(evidence.directory, file), 'utf8')
        const request = await read('requests.ndjson')
        const step = await read('steps.ndjson')
        expect(JSON.parse(request)).toMatchObject({
            method: 'POST',
            statusCode: 404
        })
        expect(JSON.parse(step).error).toEqual({
            name: 'QzoneRequestError',
            code: 'QZONE_REQUEST',
            context: { endpoint: 'post.detail.h5', statusCode: 404 }
        })
        expect(request + step).not.toMatch(
            /https:|g_tk|skey|cookie|secret|content/iu
        )
    } finally {
        await rm(evidence.directory, { recursive: true, force: true })
    }
})
