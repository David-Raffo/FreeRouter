/**
 * Ejecución de una petición: recorre la cadena de candidatos hasta que uno responde.
 *
 * La regla que gobierna el failover en streaming: **solo se puede cambiar de modelo
 * mientras no se haya emitido ni un token al cliente**. Por eso, antes de empezar a
 * retransmitir, se consume el principio del stream y se comprueba que trae contenido
 * de verdad; si el proveedor devolvió 200 pero el stream arranca con un error, todavía
 * estamos a tiempo de irnos a otro candidato sin que el cliente se entere.
 */

import { callChat, iterateSSE, sseHasContent } from '../providers/chat.js';
import { getProvider } from '../providers/registry.js';
import type { ErrorKind, Provider, ProviderId } from '../providers/types.js';
import { shouldTryNextCandidate } from '../providers/types.js';
import {
  getProviderKeySecret,
  listModels,
  markProviderKeyInvalid,
  markStreamingUnsupported,
  setModelEnabled,
  shrinkContextLength,
  type StoredModel,
} from '../store.js';
import { healthOf, recordFailure, recordSuccess } from './health.js';
import { spendAutomatic } from './budget.js';
import {
  applyReasoningEffort,
  disableReasoning,
  downgradeReasoning,
  initialReasoningMode,
  rejectsReasoning,
  rejectsUnknownField,
} from './effort.js';
import { applySnapshot, checkQuota, clearRateLimitStreak, effectiveLimits, penalize, reserve, settle } from './quota.js';
import { MAX_ATTEMPTS } from './select.js';
import type { ScoredCandidate } from './score.js';
import { estimateCompletionTokens, reservationTokens, type TokenEstimate } from './tokens.js';

export interface Attempt {
  providerId: ProviderId;
  modelId: string;
  errorKind: ErrorKind;
  message: string;
  /**
   * Cuánto se tardó en descubrir que este candidato no servía. Es la mitad invisible del
   * TTFT: si una petición tardó 4 s en dar el primer token, saber que 3,5 s se fueron en
   * un proveedor que acabó devolviendo 429 explica el número; el TTFT solo, no.
   */
  ms: number;
}

export interface Usage {
  promptTokens: number;
  completionTokens: number;
}

export type ExecuteResult =
  | {
      ok: true;
      stream: false;
      model: StoredModel;
      payload: Record<string, unknown>;
      /**
       * `null` siempre en no-streaming: sin trocear la respuesta no hay forma de saber
       * cuándo llegó el primer token. Antes se ponía aquí el tiempo total, que es otra
       * cosa —una respuesta larga daba «TTFT» de segundos— y además envenenaba la media
       * de TTFT con la que el router decide.
       */
      ttftMs: number | null;
      totalMs: number;
      usage: Usage | null;
      attempts: Attempt[];
    }
  | {
      ok: true;
      stream: true;
      model: StoredModel;
      /** Eventos SSE ya listos para reenviar, incluidos los que se consumieron al comprobar. */
      events: AsyncGenerator<string>;
      ttftMs: number;
      attempts: Attempt[];
      /** Se resuelve al terminar el stream, con el uso real y el texto generado. */
      done: Promise<{ usage: Usage | null; totalMs: number; text: string }>;
    }
  | { ok: false; attempts: Attempt[] };

export interface ExecuteOptions {
  body: Record<string, unknown>;
  estimate: TokenEstimate;
  chain: ScoredCandidate[];
  signal?: AbortSignal;
  /**
   * Pedir streaming al proveedor aunque el cliente no lo haya pedido.
   *
   * El cliente recibe exactamente la misma respuesta de siempre —se reconstruye entera
   * antes de contestarle—, pero por el camino se puede cronometrar el primer token. Sin
   * esto, todo el tráfico que no venga en streaming (n8n, por ejemplo) deja al router
   * sin una de sus dos métricas de velocidad.
   */
  measureTtft?: boolean;
}

