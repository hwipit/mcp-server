/**
 * `hwip_ask` sealed both ways (F1; twin of the cli's `src/ask-seal.ts`): the question goes
 * to the phone inside a push-v1 envelope and the answer comes back in one, so the server
 * relays both and reads neither. Every question is sealed (F16); one that cannot be is refused,
 * never sent in the clear.
 *
 * What the server still sees of a sealed question: each choice's `id` and
 * `style`, the `fallback`, the timeout, the session routing fields and which device answered,
 * and that it has one attachment of a fixed name, type and size (`ask-context-attach.ts`) — or none, when
 * that attachment could not be stored or would take the envelope over the server's limit.
 * Not the title, the body, the wording of the choices, the answer, or whether the attachment holds anything.
 *
 * Nothing here logs or returns a decrypt error's message: the plaintext of an
 * authenticated envelope can end up in one, and a refusal says only which step failed.
 */

import { randomBytes } from 'node:crypto';
import {
  ASK_CHOICES_CODE,
  SECRET_ASK_LIMITS_CODE,
  decryptPushBodyForDevice,
  encryptPushBodyForDevices,
  samePublicKey,
  selectRecipients,
  type DeviceRecipient,
  type PushBodyInput,
  type SealedAskContext,
  type SealedFileMeta,
} from './crypto.js';
import { peerKeyOf } from './peer-key.js';
import { APP_LOGIN_REQUIRED, hasAppDevice } from './push-audience.js';
import { ensureSelfListed, unregisteredText, type Register, type RegisterWhy } from './self-register.js';
import { observeDevices } from './trust-pins.js';

/**
 * Fixed fallback notice put in the sealed `body` of a secret ask for older apps
 * that do not know `secretAsk` (protocol `secret-ask.md`). New apps discard `body`
 * and render `title` + `secretAsk.prompt`.
 */
export const SECRET_ASK_UPDATE_NOTICE =
  'Update the Hwip app to answer. This asks for a secret — do not paste it into a chat.\n'
  + 'Hwip 앱을 업데이트해야 답할 수 있어요. 비밀값을 묻는 질문이에요 — 채팅에 붙여넣지 마세요.';

export interface AskQuestion {
  title: string;
  body?: string;
  actions?: { id: string; label: string; style?: string; prompt?: string }[];
  placeholder?: string;
}

export interface SecretAskQuestion {
  title: string;
  prompt: string;
  placeholder?: string;
}

/** A sealed envelope as the trigger and the respond route carry it. */
export interface SealedFields {
  body: string;
  senderPublicKey: string;
  deviceKeyMap: Record<string, string>;
}

type DeviceEntry = { deviceId: string; publicKey?: string; type?: string };

/** One sealed attachment as the trigger carries it: everything in it but the wrapped keys is in the server's view. */
export interface AskWireFile {
  fileKey: string;
  fileName: string;
  fileType: string;
  fileSize: number;
  iv: string;
  deviceKeyMap: Record<string, string>;
}

/** What a sealed question carries of its session (F3, `ask-context-attach.ts`). */
export interface AskAttachment {
  /** The summary for the sealed body; left out when there is no context (the attachment is there all the same). */
  context?: SealedAskContext;
  /** How the sealed body names the attachment. */
  meta: SealedFileMeta;
  file: AskWireFile;
}

/** The longest envelope the server takes as a sealed question's `body` (hwip `server/src/lib/push-input.ts` MAX_ASK_BODY_BYTES). */
const ASK_BODY_MAX_BYTES = 48 * 1024;

