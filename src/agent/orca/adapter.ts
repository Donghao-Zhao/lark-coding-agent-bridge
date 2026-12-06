import type { OrcaConfig } from '../../config/profile-schema';
import { ORCA_CAPABILITY } from '../capability';
import { checkAgentAvailability } from '../preflight';
import type { AgentAdapter, AgentEvent, AgentRun, AgentRunOptions } from '../types';
import { askOrcaText } from './ask';
import { OrcaAskError } from './checkpoint';
import { validateOrcaSession } from './send';

export class OrcaAdapter implements AgentAdapter {
  readonly capability = ORCA_CAPABILITY;
  readonly id = this.capability.agentId;
  readonly displayName = 'Orca';
  private readonly session: string;
  private readonly timeoutMs?: number;

  constructor(config: OrcaConfig) {
    validateOrcaSession(config.session);
    this.session = config.session;
    this.timeoutMs = config.timeoutMs;
  }

  checkAvailability() {
    const binaryPath = process.env.ORCA_CLI_COMMAND || 'orca';
    return checkAgentAvailability({ agentId: 'orca', agentName: this.displayName, command: 'orca', binaryPath });
  }

  async isAvailable() { return (await this.checkAvailability()).ok; }

  run(opts: AgentRunOptions): AgentRun {
    const stop = new AbortController();
    const signal = opts.signal ? AbortSignal.any([stop.signal, opts.signal]) : stop.signal;
    const execute = async (): Promise<AgentEvent> => {
      try {
        if (opts.images?.length) throw new OrcaAskError('Orca supports text input only.', 'terminal');
        const { answer } = await askOrcaText(this.session, opts.prompt, this.timeoutMs, opts.orcaCheckpoint, signal);
        return { type: 'final_text', content: answer };
      } catch (err) {
        const orcaDisposition = err instanceof OrcaAskError ? err.disposition : 'reconcile';
        return { type: 'error', orcaDisposition, message: 'Local Orca run did not deliver a verified answer.',
          terminationReason: err instanceof OrcaAskError ? err.termination : 'failed' };
      }
    };
    const result = execute();
    const interrupted: AgentEvent = { type: 'error', message: 'Local Orca observation stopped.',
      orcaDisposition: 'resume_wait', terminationReason: 'interrupted' };
    return {
      runId: opts.runId,
      events: (async function* () {
        const event = await result;
        if (event.type === 'error') { yield event; return; }
        if (signal.aborted) { yield interrupted; return; }
        yield event;
        if (signal.aborted) yield interrupted;
        else yield { type: 'done', terminationReason: 'normal' } as const;
      })(),
      async stop() { stop.abort(); },
      waitForExit(timeoutMs) {
        return new Promise(resolve => {
          const timer = setTimeout(() => resolve(false), timeoutMs);
          void result.then(() => { clearTimeout(timer); resolve(true); });
        });
      },
    };
  }
}