export async function execute(options: ExecuteOptions): Promise<ExecuteResult> {
  const { body, estimate, chain, signal } = options;
  const attempts: Attempt[] = [];
  const wantsStream = body.stream === true;
  const measureTtft = options.measureTtft === true;

  const used = new Set<number>();
  const downProviders = new Set<ProviderId>();
  const serverFailures = new Map<ProviderId, number>();
  let tried = 0;

  const usable = (index: number): Prepared | null => {
    const candidate = chain[index];
    if (!candidate || used.has(index)) return null;
    const model = candidate.model;
    const provider = getProvider(model.providerId);
    if (!provider || downProviders.has(model.providerId)) return null;
    if (!checkQuota(model.providerId, model.id, reservationFor(model, estimate)).ok) return null;
    const secret = getProviderKeySecret(model.providerId);
    if (secret === null) return null;
    return { candidate, model, provider, secret };
  };

  const takeNext = (): Prepared | null => {
    for (let index = 0; index < chain.length; index += 1) {
      if (used.has(index)) continue;
      const candidate = chain[index]!;
      if (getProvider(candidate.model.providerId) && getProviderKeySecret(candidate.model.providerId) === null) {
        used.add(index);
        attempts.push({ providerId: candidate.model.providerId, modelId: candidate.model.id, errorKind: 'auth', message: 'Sin clave activa', ms: 0 });
        continue;
      }
      const prepared = usable(index);
      used.add(index);
      if (prepared) return prepared;
    }
    return null;
  };

  const takeHedge = (primary: Prepared): Prepared | null => {
    for (let index = 0; index < chain.length; index += 1) {
      const candidate = chain[index];
      if (!candidate || used.has(index)) continue;
      if (candidate.model.providerId === primary.model.providerId) continue;
      if (effectiveLimits(candidate.model.providerId, candidate.model.id).rpd !== null) continue;
      const prepared = usable(index);
      if (!prepared) continue;
      used.add(index);
      return prepared;
    }
    return null;
  };

  const context: RunContext = { body, estimate, signal, wantsStream, measureTtft };

  const recordLoss = (run: Run, outcome: Failed): void => {
    attempts.push({
      providerId: run.prepared.model.providerId,
      modelId: run.prepared.model.id,
      errorKind: outcome.kind,
      message: outcome.message,
      ms: outcome.ms,
    });
    const providerId = run.prepared.model.providerId;
    if (outcome.kind === 'network') downProviders.add(providerId);
    if (outcome.kind === 'server') {
      const count = (serverFailures.get(providerId) ?? 0) + 1;
      serverFailures.set(providerId, count);
      if (count >= 2) downProviders.add(providerId);
    }
  };

  while (tried < MAX_ATTEMPTS && !signal?.aborted) {
    const primary = takeNext();
    if (!primary) break;
    tried += 1;

    const runs: Run[] = [startRun(primary, context)];
    const hedgeDelay = runs[0]!.streamUpstream ? hedgeDelayMs(primary.model) : null;
    let winner: { run: Run; outcome: Committed } | null = null;

    while (runs.some((run) => !run.settled) && !winner) {
      const pending = runs.filter((run) => !run.settled);
      const canHedge = hedgeDelay !== null && runs.length === 1 && tried < MAX_ATTEMPTS;
      const timer = canHedge ? delay(hedgeDelay) : null;
      const first = await Promise.race([
        ...pending.map((run) => run.promise.then((outcome) => ({ run, outcome }))),
        ...(timer ? [timer.promise.then(() => null)] : []),
      ]);
      timer?.cancel();

      if (first === null) {
        const hedge = takeHedge(primary);
        if (hedge) {
          tried += 1;
          runs.push(startRun(hedge, context));
        } else {
          const only = runs[0]!;
          const outcome = await only.promise;
          if (outcome.ok) winner = { run: only, outcome };
          else if (!outcome.cancelled) recordLoss(only, outcome);
        }
        continue;
      }

      if (first.outcome.ok) {
        winner = { run: first.run, outcome: first.outcome };
      } else if (!first.outcome.cancelled) {
        recordLoss(first.run, first.outcome);
      }
    }

    if (winner) {
      for (const run of runs) {
        if (run !== winner.run) cancelRun(run);
      }
      const finished = await finish(winner.run, winner.outcome, context, attempts);
      if (finished) return finished;
    }
  }

  return { ok: false, attempts };
}

interface Prepared {
  candidate: ScoredCandidate;
  model: StoredModel;
  provider: Provider;
  secret: string;
}