export interface AskSealDeps {
  /** Load this machine's device keys; throws when they cannot be had. */
  loadKeys: () => Promise<void>;
  /** This machine as a device of the account, once its keys are loaded. */
  self: () => { deviceId: string; publicKey: string } | null;
  /** `GET /devices`; throws when the list cannot be fetched. */
  listDevices: () => Promise<DeviceEntry[]>;
  /** Puts this machine's key on the account's list when the list lacks it (`PUT /devices/{id}/public-key`). */
  register: Register;
  /** The listener's state file, where devices are pinned as they are seen. */
  trustPath: string;
  seal?: (content: PushBodyInput, recipients: DeviceRecipient[]) => Promise<SealedFields & { isEncrypted: true }>;
  open?: typeof decryptPushBodyForDevice;
  /** A fresh 128-bit id, URL-safe. */
  newAskId?: () => string;
  /**
   * Uploads the context attachment sealed for `recipients`. Called only for a question that is being sealed,
   * once who may read it is known; when it throws, the question goes out without an attachment.
   */
  attach?: (recipients: DeviceRecipient[]) => Promise<AskAttachment>;
}

export type AskRefusal =
  | 'no-app'
  | 'keystore'
  | 'answer-keystore'
  | 'devices'
  | 'self-unlisted'
  | 'no-recipients'
  | 'too-large'
  | 'secret-limits'
  | 'encrypt'
  | 'not-sealed'
  | 'peer-unlisted'
  | 'peer-unusable'
  | 'sender-mismatch'
  | 'no-slot'
  | 'unreadable'
  | 'wrong-labels'
  | 'unknown-action'
  | 'empty-answer';

const REFUSAL_TEXT: Record<AskRefusal, string> = {
  'no-app': `no app is signed in to this account: ${APP_LOGIN_REQUIRED}, then send again; the question was not sent`,
  'keystore': 'this machine\'s encryption keys did not load; the question was not sent',
  'answer-keystore': 'an answer came, but this machine\'s encryption keys did not load, so it could not be opened (the question had been sent)',
  'devices': 'the device list could not be fetched; the question was not sent',
  'self-unlisted': unregisteredText('question'),
  'no-recipients': 'no other device lists a key to seal the question for; the question was not sent',
  'too-large': 'a choice id is over 64 characters, a choice label over 100, or there are more than 10 choices; shorten them (the question was not sent)',
  'secret-limits': 'the secret prompt must be 1 to 2000 characters and the placeholder at most 100; shorten them (the question was not sent)',
  'encrypt': 'sealing the question failed; the question was not sent',
  'not-sealed': 'the answer to a sealed question was not sealed; ignored',
  'peer-unlisted': 'the answer came from a device the account does not list; ignored',
  'peer-unusable': 'the answering device could not be checked (the device list could not be fetched); ignored',
  'sender-mismatch': 'the answer was sealed with a key other than the answering device\'s; ignored',
  'no-slot': 'the answer was not sealed for this machine; ignored',
  'unreadable': 'the answer could not be opened; ignored',
  'wrong-labels': 'the answer does not belong to this question; ignored',
  'unknown-action': 'the answer names a choice that was not offered; ignored',
  'empty-answer': 'the answer holds no choice and no text; ignored',
};

export const refusalMessage = (cause: AskRefusal, why?: RegisterWhy): string =>
  `sealed ask: ${cause === 'self-unlisted' ? unregisteredText('question', why) : REFUSAL_TEXT[cause]}`;

export type PreparedAsk =
  | { kind: 'sealed'; askId: string; fields: SealedFields; offered: string[] | undefined; files?: AskWireFile[] }
  | { kind: 'refused'; cause: AskRefusal; why?: RegisterWhy };

export type PreparedSecretAsk =
  | { kind: 'sealed'; askId: string; fields: SealedFields; files?: AskWireFile[] }
  | { kind: 'refused'; cause: AskRefusal; why?: RegisterWhy };

export type OpenedAnswer =
  /** `files` comes with the key that sealed them, which opens each file's slot (answer-files.ts). */
  | { ok: true; actionId?: string; value?: string; exit?: true; files?: SealedFileMeta[]; senderPublicKey?: string }
  | { ok: false; cause: AskRefusal };

export type OpenedSecretAnswer =
  | { ok: true; kind: 'value'; value: string }
  | { ok: true; kind: 'declined' }
  | { ok: false; cause: AskRefusal };

const defaultAskId = (): string => randomBytes(16).toString('base64url');

