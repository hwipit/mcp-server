import { remoteScope, sessionForCall } from '../session-route.js';
import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import type { HwipApiClient } from '../api-client.js';
import { textResult, errorResult, hookNotConfiguredError, unresolvedSessionError, formatToolError } from '../error-format.js';
import { notingKeyChanges } from '../key-changes.js';
import { AskError, pollForResponse } from '../poll.js';
import { formatPushTitle, type McpServerConfig } from '../config.js';
import type { HookResponseWaiter } from '../ws-wait.js';
import { sanitizeText, recoverActions, STYLES, UNKNOWN_STYLE } from '../sanitize.js';
import { enterRemote, exitRemote, isSessionExitId, remoteTransitionFor } from '../remote-state.js';
import { cryptoReady, getKeyPair, getPublicKey } from '../crypto.js';
import { listenerDeviceId } from '../config.js';
import { TRUST_PATH } from '../trust-pins.js';
import {
  openAnswer,
  openSecretAnswer,
  prepareAsk,
  prepareSecretAsk,
  refusalMessage,
  type AskSealDeps,
  type OpenedAnswer,
  type OpenedSecretAnswer,
} from '../ask-seal.js';
import { liveAttach } from '../ask-context-attach.js';
import { NO_APP_DEVICE } from '../push-audience.js';
import { registerOverClient } from '../self-register.js';
import { saveAnswerFiles } from '../answer-files.js';
import { sweepExpiredSecrets, writeSecretFile } from '../secret-files.js';

/**
 * Apply the mode transition this answer implies, and tell the model where it
 * landed. The state itself lives in a file the prompt hooks also read, so the
 * two carriers agree without either re-deriving REMOTE from the transcript.
 *
 * `hwipState` is reported only when the server actually decided something. A
 * timeout onto a safe fallback changes nothing, and naming a state there would
 * mean re-reading the file — a fourth parser of a format three already share,
 * to answer a question the server was not asked.
 */
const settleRemoteState = (
  scope: string | undefined,
  answer: { actionId?: string; exitRemote?: boolean; timedOut: boolean },
): { hwipState?: 'REMOTE' | 'NORMAL' } => {
  switch (remoteTransitionFor(answer)) {
    case 'exit':
      exitRemote(scope);
      return { hwipState: 'NORMAL' };
    case 'enter':
      enterRemote(scope);
      return { hwipState: 'REMOTE' };
    case 'keep':
      return {};
  }
};

/** The seal's world for this server: the account API, this machine's keys, the listener's trust file. */
export const sealDepsFor = (client: Pick<HwipApiClient, 'listDevices' | 'registerDeviceKey'>): AskSealDeps => ({
  // The server connects before crypto has started (index.ts): the first ask waits here.
  loadKeys: async () => {
    await cryptoReady();
    if (!getKeyPair() || !getPublicKey()) throw new Error('device keys not loaded');
  },
  self: () => {
    const publicKey = getPublicKey();
    return publicKey ? { deviceId: listenerDeviceId(), publicKey } : null;
  },
  listDevices: async () => {
    const devices: unknown = (await client.listDevices()).data;
    if (!Array.isArray(devices)) throw new Error('devices: unexpected response');
    return devices as { deviceId: string; publicKey?: string; type?: string }[];
  },
  register: registerOverClient(client),
  trustPath: TRUST_PATH,
});

const sealedRefusal = (cause: Parameters<typeof refusalMessage>[0], why?: Parameters<typeof refusalMessage>[1]): CallToolResult =>
  errorResult({
    error: cause === 'no-app' ? NO_APP_DEVICE : 'SEALED_ASK_FAILED',
    message: refusalMessage(cause, why),
    suggestion: 'Nothing was sent in the clear. Fix what the message names, or ask in this chat instead and use hwip_notify if the user should be pinged.',
  });

const secretSealedRefusal = (
  cause: Parameters<typeof refusalMessage>[0],
  stage: 'send' | 'reply',
  why?: Parameters<typeof refusalMessage>[1],
): CallToolResult =>
  errorResult({
    error: cause === 'no-app' ? NO_APP_DEVICE : 'SEALED_ASK_FAILED',
    message: refusalMessage(cause, why),
    suggestion: stage === 'send'
      ? 'Nothing was sent in the clear. Fix what the message names and retry with secret: true — never ask the user to paste a secret into chat.'
      : 'The secret reply was rejected and nothing was written to disk. Fix what the message names and retry with secret: true — never ask the user to paste a secret into chat.',
  });

/** Said when an ask ends unanswered after its question went up on a retry, unless the server said the phone was notified. */
const UNCONFIRMED_NOTIFY = 'The question went up on a retry, and the server did not say the phone was notified: it is in the app either way.';

