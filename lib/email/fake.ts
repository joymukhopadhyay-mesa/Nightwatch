/** In-memory fake mailer: records sends; holds an inbox that tests and the demo simulator can drop mail into. */
import { now } from "@/lib/clock";
import type { MailerPort, OutboundMessage, ReceivedEmail } from "@/lib/ports";

export class FakeMailer implements MailerPort {
  readonly mode = "fake" as const;
  sent: (OutboundMessage & { providerId: string; at: string })[] = [];
  inbox = new Map<string, ReceivedEmail>();
  failNext = 0;
  private n = 0;

  async send(msg: OutboundMessage): Promise<{ providerId: string }> {
    if (this.failNext > 0) {
      this.failNext--;
      throw new Error("simulated send failure");
    }
    const providerId = `fake-email-${(++this.n).toString().padStart(4, "0")}`;
    this.sent.push({ ...msg, providerId, at: now().toISOString() });
    return { providerId };
  }

  /** Simulate an email arriving at the system address. Returns the provider id (what the webhook would carry). */
  deliver(e: Partial<ReceivedEmail> & { from: string; subject: string; text: string }): ReceivedEmail {
    const id = e.id ?? `fake-inbound-${(++this.n).toString().padStart(4, "0")}`;
    const msg: ReceivedEmail = {
      id,
      from: e.from,
      to: e.to ?? ["nightwatch@example.resend.app"],
      subject: e.subject,
      text: e.text,
      html: e.html ?? null,
      messageId: e.messageId ?? `<${id}@mail.example>`,
      createdAt: e.createdAt ?? now().toISOString(),
      headers: e.headers ?? {},
      attachments: e.attachments ?? [],
      raw: { simulated: true },
    };
    this.inbox.set(id, msg);
    return msg;
  }

  async getReceived(emailId: string): Promise<ReceivedEmail | null> {
    return this.inbox.get(emailId) ?? null;
  }

  async listReceived(since: Date): Promise<{ id: string; createdAt: string }[]> {
    return [...this.inbox.values()].filter((m) => new Date(m.createdAt) >= since).map((m) => ({ id: m.id, createdAt: m.createdAt }));
  }
}