/**
 * A device-list failure that is really the configuration: an address that is not one
 * (`causeCode: ERR_INVALID_URL`), or a key the server refused (`code: UNAUTHORIZED`). Swallowed
 * into `devices` it reads as a transient fetch problem ("could not be fetched"); thrown on, the
 * tool reports the setting to fix (M41). Anything else stays a refusal — a 503 or a timeout may
 * pass a moment later. Matched by fields, not `instanceof ApiError`: the shape is the contract,
 * and one class object per module graph would make an identity check fragile.
 */
const isConfigFailure = (err: unknown): boolean => {
  if (typeof err !== 'object' || err === null) return false;
  const { code, causeCode } = err as { code?: unknown; causeCode?: unknown };
  return code === 'UNAUTHORIZED' || causeCode === 'ERR_INVALID_URL';
};


type ReadySealContext =
  | {
    ok: true;
    self: { deviceId: string; publicKey: string };
    recipients: DeviceRecipient[];
    attachment: AskAttachment | null;
    askId: string;
  }
  | { ok: false; cause: AskRefusal; why?: RegisterWhy };

const prepareSealContext = async (deps: AskSealDeps): Promise<ReadySealContext> => {
  try {
    await deps.loadKeys();
  } catch {
    return { ok: false, cause: 'keystore' };
  }
  const self = deps.self();
  if (!self) return { ok: false, cause: 'keystore' };

  let devices: DeviceEntry[];
  try {
    devices = await deps.listDevices();
    if (!Array.isArray(devices)) throw new Error('not a list');
  } catch (err) {
    if (isConfigFailure(err)) throw err;
    return { ok: false, cause: 'devices' };
  }
  if (!hasAppDevice(devices)) return { ok: false, cause: 'no-app' };
  // The phone seals its answer for the computer named in the question, found by id in the same list.
  const listing = await ensureSelfListed(devices, self, deps.register);
  if (!listing.ok) return { ok: false, cause: 'self-unlisted', why: listing.why };
  devices = listing.devices;

  // Who may read the question: every listed device with a key but this machine. Trust never stops it (F16).
  observeDevices(deps.trustPath, devices, { selfId: self.deviceId });
  const recipients: DeviceRecipient[] = selectRecipients(devices).filter((d) => d.deviceId !== self.deviceId);
  if (recipients.length === 0) return { ok: false, cause: 'no-recipients' };

  // The context never stops a question: an ask that cannot attach still has to ask (the live `attach` says why on stderr).
  const attachment = deps.attach ? await deps.attach(recipients).catch(() => null) : null;
  const askId = (deps.newAskId ?? defaultAskId)();
  return { ok: true, self, recipients, attachment, askId };
};

const sealWithContextFallback = async (
  sealWith: (context: SealedAskContext | undefined, attached: AskAttachment | null) => Promise<SealedFields & { isEncrypted: true }>,
  attachment: AskAttachment | null,
): Promise<{ sealed: SealedFields & { isEncrypted: true }; attached: AskAttachment | null }> => {
  let sealed = await sealWith(attachment?.context, attachment);
  // The server refuses a longer envelope whole: the summary goes before the question does, then the attachment's name.
  let attached = attachment;
  const over = () => attached !== null && Buffer.byteLength(sealed.body) > ASK_BODY_MAX_BYTES;
  if (over() && attached?.context) sealed = await sealWith(undefined, attached);
  if (over()) {
    attached = null;
    sealed = await sealWith(undefined, null);
  }
  return { sealed, attached };
};