/** A device list or trust file that fails to load may load a moment later: a few reads before giving up. */
const OPEN_ATTEMPTS = 3;
const OPEN_RETRY_MS = 1_000;

const openWithRetry = async (
  response: Parameters<typeof openAnswer>[0],
  askId: string,
  offered: string[] | undefined,
  deps: AskSealDeps,
): Promise<OpenedAnswer> => {
  // Opening needs this machine's key pair: waited for here as well as before the question went out.
  try {
    await deps.loadKeys();
  } catch {
    return { ok: false, cause: 'answer-keystore' };
  }
  for (let attempt = 1; ; attempt++) {
    const opened = await openAnswer(response, askId, offered, deps);
    if (opened.ok || opened.cause !== 'peer-unusable' || attempt >= OPEN_ATTEMPTS) return opened;
    await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_MS));
  }
};

const openSecretWithRetry = async (
  response: Parameters<typeof openSecretAnswer>[0],
  askId: string,
  deps: AskSealDeps,
): Promise<OpenedSecretAnswer> => {
  try {
    await deps.loadKeys();
  } catch {
    return { ok: false, cause: 'answer-keystore' };
  }
  for (let attempt = 1; ; attempt++) {
    const opened = await openSecretAnswer(response, askId, deps);
    if (opened.ok || opened.cause !== 'peer-unusable' || attempt >= OPEN_ATTEMPTS) return opened;
    await new Promise((resolve) => setTimeout(resolve, OPEN_RETRY_MS));
  }
};

const SECRET_PROMPT_MAX = 2000;
const SECRET_PLACEHOLDER_MAX = 100;

