import { backoff, mapLimit } from '@edgetime/resilience';

/** The parts of a queue message a consumer uses. Cloudflare's `Message` satisfies it. */
export interface QueueMessage<Body = unknown> {
  readonly id: string;
  readonly body: Body;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

/** The parts of a batch a consumer uses. Cloudflare's `MessageBatch` satisfies it. */
export interface QueueBatch<Body = unknown> {
  readonly queue: string;
  readonly messages: readonly QueueMessage<Body>[];
}

const MAX_RETRY_DELAY = 43_200;

export interface ConsumeOptions<Body> {
  /**
   * Validates a raw message body before it is handled. Throw to reject it; a rejected message is
   * retried like any other failure, so it reaches the dead-letter queue instead of being dropped.
   */
  parse?: (body: unknown) => Body;
  /** Messages handled at once. Defaults to 1, which preserves batch order. */
  concurrency?: number;
  /** Seconds to wait before a failed message is redelivered. Defaults to {@link backoff}. */
  retryDelay?: (attempts: number) => number;
  /** Called for each failed message. Log identifiers here, never the body. */
  onError?: (error: unknown, message: QueueMessage<unknown>, queue: string) => void;
}

/**
 * Handles each message in a batch on its own: acknowledged when the handler resolves, retried
 * with backoff when it throws. One bad message never causes the rest of the batch to be
 * redelivered. Delivery is at-least-once, so handlers must be idempotent.
 */
export async function consumeBatch<Body = unknown>(
  batch: QueueBatch<unknown>,
  handle: (body: Body, message: QueueMessage<unknown>) => Promise<void>,
  options: ConsumeOptions<Body> = {},
): Promise<void> {
  const retryDelay = options.retryDelay ?? backoff;
  await mapLimit(batch.messages, options.concurrency ?? 1, async (message) => {
    try {
      const body = options.parse ? options.parse(message.body) : (message.body as Body);
      await handle(body, message);
      message.ack();
    } catch (error) {
      // Neither the reporter nor the delay function may stop this message, or the rest of the
      // batch, from being settled.
      try {
        const reported: unknown = options.onError?.(error, message, batch.queue);
        // An async reporter's rejection must not go unhandled.
        if (typeof (reported as { then?: unknown } | undefined)?.then === 'function') {
          Promise.resolve(reported).catch(() => {});
        }
      } catch {
        // Nothing more useful can be done with a failing reporter.
      }
      let delaySeconds: number;
      try {
        delaySeconds = retryDelay(message.attempts);
        if (!(delaySeconds >= 0)) delaySeconds = backoff(message.attempts);
      } catch {
        delaySeconds = backoff(message.attempts);
      }
      // Queues accept a whole number of seconds up to 12 hours.
      delaySeconds = Math.min(Math.trunc(delaySeconds), MAX_RETRY_DELAY);
      try {
        message.retry({ delaySeconds });
      } catch {
        message.retry();
      }
    }
  });
}

/**
 * Routes a batch to the consumer registered for its queue name. A Worker that consumes several
 * queues receives them all through one `queue()` handler; an unexpected queue throws so the batch
 * is retried and the misconfiguration is visible.
 */
export function byQueue<B extends QueueBatch<unknown>>(
  batch: B,
  consumers: Record<string, ((batch: B) => Promise<void>) | undefined>,
): Promise<void> {
  const consumer = Object.hasOwn(consumers, batch.queue) ? consumers[batch.queue] : undefined;
  if (!consumer) throw new Error(`No consumer for queue ${batch.queue}`);
  return consumer(batch);
}