interface RunContext {
  body: Record<string, unknown>;
  estimate: TokenEstimate;
  signal?: AbortSignal;
  wantsStream: boolean;
  measureTtft: boolean;
}

type Committed =
  | { ok: true; json: true; payload: Record<string, unknown>; totalMs: number; usage: Usage | null; ms: number }
  | { ok: true; json: false; opened: OpenedStream; startedAt: number; ms: number };

interface Failed {
  ok: false;
  kind: ErrorKind;
  message: string;
  ms: number;
  cancelled: boolean;
}

interface Run {
  prepared: Prepared;
  reserved: number;
  control: AbortController;
  streamUpstream: boolean;
  promise: Promise<Committed | Failed>;
  settled: boolean;
}

function reservationFor(model: StoredModel, estimate: TokenEstimate): number {
  return reservationTokens(estimate, healthOf(model.providerId, model.id).completionTokens);
}

export const executionTiming = {
  firstTokenMinMs: 8_000,
  firstTokenMaxMs: 25_000,
  hedgeMinMs: 1_500,
  hedgeMaxMs: 8_000,
  hedgeUnknownMs: 6_000,
};

export function firstTokenDeadlineMs(model: StoredModel): number {
  const ttft = healthOf(model.providerId, model.id).ttftMs;
  const { firstTokenMinMs, firstTokenMaxMs } = executionTiming;
  if (ttft === null) return firstTokenMaxMs;
  return Math.min(firstTokenMaxMs, Math.max(firstTokenMinMs, ttft * 4));
}

export function hedgeDelayMs(model: StoredModel): number {
  const ttft = healthOf(model.providerId, model.id).ttftMs;
  const { hedgeMinMs, hedgeMaxMs, hedgeUnknownMs } = executionTiming;
  if (ttft === null) return hedgeUnknownMs;
  return Math.min(hedgeMaxMs, Math.max(hedgeMinMs, ttft * 2.5));
}