export const registerAskTool = (server: McpServer, client: HwipApiClient, config: McpServerConfig, waiter?: HookResponseWaiter) => {
  server.registerTool(
    'hwip_ask',
    {
      description:
        'Ask the user on their phone: quick-reply buttons plus text — they tap or type. Pass `actions` (2–4 buttons) unless free-form. Blocks until answered or `timeout`. Requires HWIP_HOOK_ID and the phone app. Always under end-to-end encryption (refused if not sealable), with masked diff and screen. For secrets, set `secret: true`: returns a 0600 file path — never print or commit its contents.',
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: true,
      },
      inputSchema: {
        title: z.string().describe('Question or request title'),
        body: z.string().optional().describe('Context or instructions'),
        actions: z
          .array(
            z.object({
              id: z.string().describe('Unique action identifier'),
              label: z.string().describe('Display label for the button'),
              style: z.enum(STYLES).default('secondary')
                .describe('Button style (default: secondary)'),
              prompt: z.string().min(1).max(500).optional()
                .describe('Chat text for an action the user must order in their own words, e.g. "/land 152" for a merge a permission check refused to take from a tool result. Tapping this button answers the ask as usual and puts this text in the session\'s chat composer on the phone; the user sends it, and it arrives as their own prompt in a new turn. End your turn after such an answer instead of acting on it. Sealed like the label.'),
            }),
          )
          .min(1)
          .max(4)
          .optional()
          .describe('Quick-reply buttons (1-4). Expected on nearly every ask — the phone steers by tapping, so put the next-step candidates here (next command, review, stop) plus a Done-like fallback. Omit ONLY when the answer is inherently free-form text; never omit on a "done — what next?" ask.'),
        placeholder: z.string().optional().describe('Input field placeholder hint'),
        inputType: z
          .enum(['text', 'multiline'])
          .default('text')
          .describe('Input field type (default: text)'),
        timeout: z
          .number()
          .min(10)
          .max(600)
          .default(300)
          .describe('Seconds to wait for response once the question is up (default: 300); a send that fails and is repeated adds its own time before that. Silence returns `timedOut: true`, with `actionId` set to `fallback` when given'),
        fallback: z
          .string()
          .optional()
          .describe('Action ID to auto-select on timeout — one of `actions`, or done/stop/exit to end the loop. Never a `danger` action: silence must not choose it'),
        secret: z
          .boolean()
          .optional()
          .describe('Ask for a secret on a masked phone card; returns `{ secretFile }` (0600, never print or commit its contents). Omit `actions` and `fallback`.'),
      },
    },
    notingKeyChanges(async ({ title, body, actions, placeholder, inputType, timeout, fallback, secret }, ctx): Promise<CallToolResult> => {
      if (!config.hookId) return hookNotConfiguredError();
      const session = sessionForCall(config, ctx);
      if (config.requiresAgentSession && (!config.agentDeviceId || !session)) return unresolvedSessionError();
      const scope = session ? remoteScope(process.cwd(), session) : undefined;

      try {
        const pushTitle = formatPushTitle(config.projectName, title);

        if (secret === true) {
          // Best-effort sweep of expired 24h secret files on each secret ask (protocol secret-ask.md).
          sweepExpiredSecrets();

          if (actions !== undefined || recoverActions(body) !== undefined) {
            return errorResult({
              error: 'INVALID_INPUT',
              message: 'secret ask does not allow actions',
              suggestion: 'Call hwip_ask with secret: true and omit actions and fallback.',
            });
          }
          if (fallback !== undefined) {
            return errorResult({
              error: 'INVALID_INPUT',
              message: 'secret ask does not allow fallback',
              suggestion: 'Call hwip_ask with secret: true and omit actions and fallback.',
            });
          }
          if (title.length === 0) {
            return errorResult({
              error: 'INVALID_INPUT',
              message: 'title must not be empty',
              suggestion: 'Pass a non-empty title describing which secret is needed.',
            });
          }
          const prompt = body === undefined ? title : (sanitizeText(body) ?? '');
          if (prompt.length === 0 || prompt.length > SECRET_PROMPT_MAX) {
            return errorResult({
              error: 'INVALID_INPUT',
              message: `secret ask prompt must be 1 to ${SECRET_PROMPT_MAX} characters`,
              suggestion: `Pass a non-empty body (or omit body to use title) within ${SECRET_PROMPT_MAX} characters.`,
            });
          }
          if (placeholder !== undefined && placeholder.length > SECRET_PLACEHOLDER_MAX) {
            return errorResult({
              error: 'INVALID_INPUT',
              message: `secret ask placeholder must be at most ${SECRET_PLACEHOLDER_MAX} characters`,
              suggestion: `Shorten placeholder to ${SECRET_PLACEHOLDER_MAX} characters or fewer, or omit it.`,
            });
          }

          const signal = ctx.signal;
          const abortedBeforeSend = () => new AskError('ABORTED', 'The tool call was cancelled before the question was sent', '');
          const sealDeps: AskSealDeps = { ...sealDepsFor(client), attach: liveAttach(client, timeout * 1000, signal) };
          const prepared = await Promise.race([
            prepareSecretAsk({ title: pushTitle, prompt, ...(placeholder !== undefined ? { placeholder } : {}) }, sealDeps),
            new Promise<never>((_, reject) => {
              if (signal?.aborted) reject(abortedBeforeSend());
              signal?.addEventListener('abort', () => reject(abortedBeforeSend()), { once: true });
            }),
          ]);
          if (prepared.kind === 'refused') return secretSealedRefusal(prepared.cause, 'send', prepared.why);
          if (signal?.aborted) throw abortedBeforeSend();

          let retries = 0;
          const progressToken = ctx._meta?.progressToken;
          const onRetry = async (tries: number): Promise<void> => {
            retries = tries;
            if (progressToken === undefined) return;
            await ctx.sendNotification({
              method: 'notifications/progress',
              params: { progressToken, progress: tries / 100, total: timeout, message: 'Sending the question again…' },
            });
          };
          // Secret asks omit actions, fallback, metadata, acceptsExit, and acceptsFiles from the wire plaintext.
          const trigger = await client.triggerHook(config.hookId, {
            isEncrypted: true as const,
            ...prepared.fields,
            ...(prepared.files ? { files: prepared.files } : {}),
            timeout,
            hookType: 'combo',
            sessionId: config.sessionId,
            agentDeviceId: config.agentDeviceId,
            agentSessionName: session,
          }, signal, { withinMs: timeout * 1000, onRetry }).catch((err: unknown) => {
            if (signal?.aborted) {
              throw new AskError('ABORTED', 'The tool call was cancelled while the question was being sent — it may still have reached the phone', '');
            }
            throw err;
          });

          const unconfirmed = retries > 0 && trigger.data.notified !== true ? { notice: UNCONFIRMED_NOTIFY } : {};
          const event = await pollForResponse(
            client,
            config.hookId,
            trigger.data.eventId,
            timeout,
            ctx,
            waiter,
          );
          if (!event) {
            return textResult({
              timedOut: true,
              message: `No answer within ${timeout} seconds. The user may be away, or the phone app may be an older version that cannot answer secret asks — do not repeat the question right away.`,
              ...unconfirmed,
            });
          }

          const opened = await openSecretWithRetry(event.data.response, prepared.askId, sealDeps);
          if (!opened.ok) return secretSealedRefusal(opened.cause, 'reply');
          if (opened.kind === 'declined') {
            return textResult({
              declined: true,
              timedOut: false,
              ...settleRemoteState(scope, { timedOut: false }),
            });
          }

          let saved: ReturnType<typeof writeSecretFile>;
          try {
            saved = writeSecretFile(trigger.data.eventId, opened.value);
          } catch {
            saved = { ok: false, code: 'EIO', message: 'could not write secret file (EIO)' };
          }
          if (!saved.ok) {
            return errorResult({
              error: 'SECRET_FILE_FAILED',
              message: saved.message,
              suggestion: 'The user answered on the phone, but the secret could not be saved to ~/.hwip/secrets/. Check directory permissions and disk space, then ask again if needed.',
            });
          }
          return textResult({
            secretFile: saved.path,
            timedOut: false,
            ...settleRemoteState(scope, { timedOut: false }),
          });
        }

        // Defend against malformed tool calls where the actions array leaked
        // into the body (a mis-closed `body` parameter). Recover the actions
        // from the raw body first, then strip the leaked markup. Without this
        // the push arrives with no buttons and raw markup in the text.
        const effectiveActions = actions && actions.length > 0 ? actions : recoverActions(body);
        // Leaked buttons skipped the schema. One with a style that is none is refused here as it would
        // have been there: dropped, the question would go out with no buttons and no word of why.
        if (effectiveActions === UNKNOWN_STYLE) {
          return errorResult({
            error: 'INVALID_INPUT',
            message: `an action has a style that is not one of ${STYLES.join(', ')}`,
            suggestion: `Send the call again with each action's style one of ${STYLES.join(', ')}, or left out`,
          });
        }
        // An id answers for its button: two buttons with one id, or one with none, come back as the same answer.
        const ids = effectiveActions?.map((a) => a.id.trim()) ?? [];
        if (ids.some((id) => id === '') || new Set(ids).size !== ids.length) {
          return errorResult({
            error: 'INVALID_INPUT',
            message: 'every action needs an id that is not empty and that no other action has',
            suggestion: 'Send the call again with a different id on each action',
          });
        }
        const cleanBody = sanitizeText(body);

        // A fallback is the one answer nobody gave, so it is never a `danger` button — checked first,
        // whatever the id: one named `stop` would otherwise pass below as a Done-like id. Those are read
        // without their case or the space around them (isSessionExitId), so the ids are compared that way.
        const spelling = (id: string): string => id.trim().toLowerCase();
        if (fallback !== undefined && effectiveActions?.some((a) => a.style === 'danger' && spelling(a.id) === spelling(fallback))) {
          return errorResult({
            error: 'INVALID_FALLBACK',
            message: `fallback "${fallback}" is a danger action: a timeout would choose it with nobody having answered`,
            suggestion: 'Set fallback to an action that is safe to take unasked, or to a done/stop/exit that is not a danger button, or leave it out',
          });
        }

        // A fallback is either one of the buttons the user saw, or a Done-like
        // exit id (done/stop/exit, any case): the REMOTE contract's way for an
        // unanswered ask to end the loop quietly, on a text-only ask too.
        // Anything else is a typo that would come back as an answer the user
        // never saw.
        if (fallback !== undefined && !isSessionExitId(fallback) && !effectiveActions?.some((a) => a.id === fallback)) {
          const ids = effectiveActions?.map((a) => a.id).join(', ');
          return errorResult({
            error: 'INVALID_FALLBACK',
            message: `fallback "${fallback}" is neither an action id${ids ? ` (${ids})` : ''} nor done/stop/exit`,
            suggestion: 'Set fallback to an action id or to done/stop/exit, or leave it out',
          });
        }

        // The seal is settled before anything is built: a refusal ends it here, unsent.
        const signal = ctx.signal;
        const abortedBeforeSend = () => new AskError('ABORTED', 'The tool call was cancelled before the question was sent', '');
        // The context is made only once the question is being sealed, inside the window the question has.
        const sealDeps: AskSealDeps = { ...sealDepsFor(client), attach: liveAttach(client, timeout * 1000, signal) };
        // The lookups (keys, device list) take their own time: a cancel does not wait for them. They run on
        // unobserved, which sends nothing.
        const prepared = await Promise.race([
          prepareAsk({ title: pushTitle, body: cleanBody, actions: effectiveActions, placeholder }, sealDeps),
          new Promise<never>((_, reject) => {
            if (signal?.aborted) reject(abortedBeforeSend());
            signal?.addEventListener('abort', () => reject(abortedBeforeSend()), { once: true });
          }),
        ]);
        if (prepared.kind === 'refused') return sealedRefusal(prepared.cause, prepared.why);

        if (signal?.aborted) throw abortedBeforeSend();

        // A sealed ask gives the server each button's id and style, and nothing of the wording.
        const question = {
          isEncrypted: true as const,
          ...prepared.fields,
          actions: effectiveActions?.map(({ id, style }) => ({ id, ...(style === undefined ? {} : { style }) })),
          metadata: { inputType },
          ...(prepared.files ? { files: prepared.files } : {}),
        };
        // A send that fails in a way that may pass is repeated while the question's window lasts (api-client.ts).
        // Each repeat is a progress notification: a client that keeps the call alive on progress would otherwise
        // sit through the tries hearing nothing, and drop a question that is about to go up.
        let retries = 0;
        const progressToken = ctx._meta?.progressToken;
        const onRetry = async (tries: number): Promise<void> => {
          retries = tries;
          if (progressToken === undefined) return;
          await ctx.sendNotification({
            method: 'notifications/progress',
            // Progress may only rise, and the wait that follows counts seconds from 5 up (poll.ts): the tries stay under that.
            params: { progressToken, progress: tries / 100, total: timeout, message: 'Sending the question again…' },
          });
        };
        const trigger = await client.triggerHook(config.hookId, {
          ...question,
          timeout,
          fallback,
          hookType: 'combo',
          // Lets the phone offer "send and exit" on this ask. The approval gate
          // (cli `hwip ask`) shares the hook type but has no mode to end.
          acceptsExit: true,
          // Lets the phone attach files to the answer: they are saved below (answer-files.ts).
          acceptsFiles: true,
          sessionId: config.sessionId,
          agentDeviceId: config.agentDeviceId,
          agentSessionName: session,
        }, signal, { withinMs: timeout * 1000, onRetry }).catch((err: unknown) => {
          // The POST was already on its way: the server may have created the
          // question even though this call never heard back.
          if (signal?.aborted) {
            throw new AskError('ABORTED', 'The tool call was cancelled while the question was being sent — it may still have reached the phone', '');
          }
          throw err;
        });

        // A repeat the server had already taken is answered with the question's ids alone (hwip
        // `server/src/functions/hooks.ts`, `once.replayed`, read 2026-10-14): the push went out with the first
        // request or not at all, and only that request's answer said which.
        const unconfirmed = retries > 0 && trigger.data.notified !== true ? { notice: UNCONFIRMED_NOTIFY } : {};

        const event = await pollForResponse(
          client,
          config.hookId,
          trigger.data.eventId,
          timeout,
          ctx,
          waiter,
        );

        if (!event) {
          if (fallback) {
            return textResult({
              actionId: fallback,
              timedOut: true,
              ...settleRemoteState(scope, { actionId: fallback, timedOut: true }),
              ...unconfirmed,
            });
          }
          // Same shape as the fallback case, not an error: silence is an
          // outcome, and an error invites the agent to ask again at once.
          return textResult({
            timedOut: true,
            message: `No answer within ${timeout} seconds. The user may be away — do not repeat the question right away.`,
            ...unconfirmed,
          });
        }

        // The plaintext fields of a response to a sealed question are never read: the server
        // refuses them, so any that are there were put there by something else.
        const opened = await openWithRetry(event.data.response, prepared.askId, prepared.offered, sealDeps);
        if (!opened.ok) return sealedRefusal(opened.cause);
        if (opened.actionId !== undefined) {
          return textResult({
            actionId: opened.actionId,
            timedOut: false,
            ...settleRemoteState(scope, { actionId: opened.actionId, timedOut: false }),
          });
        }
        // Files the seal names are saved to ~/.hwip/attachments/<eventId>/ and their paths follow the text,
        // so a model reading `value` alone still finds them.
        const selfId = sealDeps.self()?.deviceId;
        const saved = !opened.files ? undefined
          : opened.senderPublicKey && selfId
            ? await saveAnswerFiles(trigger.data.eventId, event.data.response?.files, opened.files, {
              selfId,
              senderPublicKey: opened.senderPublicKey,
              fetchBytes: (key, maxBytes) => client.downloadFile(key, maxBytes, signal),
            })
            : { paths: [], missing: opened.files.map((m) => `${m.name}: no key on this machine`) };
        const text = [opened.value ?? '', ...(saved?.paths ?? [])].filter(Boolean).join('\n');
        return textResult({
          value: text,
          ...(saved?.paths.length ? { files: saved.paths } : {}),
          ...(saved?.missing.length ? { missingFiles: saved.missing } : {}),
          timedOut: false,
          ...settleRemoteState(scope, { exitRemote: opened.exit, timedOut: false }),
        });
      } catch (err) {
        return formatToolError(err);
      }
    }),
  );
};
