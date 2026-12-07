# Targeted Orca answer recovery

Normal startup never enqueues an accepted `uncertain/answer` row unless `/stop` owns it. This prevents a routine restart from sweeping old answer-reconcile rows. The in-process operator entry point targets one source at a time:

```ts
await supervisor.recoverOrcaAnswerOnce(profile, appId, sourceMessageId);
```

The call is one-shot per dispatcher instance and returns `recovered`, `refused`, or `deferred`. `refused` leaves the row alone. `deferred` preserves the Home fence for later review. A caller must use the already running supervisor that owns the configured app; the method does not start ordinary recovery.

The selection key is exactly `appId + NUL + sourceMessageId`, read with `ledger.get`. The row must be `uncertain` in answer phase with `reasonCode=reconcile` and `lastConfirmedStatus=send_accepted`, hold the original accepted receipt and nonce, match the configured Home and dispatch token, and have a complete original source route and prompt. It must have no stop, verified answer, outbound intent, outbound claim or sent reply. The receipt must revalidate against the exact orphaned Home lease. The call then resumes only that row in `resume` mode; it never sends another Orca request. A successful verified read writes the answer to the ledger and runs the existing source reply claim, permission check, UUID and dedupe path.

Offline deterministic procedure:

1. Use temporary `HOME`, ledger roots, fake Orca CLI and fake Feishu transport as in `tests/integration/bot/orca-im-recovery.test.ts`; create one accepted answer-reconcile target plus unrelated pending, uncertain and sent rows.
2. Call `recoverAnswerOnce(appId, sourceMessageId)` for the target and verify the only changed body row is the target. Verify its `requestId` is unchanged, its adapter checkpoint is `resume`, and the reply uses the original `replyToMessageId` and dispatch UUID.
3. Repeat the call on the same dispatcher and verify it returns `refused` without further adapter or Feishu calls.
4. Run the focused test with `npx --yes pnpm@10.33.0 exec vitest run tests/integration/bot/orca-im-recovery.test.ts -t "explicitly targeted legacy answer" --reporter=verbose`.

The API deliberately refuses legacy rows without complete original route evidence, rows whose Home/session or receipt changed, live or ambiguous Home ownership, and rows with any existing outbound state.
