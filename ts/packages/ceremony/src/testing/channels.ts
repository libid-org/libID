/** Same-process stand-in for BroadcastChannel: delivers at once, to every other open channel of a name. */
export class FakeBroadcastChannel {
  static open = new Set<FakeBroadcastChannel>()
  onmessage: ((event: { data: unknown }) => void) | null = null

  constructor(readonly name: string) {
    FakeBroadcastChannel.open.add(this)
  }

  postMessage(data: unknown) {
    if (!FakeBroadcastChannel.open.has(this)) throw new Error('Closed channel')
    for (const channel of [...FakeBroadcastChannel.open])
      if (channel !== this && channel.name === this.name) channel.onmessage?.({ data })
  }

  close() {
    FakeBroadcastChannel.open.delete(this)
  }
}