function delay(ms: number): { promise: Promise<void>; cancel: () => void } {
  let timer: NodeJS.Timeout | null = null;
  const promise = new Promise<void>((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  return {
    promise,
    cancel: () => {
      if (timer) clearTimeout(timer);
    },
  };
}

function startRun(prepared: Prepared, context: RunContext): Run {
  const control = new AbortController();
  const streamUpstream = context.wantsStream || (context.measureTtft && !prepared.model.streamingUnsupported);
  const reserved = reservationFor(prepared.model, context.estimate);
  const run: Run = { prepared, reserved, control, streamUpstream, promise: Promise.resolve(null as never), settled: false };
  run.promise = runCandidate(prepared, context, control, streamUpstream, reserved).then((outcome) => {
    run.settled = true;
    return outcome;
  });
  return run;
}

function cancelRun(run: Run): void {
  run.control.abort();
  void run.promise.then((outcome) => {
    if (outcome.ok && !outcome.json) void outcome.opened.iterator.return(undefined).catch(() => undefined);
  });
}

async function runCandidate(
  prepared: Prepared,
  context: RunContext,
  control: AbortController,
  initialStreamUpstream: boolean,
  reserved: number,
): Promise<Committed | Failed> {
  const { model, provider, secret } = prepared;
  const { body, estimate, wantsStream } = context;
  const attemptStartedAt = performance.now();
  const since = () => performance.now() - attemptStartedAt;
  const baseSignal = context.signal ? AbortSignal.any([context.signal, control.signal]) : control.signal;
  const cancelled = (): boolean => control.signal.aborted || Boolean(context.signal?.aborted);

  const fail = (kind: ErrorKind, message: string, retryAfterMs: number | null = null): Failed => {
    if (cancelled()) return { ok: false, kind, message, ms: since(), cancelled: true };
    handleFailure(model, kind, message, retryAfterMs, estimate);
    return { ok: false, kind, message, ms: since(), cancelled: false };
  };

  reserve(model.providerId, model.id, reserved);

  let streamUpstream = initialStreamUpstream;
  const deadlineMs = firstTokenDeadlineMs(model);
  const deadline = new AbortController();
  const deadlineTimer = streamUpstream ? setTimeout(() => deadline.abort(), deadlineMs) : null;
  const stopDeadline = (): void => {
    if (deadlineTimer) clearTimeout(deadlineTimer);
  };
  const timedOut = (): boolean => deadline.signal.aborted && !cancelled();
  const timeoutMessage = `Sin el primer token tras ${Math.round(deadlineMs / 1000)} s`;
  const firstSignal = streamUpstream ? AbortSignal.any([baseSignal, deadline.signal]) : baseSignal;

  let reasoning = initialReasoningMode(body, model);
  const payload = (stream: boolean): Record<string, unknown> =>
    applyReasoningEffort({ ...body, model: model.id, stream }, model, provider, reasoning);

  let result = await callChat(provider, secret, payload(streamUpstream), { signal: firstSignal });
  applySnapshot(model.providerId, model.id, result.rateLimit);
  let withoutReasoningTried = false;
  while (
    !result.ok &&
    result.kind === 'bad_request' &&
    reasoning !== null &&
    (rejectsReasoning(result.message) || rejectsUnknownField(result.message)) &&
    !cancelled() &&
    !deadline.signal.aborted
  ) {
    const named = rejectsReasoning(result.message);
    const tried = reasoning;
    reasoning = named ? downgradeReasoning(model, reasoning) : null;
    withoutReasoningTried = !named;
    result = await callChat(provider, secret, payload(streamUpstream), { signal: firstSignal });
    applySnapshot(model.providerId, model.id, result.rateLimit);
    if (withoutReasoningTried) {
      if (result.ok) disableReasoning(model);
      else reasoning = tried;
      break;
    }
  }

  if (!result.ok && timedOut()) {
    stopDeadline();
    return fail('timeout', timeoutMessage);
  }

  if (!result.ok && streamUpstream && !wantsStream && rejectedStreaming(result.kind)) {
    stopDeadline();
    markStreamingUnsupported(model.providerId, model.id);
    streamUpstream = false;
    result = await callChat(provider, secret, payload(false), { signal: baseSignal });
    applySnapshot(model.providerId, model.id, result.rateLimit);
  }

  if (!result.ok) {
    stopDeadline();
    return fail(result.kind, result.message, result.retryAfterMs);
  }

  const servedAsStream = (result.response.headers.get('content-type') ?? '').includes('event-stream');
  const readAsJson = !wantsStream && (!streamUpstream || !servedAsStream);

  if (readAsJson) {
    stopDeadline();
    const finished = await readJson(result.response);
    if (!finished.ok) return fail('server', finished.message);
    const totalMs = performance.now() - result.startedAt;
    return { ok: true, json: true, payload: finished.payload, totalMs, usage: readUsage(finished.payload), ms: since() };
  }

  const opened = await openStream(result.response, result.startedAt);
  stopDeadline();
  if (!opened.ok) {
    if (timedOut()) return fail('timeout', timeoutMessage);
    if (!wantsStream && !cancelled()) {
      markStreamingUnsupported(model.providerId, model.id);
      const plain = await callChat(provider, secret, payload(false), { signal: baseSignal });
      applySnapshot(model.providerId, model.id, plain.rateLimit);
      if (plain.ok) {
        const finished = await readJson(plain.response);
        if (finished.ok) {
          const totalMs = performance.now() - plain.startedAt;
          return { ok: true, json: true, payload: finished.payload, totalMs, usage: readUsage(finished.payload), ms: since() };
        }
      }
    }
    return fail(opened.kind, opened.message);
  }

  return { ok: true, json: false, opened, startedAt: result.startedAt, ms: since() };
}

async function finish(
  run: Run,
  committed: Committed,
  context: RunContext,
  attempts: Attempt[],
): Promise<ExecuteResult | null> {
  const { model } = run.prepared;
  const { estimate, wantsStream } = context;

  if (committed.json) {
    finalizeAccounting(model, estimate, committed.usage, null, committed.totalMs, run.reserved);
    return {
      ok: true,
      stream: false,
      model,
      payload: committed.payload,
      ttftMs: null,
      totalMs: committed.totalMs,
      usage: committed.usage,
      attempts,
    };
  }

  const { opened, startedAt } = committed;
  if (!wantsStream) {
    const collected = await collectCompletion(opened, model.id);
    if (!collected.ok) {
      handleFailure(model, 'server', collected.message, null, estimate);
      attempts.push({ providerId: model.providerId, modelId: model.id, errorKind: 'server', message: collected.message, ms: committed.ms });
      return null;
    }
    const totalMs = performance.now() - startedAt;
    finalizeAccounting(model, estimate, collected.usage, opened.ttftMs, totalMs, run.reserved);
    return {
      ok: true,
      stream: false,
      model,
      payload: collected.payload,
      ttftMs: opened.ttftMs,
      totalMs,
      usage: collected.usage,
      attempts,
    };
  }

  let resolveDone: (value: { usage: Usage | null; totalMs: number; text: string }) => void;
  const done = new Promise<{ usage: Usage | null; totalMs: number; text: string }>((resolve) => {
    resolveDone = resolve;
  });
  const events = relay(opened, model, estimate, run.reserved, startedAt, opened.ttftMs, (value) => resolveDone(value));
  return { ok: true, stream: true, model, events, ttftMs: opened.ttftMs, attempts, done };
}

/**
 * ¿Este error puede ser un «no sé servir esto troceado»?
 *
 * Solo un 400, que es como se rechaza un parámetro que no se admite. Un 5xx tienta,
 * pero no dice nada sobre el streaming: reintentarlo sin trocear duplicaría las llamadas
 * a un proveedor que ya está fallando, y gastaría cuota para nada. Un 429 o un 401,
 * igual. El otro caso legítimo —200 con un stream inservible— se trata aparte.
 */
function rejectedStreaming(kind: ErrorKind): boolean {
  return kind === 'bad_request';
}

function handleFailure(
  model: StoredModel,
  kind: ErrorKind,
  message: string,
  retryAfterMs: number | null,
  estimate: TokenEstimate,
): void {
  recordFailure(model.providerId, model.id, kind, message);

  if (kind === 'rate_limit') {
    penalize(model.providerId, model.id, retryAfterMs);
  }
  // Un 401 o un 402 pueden ser del modelo o de la cuenta, así que se comprueba antes
  // de condenar la clave. Ver `verifyAccountFailure`.
  if (kind === 'auth' || kind === 'payment_required') {
    void verifyAccountFailure(model, message);
  }
  if (kind === 'model_not_found') {
    // El proveedor lo lista pero no lo sirve. NVIDIA anuncia 69 modelos y 48 responden
    // «Function … Not Found»: reintentarlos cada cuarto de hora no los va a resucitar,
    // solo gasta cuota y ensucia el panel. Vuelven si el proveedor los despliega y el
    // usuario los reactiva a mano.
    setModelEnabled(model.providerId, model.id, false);
  }
  if (kind === 'context_length') {
    // El proveedor acaba de decirnos que su ventana es más pequeña de lo que creíamos.
    // Cerebras no publica este dato, así que esta es la única forma de aprenderlo.
    shrinkContextLength(model.providerId, model.id, Math.max(2048, Math.floor(estimate.total * 0.9)));
  }
}

/**
 * Un 401/403 o un 402 pueden significar dos cosas muy distintas: que la cuenta entera
 * no sirve, o que ESE modelo concreto no está disponible para ella. Los dos casos
 * existen de verdad:
 *
 *  - OpenRouter tiene modelos reservados a «agentic harnesses» que devuelven 401 con
 *    una clave perfectamente válida.
 *  - LLM7 mezcla modelos abiertos con otros que exigen saldo y devuelven
 *    «Insufficient balance», mientras los gratuitos siguen funcionando.
 *  - Cerebras, en cambio, devuelve 402 en TODOS al agotarse el trial.
 *
 * Dar por muerta la clave en los dos primeros casos desactivaría de golpe modelos que
 * funcionan, así que primero se revalida y solo después se decide a quién culpar.
 */
export async function verifyAccountFailure(model: StoredModel, message: string): Promise<void> {
  const provider = getProvider(model.providerId);
  const secret = provider ? getProviderKeySecret(model.providerId) : null;
  if (!provider || secret === null) return;

  // Se comprueba GENERANDO con otro modelo del mismo proveedor, no listando su catálogo:
  // una cuenta sin saldo sigue devolviendo el listado tan ricamente, así que validarla
  // por ahí daría siempre por buena una cuenta muerta.
  const hermanos = listModels().filter(
    (candidate) => candidate.providerId === model.providerId && candidate.id !== model.id,
  );
  // Un modelo ABIERTO es el único juez fiable de la cuenta: contrastar con otro que
  // también exija saldo repite el mismo error y la condena sin motivo. Es justo lo que
  // pasaba con LLM7, donde dos modelos de pago sin saldo tumbaban los cuatro gratuitos.
  const abierto = hermanos.find((candidate) => !candidate.requiresIdentifiedAccount);

  if (!abierto && hermanos.length > 0) {
    // El proveedor no ofrece nada abierto con lo que contrastar. Se prueba igualmente con
    // otro modelo: si también falla, el problema es de la cuenta.
    const otro = hermanos[0]!;
    const segundo = await probeModel(provider, secret, otro.id);
    if (segundo === 'account') {
      markProviderKeyInvalid(model.providerId, message);
      return;
    }
    setModelEnabled(model.providerId, model.id, false);
    return;
  }

  if (!abierto) {
    // Un único modelo y ha fallado: no hay nada que refute el diagnóstico.
    markProviderKeyInvalid(model.providerId, message);
    return;
  }
  const alternativa = abierto;

  const veredicto = await probeModel(provider, secret, alternativa.id);
  if (veredicto === 'account') {
    // Falla igual con un modelo abierto: es la cuenta.
    markProviderKeyInvalid(model.providerId, message);
    return;
  }
  // La cuenta sirve (o el fallo fue puntual): se aparta solo el modelo problemático.
  setModelEnabled(model.providerId, model.id, false);
}

/** Genera un token con un modelo para ver si el problema es de la cuenta o solo suyo. */
async function probeModel(
  provider: Provider,
  secret: string,
  modelId: string,
): Promise<'ok' | 'account' | 'otro'> {
  spendAutomatic(provider.id);
  const result = await callChat(
    provider,
    secret,
    { model: modelId, messages: [{ role: 'user', content: 'ping' }], max_tokens: 1, stream: false },
    { timeoutMs: 20_000 },
  ).catch(() => null);

  if (result?.ok) {
    await result.response.body?.cancel().catch(() => undefined);
    return 'ok';
  }
  if (result && (result.kind === 'auth' || result.kind === 'payment_required')) return 'account';
  // Un 429 o un fallo puntual no prueban nada sobre la cuenta.
  return 'otro';
}

/**
 * Rendimiento extremo a extremo: tokens generados entre el tiempo TOTAL de la petición.
 *
 * Dividir entre el intervalo de streaming (total − TTFT) parece más preciso pero no lo
 * es: los proveedores que van detrás de un proxy generan del lado servidor y sueltan la
 * respuesta en ráfaga, con lo que ese intervalo mide la descarga y no la generación —
 * medido en la práctica, inflaba las cifras de OpenRouter entre 3 y 4 veces. Sobre el
 * tiempo total da igual dónde bufferice cada uno, y además es lo que determina cuánto
 * espera de verdad quien hizo la petición.
 *
 * El umbral de tokens sigue existiendo porque una respuesta de tres tokens no da una
 * tasa estable, la mida como la mida.
 */
export function computeTps(usage: Usage | null, _ttftMs: number | null, totalMs: number): number | null {
  if (!usage || usage.completionTokens < MIN_TOKENS_FOR_RATE) return null;
  if (totalMs <= 0) return null;
  return (usage.completionTokens / totalMs) * 1000;
}

/**
 * Por debajo de esto la medida es puro ruido: unos pocos tokens no dan una tasa
 * estable, y basta un hipo de red para falsear el ritmo del modelo.
 */
const MIN_TOKENS_FOR_RATE = 16;

function finalizeAccounting(
  model: StoredModel,
  estimate: TokenEstimate,
  usage: Usage | null,
  ttftMs: number | null,
  totalMs: number,
  reserved: number,
): void {
  const actualTokens = usage ? usage.promptTokens + usage.completionTokens : reserved;
  settle(model.providerId, model.id, reserved, actualTokens);
  clearRateLimitStreak(model.providerId, model.id);
  recordSuccess(
    model.providerId,
    model.id,
    ttftMs,
    computeTps(usage, ttftMs, totalMs),
    usage?.promptTokens ?? estimate.prompt,
    usage?.completionTokens ?? null,
  );
}

async function readJson(response: Response): Promise<{ ok: true; payload: Record<string, unknown> } | { ok: false; message: string }> {
  try {
    return { ok: true, payload: (await response.json()) as Record<string, unknown> };
  } catch (err) {
    return { ok: false, message: `Respuesta no interpretable: ${err instanceof Error ? err.message : String(err)}` };
  }
}

interface OpenedStream {
  ok: true;
  buffered: string[];
  iterator: AsyncGenerator<string>;
  ttftMs: number;
  exhausted: boolean;
}

/**
 * Consume el principio del stream hasta el primer evento con contenido real.
 * Devuelve los eventos consumidos para que se reenvíen intactos.
 */
async function openStream(
  response: Response,
  startedAt: number,
): Promise<OpenedStream | { ok: false; kind: ErrorKind; message: string }> {
  const iterator = iterateSSE(response);
  const buffered: string[] = [];

  try {
    while (true) {
      const next = await iterator.next();
      if (next.done) {
        // Stream vacío: el proveedor aceptó y no generó nada. Reintentable.
        return { ok: false, kind: 'server', message: 'El proveedor cerró el stream sin generar contenido' };
      }
      const data = next.value;
      buffered.push(data);

      const embedded = embeddedError(data);
      if (embedded) return { ok: false, kind: embedded.kind, message: embedded.message };

      if (data === '[DONE]') {
        return { ok: false, kind: 'server', message: 'El stream terminó sin contenido' };
      }
      if (sseHasContent(data)) {
        return { ok: true, buffered, iterator, ttftMs: performance.now() - startedAt, exhausted: false };
      }
    }
  } catch (err) {
    return { ok: false, kind: 'network', message: err instanceof Error ? err.message : String(err) };
  }
}

/** Algunos proveedores devuelven 200 y meten el error dentro del stream. */
function embeddedError(data: string): { kind: ErrorKind; message: string } | null {
  if (data === '[DONE]') return null;
  try {
    const parsed = JSON.parse(data) as { error?: { message?: string; code?: number | string } };
    if (!parsed.error) return null;
    const message = parsed.error.message ?? 'Error del proveedor dentro del stream';
    const code = Number(parsed.error.code);
    const kind: ErrorKind = code === 429 ? 'rate_limit' : code === 401 || code === 403 ? 'auth' : 'server';
    return { kind, message };
  } catch {
    return null;
  }
}

/**
 * Consume un stream entero y rearma la respuesta de una pieza que espera el cliente.
 *
 * Se usa cuando el cliente NO pidió streaming pero queremos el TTFT: se pide troceado al
 * proveedor, se cronometra el primer token y aquí se vuelve a juntar todo. El cliente
 * recibe un `chat.completion` indistinguible del que habría recibido de todos modos.
 */
async function collectCompletion(
  opened: OpenedStream,
  modelId: string,
): Promise<{ ok: true; payload: Record<string, unknown>; usage: Usage | null } | { ok: false; message: string }> {
  const parts: string[] = [];
  const toolCalls = new Map<number, { id: string; name: string; arguments: string }>();
  let usage: Usage | null = null;
  let finishReason = 'stop';
  let id = `chatcmpl-${Date.now()}`;
  let servedModel = modelId;

  const absorb = (data: string): void => {
    if (data === '[DONE]') return;
    let chunk: Record<string, unknown>;
    try {
      chunk = JSON.parse(data) as Record<string, unknown>;
    } catch {
      return;
    }
    if (typeof chunk.id === 'string' && chunk.id.length > 0) id = chunk.id;
    if (typeof chunk.model === 'string' && chunk.model.length > 0) servedModel = chunk.model;
    usage = readUsage(chunk) ?? usage;

    const choice = ((chunk.choices as Array<Record<string, unknown>> | undefined) ?? [])[0];
    if (!choice) return;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason.length > 0) {
      finishReason = choice.finish_reason;
    }

    const delta = (choice.delta ?? {}) as Record<string, unknown>;
    if (typeof delta.content === 'string') parts.push(delta.content);

    for (const raw of (delta.tool_calls as Array<Record<string, unknown>> | undefined) ?? []) {
      const index = Number(raw.index ?? 0);
      const existing = toolCalls.get(index) ?? { id: '', name: '', arguments: '' };
      const fn = (raw.function ?? {}) as Record<string, unknown>;
      if (typeof raw.id === 'string' && raw.id.length > 0) existing.id = raw.id;
      if (typeof fn.name === 'string' && fn.name.length > 0) existing.name = fn.name;
      if (typeof fn.arguments === 'string') existing.arguments += fn.arguments;
      toolCalls.set(index, existing);
    }
  };

  try {
    for (const data of opened.buffered) absorb(data);
    for await (const data of opened.iterator) absorb(data);
  } catch (err) {
    return { ok: false, message: `El stream se cortó a medias: ${err instanceof Error ? err.message : String(err)}` };
  }

  const text = parts.join('');
  const calls = [...toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call]) => ({
      id: call.id.length > 0 ? call.id : `call_${Math.random().toString(36).slice(2)}`,
      type: 'function',
      function: { name: call.name, arguments: call.arguments },
    }));

  if (text.length === 0 && calls.length === 0) {
    return { ok: false, message: 'El stream terminó sin contenido utilizable' };
  }

  // Sin `usage` no habría tok/s ni descuento de cuota, así que se estima por longitud.
  // Es lo mismo que hace la calibración con los proveedores que no lo mandan.
  const resolved: Usage | null =
    usage ?? { promptTokens: 0, completionTokens: estimateCompletionTokens(text) };

  const message: Record<string, unknown> = { role: 'assistant', content: text };
  if (calls.length > 0) message.tool_calls = calls;

  return {
    ok: true,
    payload: {
      id,
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: servedModel,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: { prompt_tokens: resolved.promptTokens, completion_tokens: resolved.completionTokens },
    },
    usage: resolved,
  };
}

