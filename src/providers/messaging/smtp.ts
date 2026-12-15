import { randomUUID } from "node:crypto";
import nodemailer, { type SendMailOptions, type Transporter } from "nodemailer";
import { appConfig, capabilities } from "@/config/app";
import { AppError } from "@/lib/errors";
import type {
  Eligibility,
  MessagingHealth,
  MessagingProvider,
  MessagingTarget,
  SendOutcome,
  SendPayload,
} from "./types";

/**
 * Your own mailbox, over SMTP.
 *
 * This is the outreach transport because a cold email should come from the
 * account you read the reply in, one message at a time, as plain text: what a
 * person writing by hand produces, and what deliverability rewards. Resend and
 * services like it are transactional by policy, and Gmail OAuth only covers
 * Google accounts. Zoho, like almost every host, speaks SMTP.
 *
 * Honesty rules, the same as every other transport:
 *
 *   - `sent` only when the server accepted the recipient. The id stored is the
 *     Message-ID the email carried, which is what a reply's In-Reply-To header
 *     quotes back, so replies can be matched to it later.
 *   - Plain text only: no HTML part, no images, no tracking pixel.
 *   - No List-Unsubscribe header. The opt-out is the line in the body ("reply
 *     no thanks"), answered by a person. The header made mail clients draw an
 *     "Unsubscribe" button beside the sender, which turned a one-to-one email
 *     into what looks like a newsletter. A reply-to opt-out is what CAN-SPAM,
 *     PECR and the Spam Act ask for.
 *   - A failure that might have happened after the server took the message is
 *     reported as "check your Sent folder", never as "retry": a second attempt
 *     could deliver the same cold email twice.
 */

type SmtpSettings = {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  fromAddress: string;
  fromName: string | null;
  bccSelf: boolean;
};

function settings(): SmtpSettings | null {
  const { host, port, secure, user, pass, bccSelf } = appConfig.smtp;
  const fromAddress = appConfig.email.fromAddress;
  if (!host || !user || !pass || !fromAddress) return null;
  return {
    host,
    port,
    secure,
    user,
    pass,
    fromAddress,
    fromName: appConfig.email.fromName ?? null,
    bccSelf,
  };
}

let cached: { key: string; transporter: Transporter } | null = null;

function transporter(s: SmtpSettings): Transporter {
  const key = `${s.host}:${s.port}:${s.secure}:${s.user}`;
  if (cached?.key === key) return cached.transporter;
  const t = nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    auth: { user: s.user, pass: s.pass },
    // Outreach is a handful of messages minutes apart. A pooled connection
    // would sit idle between them and be dropped by the server anyway.
    pool: false,
    // On 587 the upgrade to TLS is mandatory: without this, a server that
    // does not offer STARTTLS would get the password in plain text.
    requireTLS: !s.secure,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 30_000,
  });
  cached = { key, transporter: t };
  return t;
}

/**
 * The message exactly as it will be handed to the server.
 *
 * Pure and exported so a test can compile it and read the headers back,
 * without a server.
 */
export function buildMail(
  payload: SendPayload,
  s: Pick<SmtpSettings, "fromAddress" | "fromName" | "bccSelf">,
  messageId: string,
): SendMailOptions {
  const to = payload.to.email?.trim();
  if (!to) {
    throw new AppError({
      kind: "invalid-input",
      message: `No email address on record for ${payload.to.name}.`,
      remedy: "Add an email to the business record, or use a different channel.",
    });
  }
  const subject = payload.subject?.trim();
  if (!subject) {
    throw new AppError({
      kind: "invalid-input",
      message: "This email has no subject line.",
      remedy: "Edit the draft and add a subject. An email without one reads as spam.",
    });
  }

  return {
    from: s.fromName ? { name: s.fromName, address: s.fromAddress } : s.fromAddress,
    to,
    subject,
    // Text only. Not an HTML part with a plain-text twin: one part, as typed.
    text: payload.body,
    messageId,
    ...(payload.thread
      ? { inReplyTo: payload.thread.inReplyTo, references: payload.thread.references }
      : {}),
    ...(s.bccSelf ? { bcc: s.fromAddress } : {}),
  };
}

/** A fresh Message-ID on the sender's own domain, as a mail client would write. */
export function newMessageId(fromAddress: string): string {
  const domain = fromAddress.split("@")[1]?.trim() || "localhost";
  return `<${randomUUID()}@${domain}>`;
}

type NodemailerError = Error & {
  code?: string;
  responseCode?: number;
  response?: string;
  command?: string;
};

