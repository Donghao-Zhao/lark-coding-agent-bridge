# Targeted Orca answer recovery

Normal startup never enqueues an accepted `uncertain/answer` row unless `/stop` owns it. This prevents a routine restart from sweeping old answer-reconcile rows. Use the CLI against the already-running matching bridge service:

```sh
lark-channel-bridge orca-recover-answer \
  --profile <profile> \
  --app-id <app-id> \
  --source-message-id <source-message-id>
```

When the service uses a custom `LARK_CHANNEL_HOME`, add `--root-dir <same-root>`. The command requires a live process-registry entry matching the exact profile and app ID. It writes one 0600 request under that app's hashed inbox-control directory; the running dispatcher claims and answers it. The command never starts another bridge or Orca session. It prints one of `recovered`, `terminal`, `refused`, or `deferred`. `recovered` requires a durable outbound-sent row with a nonempty Feishu message receipt for the same original request/source. `terminal` means recovery durably completed without a Feishu body, such as answer-unverifiable or authorization-denied. `refused` leaves the row alone. `deferred` means the service did not complete a safe recovery during the request window; inspect the exact ledger row and Home lease before issuing another request.

The selection key is exactly `appId + NUL + sourceMessageId`, read with `ledger.get`. The row must be `uncertain` in answer phase with `reasonCode=reconcile` and `lastConfirmedStatus=send_accepted`, hold the original accepted receipt and nonce, match the configured Home and dispatch token, and have a complete original source route and prompt. It must have no stop, verified answer, outbound intent, outbound claim or sent reply. The receipt must revalidate against the exact orphaned Home lease. The call then resumes only that row in `resume` mode; it never sends another Orca request. A successful verified read writes the answer to the ledger and runs the existing source reply claim, permission check, UUID and dedupe path.

The reviewed desensitized production DM has a trusted `source.original` p2p proof containing app ID, chat ID, human open ID and sender type, and its outer message ID, reply target, app, session and dispatch token match the accepted row and lease. Recovery requires this persisted proof. A legacy DM row missing `source.original` is refused and stays fenced; group and topic recovery remain strict.

Offline deterministic procedure:

1. Use temporary `HOME`, profile config, process registry, ledger roots, fake Orca CLI and fake Feishu transport as in `tests/integration/bot/orca-working-reaction.test.ts`.
2. Seed the production-shaped DM route with `source.original`, its accepted receipt, exact Home nonce and an answer-reconcile row; start the normal `startChannel` dispatcher.
3. Invoke `runOrcaAnswerRecovery` with that service's profile/app/source IDs (the CLI action uses the same function). Verify the adapter resumes the original `requestId`, the original Feishu message is replied to once with the stored UUID, and the Orca `send` count does not increase.
4. Replay the same command and verify `refused`; separately issue a missing-source request and a valid-but-deferred target. Both leave unrelated rows unchanged.
5. Run the focused test with `npx --yes pnpm@10.33.0 exec vitest run tests/integration/bot/orca-working-reaction.test.ts -t "real running profile service control" --reporter=verbose`.

The API deliberately refuses legacy rows without complete original route evidence, rows whose Home/session or receipt changed, live or ambiguous Home ownership, and rows with any existing outbound state.

Terminal cleanup uses separate evidence rules. Only an exact `done/own/success` proof can accompany an answer-unverifiable terminal. Exact `done/own/failure`, `done/own/cancellation`, and valid matching pre-turn refusal proofs can close a bodyless request. Shared/non-own outcomes and identity mismatches remain fenced. Old disk `stoppedTerminal` rows remain readable; exact legacy own failure/cancellation/refusal proofs are upgraded to the bodyless terminal state before their original lease is released, while shared observations are refused as authority.
