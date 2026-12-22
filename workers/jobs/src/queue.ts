/** Queue messages → jobs. A bad message is dropped; a failure on our side is retried. */
import { type JobMessage, jobMessage } from "@zerocanvas/protocol";

/** Below what the queue allows (`max_retries`), so the job ends here and not in the dead-letter queue. */
export const MAX_ATTEMPTS = 3;

export type Jobs = {
  run(job: JobMessage): Promise<void>;
  /** The last attempt failed too: tell the user instead of leaving them waiting. */
  giveUp(job: JobMessage): Promise<void>;
};

export async function handleMessage(
  message: Pick<Message, "id" | "body" | "attempts" | "ack" | "retry">,
  jobs: Jobs,
): Promise<void> {
  const parsed = jobMessage.safeParse(message.body);
  if (!parsed.success) {
    console.error("Dropped an unreadable job", { id: message.id });
    return message.ack();
  }
  const job = parsed.data;
  try {
    await jobs.run(job);
    message.ack();
  } catch (e) {
    console.error("Job failed", {
      type: job.type,
      attempt: message.attempts,
      error: e instanceof Error ? e.message : "unknown",
    });
    if (message.attempts < MAX_ATTEMPTS) return message.retry({ delaySeconds: 10 });
    await jobs.giveUp(job);
    message.ack();
  }
}