export const prepareAsk = async (question: AskQuestion, deps: AskSealDeps): Promise<PreparedAsk> => {
  const ready = await prepareSealContext(deps);
  if (!ready.ok) return { kind: 'refused', cause: ready.cause, why: ready.why };

  const { self, recipients, attachment, askId } = ready;
  const actions = question.actions;
  const sealWith = (context: SealedAskContext | undefined, attached: AskAttachment | null) => (deps.seal ?? encryptPushBodyForDevices)(
    {
      title: question.title,
      body: question.body,
      ask: {
        id: askId,
        device: self.deviceId,
        ...(actions ? { actions } : {}),
        ...(question.placeholder ? { placeholder: question.placeholder } : {}),
      },
      ...(attached ? { files: [attached.meta] } : {}),
      ...(context ? { context } : {}),
    },
    recipients,
  );
  try {
    const { sealed, attached } = await sealWithContextFallback(sealWith, attachment);
    return {
      kind: 'sealed',
      askId,
      fields: { body: sealed.body, senderPublicKey: sealed.senderPublicKey, deviceKeyMap: sealed.deviceKeyMap },
      offered: actions?.map((a) => a.id),
      ...(attached ? { files: [attached.file] } : {}),
    };
  } catch (err) {
    // Only crypto.ts `assertAskWithinLimits` carries this code, for the choices alone; a test seals an over-limit choice for real.
    if (err instanceof Error && (err as { code?: unknown }).code === ASK_CHOICES_CODE) return { kind: 'refused', cause: 'too-large' };
    return { kind: 'refused', cause: 'encrypt' };
  }
};

export const prepareSecretAsk = async (question: SecretAskQuestion, deps: AskSealDeps): Promise<PreparedSecretAsk> => {
  const ready = await prepareSealContext(deps);
  if (!ready.ok) return { kind: 'refused', cause: ready.cause, why: ready.why };

  const { self, recipients, attachment, askId } = ready;
  const sealWith = (context: SealedAskContext | undefined, attached: AskAttachment | null) => (deps.seal ?? encryptPushBodyForDevices)(
    {
      title: question.title,
      body: SECRET_ASK_UPDATE_NOTICE,
      secretAsk: {
        id: askId,
        device: self.deviceId,
        prompt: question.prompt,
        ...(question.placeholder !== undefined ? { placeholder: question.placeholder } : {}),
      },
      ...(attached ? { files: [attached.meta] } : {}),
      ...(context ? { context } : {}),
    },
    recipients,
  );
  try {
    const { sealed, attached } = await sealWithContextFallback(sealWith, attachment);
    return {
      kind: 'sealed',
      askId,
      fields: { body: sealed.body, senderPublicKey: sealed.senderPublicKey, deviceKeyMap: sealed.deviceKeyMap },
      ...(attached ? { files: [attached.file] } : {}),
    };
  } catch (err) {
    if (err instanceof Error && (err as { code?: unknown }).code === SECRET_ASK_LIMITS_CODE) {
      return { kind: 'refused', cause: 'secret-limits' };
    }
    return { kind: 'refused', cause: 'encrypt' };
  }
};

const PEER_REFUSALS = {
  unlisted: 'peer-unlisted',
  devices_unavailable: 'peer-unusable',
} as const;

type DecryptedResponse =
  | { ok: true; opened: Awaited<ReturnType<typeof decryptPushBodyForDevice>>; senderPublicKey: string }
  | { ok: false; cause: AskRefusal };

const decryptVerifiedResponse = async (
  response: { sealed?: unknown; respondedDeviceId?: unknown } | undefined,
  deps: AskSealDeps,
): Promise<DecryptedResponse> => {
  const sealed = response?.sealed;
  const from = response?.respondedDeviceId;
  if (!isSealedFields(sealed) || typeof from !== 'string') return { ok: false, cause: 'not-sealed' };

  const peer = await peerKeyOf(from, {
    registeredKey: async (id) => (await deps.listDevices()).find((d) => d.deviceId === id)?.publicKey ?? null,
    trustPath: deps.trustPath,
    selfId: deps.self()?.deviceId,
  });
  if ('refused' in peer) return { ok: false, cause: PEER_REFUSALS[peer.refused] };
  if (!samePublicKey(peer.key, sealed.senderPublicKey)) return { ok: false, cause: 'sender-mismatch' };

  const self = deps.self();
  const slot = self ? sealed.deviceKeyMap[self.deviceId] : undefined;
  if (typeof slot !== 'string') return { ok: false, cause: 'no-slot' };

  try {
    const opened = await (deps.open ?? decryptPushBodyForDevice)(sealed.body, slot, sealed.senderPublicKey);
    return { ok: true, opened, senderPublicKey: sealed.senderPublicKey };
  } catch {
    return { ok: false, cause: 'unreadable' };
  }
};

