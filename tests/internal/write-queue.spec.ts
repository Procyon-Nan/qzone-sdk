import { expect, it, vi } from 'vitest'
import { WriteQueue } from '../../src/internal/write-queue.js'

it('skips cancelled writes and continues in FIFO order after failure', async () => {
    const queue = new WriteQueue()
    const controller = new AbortController()
    const cancelledRun = vi.fn()
    const order: number[] = []
    let release!: () => void
    const pending = new Promise<void>((resolve) => {
        release = resolve
    })

    const first = queue.run(undefined, async () => {
        await pending
        order.push(1)
    })
    const cancelled = queue.run(controller.signal, cancelledRun)
    const failure = queue.run(undefined, async () => {
        order.push(2)
        throw new Error('failed')
    })
    const last = queue.run(undefined, async () => order.push(3))

    controller.abort()
    await expect(cancelled).rejects.toMatchObject({ code: 'QZONE_CANCELLED' })
    expect(order).toEqual([])
    release()
    await first
    await expect(failure).rejects.toThrow('failed')
    await last
    expect(cancelledRun).not.toHaveBeenCalled()
    expect(order).toEqual([1, 2, 3])
    expect(queue.busy).toBe(false)
})