/** Reenvía los eventos ya consumidos y luego el resto, contabilizando el uso real. */
async function* relay(
  opened: OpenedStream,
  model: StoredModel,
  estimate: TokenEstimate,
  reserved: number,
  startedAt: number,
  ttftMs: number,
  onDone: (value: { usage: Usage | null; totalMs: number; text: string }) => void,
): AsyncGenerator<string> {
  let usage: Usage | null = null;
  // El texto se acumula al vuelo: una vez retransmitido el evento ya no se puede
  // recuperar, y el historial del panel lo necesita.
  const parts: string[] = [];

  try {
    for (const data of opened.buffered) {
      usage = readUsageFromEvent(data) ?? usage;
      parts.push(deltaText(data));
      yield data;
    }
    for await (const data of opened.iterator) {
      usage = readUsageFromEvent(data) ?? usage;
      parts.push(deltaText(data));
      yield data;
    }
  } finally {
    const totalMs = performance.now() - startedAt;
    finalizeAccounting(model, estimate, usage, ttftMs, totalMs, reserved);
    onDone({ usage, totalMs, text: parts.join('') });
  }
}

/** Texto de un evento SSE, para reconstruir la respuesta completa. */
function deltaText(data: string): string {
  if (data === '[DONE]') return '';
  try {
    const parsed = JSON.parse(data) as { choices?: Array<{ delta?: { content?: string } }> };
    return parsed.choices?.[0]?.delta?.content ?? '';
  } catch {
    return '';
  }
}

function readUsageFromEvent(data: string): Usage | null {
  if (data === '[DONE]') return null;
  try {
    return readUsage(JSON.parse(data) as Record<string, unknown>);
  } catch {
    return null;
  }
}

export function readUsage(payload: Record<string, unknown>): Usage | null {
  const usage = payload.usage as { prompt_tokens?: number; completion_tokens?: number } | undefined | null;
  if (!usage) return null;
  const promptTokens = Number(usage.prompt_tokens ?? 0);
  const completionTokens = Number(usage.completion_tokens ?? 0);
  if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) return null;
  if (promptTokens === 0 && completionTokens === 0) return null;
  return { promptTokens, completionTokens };
}