/**
 * Open the answer the phone sealed. It counts only when every step holds:
 * the answering device's key is believed (`peerKeyOf`, asked without `self` so
 * this machine's own key can never vouch for the answer), the envelope was
 * sealed with exactly that key, it opens with this machine's slot, and it is
 * an `answer` for this question's id — and not a question, secret, or command label,
 * which would be the question envelope this machine sent, played back.
 */
export const openAnswer = async (
  response: { sealed?: unknown; respondedDeviceId?: unknown } | undefined,
  askId: string,
  offered: string[] | undefined,
  deps: AskSealDeps,
): Promise<OpenedAnswer> => {
  const decrypted = await decryptVerifiedResponse(response, deps);
  if (!decrypted.ok) return decrypted;
  const { opened, senderPublicKey } = decrypted;
  if (!opened.answer || opened.answer.ask !== askId || opened.ask || opened.cmd || opened.secretAsk || opened.secretAnswer) {
    return { ok: false, cause: 'wrong-labels' };
  }

  const { actionId, exit } = opened.answer;
  if (actionId !== undefined && (offered === undefined || !offered.includes(actionId))) return { ok: false, cause: 'unknown-action' };
  // What the seal says each attached file is; the bytes come with the response's wire `files` (answer-files.ts).
  const files = opened.files?.length ? opened.files : undefined;
  if (actionId === undefined && !opened.body && exit !== true && !files) return { ok: false, cause: 'empty-answer' };
  return {
    ok: true,
    ...(actionId === undefined ? {} : { actionId }),
    ...(opened.body ? { value: opened.body } : {}),
    ...(exit === true ? { exit } : {}),
    ...(files ? { files, senderPublicKey } : {}),
  };
};

/**
 * Open the sealed reply to a secret ask (protocol `secret-ask.md`). Verifies the
 * answering device's key the same way as `openAnswer`, accepts only a pure
 * `secretAnswer` matching `askId`, and never quotes any decrypted field on refusal.
 */
export const openSecretAnswer = async (
  response: { sealed?: unknown; respondedDeviceId?: unknown } | undefined,
  askId: string,
  deps: AskSealDeps,
): Promise<OpenedSecretAnswer> => {
  const decrypted = await decryptVerifiedResponse(response, deps);
  if (!decrypted.ok) return decrypted;
  const { opened } = decrypted;
  if (
    !opened.secretAnswer
    || opened.secretAnswer.ask !== askId
    || opened.ask
    || opened.answer
    || opened.cmd
    || opened.secretAsk
    || opened.title !== undefined
    || opened.body !== undefined
    || opened.url !== undefined
    || opened.files !== undefined
    || opened.keys !== undefined
    || opened.ifPrompt !== undefined
    || opened.context !== undefined
  ) {
    return { ok: false, cause: 'wrong-labels' };
  }
  const secret = opened.secretAnswer;
  const hasDeclined = 'declined' in secret;
  const hasValue = 'value' in secret;
  if (hasDeclined && !hasValue && secret.declined === true) {
    return { ok: true, kind: 'declined' };
  }
  if (hasValue && !hasDeclined && typeof secret.value === 'string' && secret.value.length > 0) {
    return { ok: true, kind: 'value', value: secret.value };
  }
  return { ok: false, cause: 'wrong-labels' };
};

const isSealedFields = (value: unknown): value is SealedFields =>
  typeof value === 'object' && value !== null
  && 'body' in value && typeof value.body === 'string'
  && 'senderPublicKey' in value && typeof value.senderPublicKey === 'string'
  && 'deviceKeyMap' in value && typeof value.deviceKeyMap === 'object' && value.deviceKeyMap !== null;
