export type FakeFetchStep =
    Response | ((request: Request) => Response | Promise<Response>)

export function createFakeFetch(steps: readonly FakeFetchStep[]) {
    const calls: Request[] = []
    const fetch: typeof globalThis.fetch = async (input, init) => {
        const request = new Request(input, init)
        const step = steps[calls.length]
        calls.push(request)
        if (!step)
            throw new Error(
                `Unexpected fetch call: ${request.method} ${request.url}`
            )
        return typeof step === 'function' ? step(request.clone()) : step.clone()
    }
    return { fetch, calls }
}