/** Turns a nodemailer failure into something the operator can act on. */
function toSmtpError(e: unknown, host: string): AppError {
  const err = e as NodemailerError;
  const response = typeof err.response === "string" ? err.response.slice(0, 200) : undefined;

  if (err.code === "EAUTH") {
    return new AppError({
      kind: "unauthenticated",
      message: `${host} refused the login.`,
      remedy:
        "Check SMTP_USER (the full email address) and SMTP_PASS. With two-factor sign-in on, Zoho needs an app-specific password, created under My Account → Security → App Passwords.",
      detail: response,
    });
  }
  if (err.code === "EENVELOPE" || (err.responseCode && err.responseCode >= 550 && err.command === "RCPT TO")) {
    return new AppError({
      kind: "provider-error",
      message: "The mail server refused the recipient address.",
      remedy: "Check the address on the business record. Nothing was delivered.",
      detail: response,
    });
  }
  if (err.code === "ECONNECTION" || err.code === "EDNS" || err.code === "ETLS") {
    return new AppError({
      kind: "unreachable",
      message: `Could not open a connection to ${host}.`,
      remedy:
        "Check SMTP_HOST and SMTP_PORT (Zoho India: smtppro.zoho.in, 465 with SSL or 587 with TLS). Nothing was sent.",
      retryable: true,
      detail: err.message,
    });
  }
  if (err.responseCode && err.responseCode >= 400 && err.responseCode < 500) {
    return new AppError({
      kind: "rate-limited",
      message: `${host} deferred the message (${err.responseCode}).`,
      remedy:
        "The server asked to try later, usually a sending limit. Wait, then check your Sent folder before sending again.",
      detail: response,
    });
  }
  if (err.responseCode && err.responseCode >= 500) {
    return new AppError({
      kind: "provider-error",
      message: `${host} rejected the message (${err.responseCode}).`,
      remedy:
        "Read the server's reply below. If it mentions unusual activity, Zoho has paused outgoing mail on this account: sign in to Zoho Mail and follow its prompt.",
      detail: response,
    });
  }
  // A timeout or a dropped socket can happen after the server already took
  // the message. Say so, rather than inviting a retry that could send twice.
  return new AppError({
    kind: "timeout",
    message: `The connection to ${host} failed part-way: ${err.message}`,
    remedy:
      "The email may or may not have gone. Check your Sent folder before sending again.",
    retryable: false,
    detail: response,
  });
}

export class SmtpEmailProvider implements MessagingProvider {
  readonly id = "smtp";
  readonly channel = "email" as const;
  readonly label = "Your mailbox (SMTP)";
  readonly manualOnly = false;

  async isConfigured(): Promise<boolean> {
    return capabilities.hasSmtp;
  }

  async health(): Promise<MessagingHealth> {
    const s = settings();
    const missing: string[] = [];
    if (!appConfig.smtp.host) missing.push("SMTP_HOST");
    if (!appConfig.smtp.user) missing.push("SMTP_USER");
    if (!appConfig.smtp.pass) missing.push("SMTP_PASS");
    if (!appConfig.email.fromAddress) missing.push("OUTREACH_FROM_EMAIL");

    return {
      id: this.id,
      channel: this.channel,
      label: this.label,
      configured: Boolean(s),
      status: s ? "connected" : "not-configured",
      detail: s
        ? `Sending as ${s.fromName ? `${s.fromName} <${s.fromAddress}>` : s.fromAddress} through ${s.host}:${s.port} (${s.secure ? "SSL" : "STARTTLS"}).${
            s.bccSelf ? " A Bcc copy goes to the same mailbox." : " Your server files the Sent copy."
          }`
        : `Missing: ${missing.join(", ")}.`,
      manualOnly: false,
      setupHint:
        "Set SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS (an app-specific password) and OUTREACH_FROM_NAME on the server. Zoho India: smtppro.zoho.in, 465, SSL.",
      docsUrl: "https://www.zoho.com/mail/help/zoho-smtp.html",
    };
  }

  async eligibility(_workspaceId: string, to: MessagingTarget): Promise<Eligibility> {
    if (!settings()) return { canSend: false, reason: "Your mailbox is not connected over SMTP." };
    if (!to.email) {
      return { canSend: false, reason: "No email address is on record for this business." };
    }
    return { canSend: true, reason: "Ready to send." };
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    const s = settings();
    if (!s) return { ok: false, detail: "SMTP_HOST, SMTP_USER, SMTP_PASS or the from address is missing." };
    try {
      // Connects and signs in, then hangs up. Sends nothing.
      await transporter(s).verify();
      return { ok: true, detail: `Signed in to ${s.host} as ${s.user}. Nothing was sent.` };
    } catch (e) {
      const err = toSmtpError(e, s.host);
      return { ok: false, detail: `${err.message} ${err.remedy}` };
    }
  }

  async send(_workspaceId: string, payload: SendPayload): Promise<SendOutcome> {
    const s = settings();
    if (!s) {
      return {
        status: "manual",
        detail: "Your mailbox is not connected over SMTP, so nothing was sent.",
      };
    }

    const messageId = newMessageId(s.fromAddress);
    const mail = buildMail(payload, s, messageId);
    const to = String(mail.to).toLowerCase();

    let info: { accepted?: unknown[]; rejected?: unknown[]; response?: string };
    try {
      info = await transporter(s).sendMail(mail);
    } catch (e) {
      throw toSmtpError(e, s.host);
    }

    const addresses = (list: unknown[] | undefined) =>
      (list ?? []).map((a) =>
        (typeof a === "string" ? a : ((a as { address?: string }).address ?? "")).toLowerCase(),
      );

    // Accepted means the server took responsibility for this recipient. Not
    // "it did not throw": a server can take the connection and refuse the
    // address.
    if (!addresses(info.accepted).includes(to)) {
      throw new AppError({
        kind: "provider-error",
        message: `${s.host} did not accept ${to}.`,
        remedy: "Check the address. Nothing was delivered to it.",
        detail: info.response?.slice(0, 200),
      });
    }

    return {
      status: "sent",
      externalId: messageId,
      threadId: payload.thread?.references[0] ?? messageId,
      detail: `Accepted by ${s.host} for ${to}.`,
    };
  }
}

export const smtpProvider = new SmtpEmailProvider();
