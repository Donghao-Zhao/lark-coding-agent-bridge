import type { LarkChannel } from '@larksuite/channel';
import { AsyncLocalStorage } from 'node:async_hooks';
import { orcaOwnerPairTraffic } from '../config/orca-owner-binding';

const imReceive = 'im.message.receive_v1';
type SdkDispatch = (eventType: string, payload: unknown) => Promise<unknown>;
type SdkInvoke = (envelope: unknown, options?: unknown) => Promise<unknown>;

function isPairingEvent(raw: unknown): boolean {
  const content = (raw as { message?: { content?: unknown } } | undefined)?.message?.content;
  if (typeof content !== 'string') return false;
  if (orcaOwnerPairTraffic.test(content)) return true;
  // Catch JSON escapes as well as text that arrived unescaped on the wire.
  try { return orcaOwnerPairTraffic.test(JSON.stringify(JSON.parse(content))); } catch { return false; }
}

export function installOrcaOwnerPairingBoundary(
  channel: LarkChannel, claim?: { appId: string; receive(payload: unknown): Promise<void> },
): void {
  // SDK 0.6.1 dispatches a verified/decrypted event here. Its public raw
  // observer runs after the built-in normalizer and cannot consume the event.
  // Guard the pinned seam and refuse to start a pairing channel if it moves.
  const sdk = channel as unknown as { dispatchToHandlers?: SdkDispatch; dispatcher?: { invoke: SdkInvoke } };
  const dispatch = sdk.dispatchToHandlers;
  if (typeof dispatch !== 'function') {
    if (claim) throw new Error('Owner pairing requires the supported SDK dispatch boundary.');
    return;
  }
  const source = new AsyncLocalStorage<string | undefined>();
  if (claim) {
    const dispatcher = sdk.dispatcher;
    if (typeof dispatcher?.invoke !== 'function') throw new Error('Owner pairing requires the supported SDK event verifier.');
    const invoke = dispatcher.invoke;
    dispatcher.invoke = function (wire, options) {
      // The SDK flattens the V2 header and body. Keep the original App header
      // distinct from body fields. Only the verified callback below can claim.
      const envelope = wire as { schema?: unknown; header?: { event_type?: unknown; app_id?: unknown } } | undefined;
      if (envelope?.schema === '2.0' && envelope.header?.event_type === imReceive &&
          typeof envelope.header.app_id === 'string') {
        return source.run(envelope.header.app_id, () => invoke.call(this, wire, options));
      }
      return source.run(undefined, () => invoke.call(this, wire, options));
    };
  }
  sdk.dispatchToHandlers = async function (eventType, payload) {
    if (eventType === imReceive && claim && source.getStore() !== claim.appId) return;
    if (eventType === imReceive && isPairingEvent(payload)) {
      // Error objects from storage/SDK must never carry the message onward.
      await claim?.receive(payload).catch(() => {});
      return;
    }
    return dispatch.call(this, eventType, payload);
  };
}
