import { ImapFlow } from "imapflow";
import { simpleParser, type AddressObject } from "mailparser";
import { appConfig, capabilities } from "@/config/app";
import { AppError } from "@/lib/errors";

/**
 * Reads the outreach mailbox's inbox, to find replies and bounces.
 *
 * Read-only by construction: the mailbox is opened with EXAMINE, so nothing is
 * marked read, moved or deleted, and the operator's own view of the inbox is
 * exactly what it was. The app learns that someone replied; it never touches
 * the reply.
 */

export type InboundMail = {
  uid: number;
  messageId: string | null;
  inReplyTo: string | null;
  references: string[];
  /** Every Message-ID quoted anywhere in the source: how a bounce names the original. */
  quotedIds: string[];
  fromAddress: string | null;
  fromName: string | null;
  subject: string | null;
  date: string | null;
  /** The new text of the message, quoted history removed, capped. */
  text: string;
  isBounce: boolean;
  /** For a bounce, the addresses the report says failed. */
  failedRecipients: string[];
  /** Out-of-office and other machine answers. */
  isAutoReply: boolean;
};

export type InboxHealth = {
  id: "imap";
  label: string;
  configured: boolean;
  detail: string;
  setupHint: string;
  docsUrl: string;
};

const SETUP =
  "Set IMAP_HOST (Zoho India: imappro.zoho.in) and IMAP_PORT (993). The user and password default to SMTP_USER and SMTP_PASS. IMAP access must be on in Zoho Mail: Settings → Mail Accounts → IMAP.";

export function imapHealth(): InboxHealth {
  const { host, port, user } = appConfig.imap;
  const configured = capabilities.hasImap;
  return {
    id: "imap",
    label: "Reply detection (IMAP)",
    configured,
    detail: configured
      ? `Reads ${user}'s inbox on ${host}:${port}, read-only. Nothing is marked read or moved.`
      : "Not configured. Mark replies by hand from the queue.",
    setupHint: SETUP,
    docsUrl: "https://www.zoho.com/mail/help/imap-access.html",
  };
}

function client(): ImapFlow {
  const { host, port, user, pass } = appConfig.imap;
  if (!host || !user || !pass) {
    throw new AppError({
      kind: "not-configured",
      message: "Reply detection is not connected.",
      remedy: SETUP,
    });
  }
  return new ImapFlow({
    host,
    port,
    secure: port === 993,
    auth: { user, pass },
    logger: false,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
  });
}

function toImapError(e: unknown, host: string): AppError {
  const err = e as Error & { authenticationFailed?: boolean; code?: string; responseText?: string };
  if (err.authenticationFailed || err.code === "AUTHENTICATIONFAILED") {
    return new AppError({
      kind: "unauthenticated",
      message: `${host} refused the IMAP login.`,
      remedy:
        "Check IMAP_USER and IMAP_PASS (or the SMTP ones they default to). With two-factor sign-in on, Zoho needs an app-specific password, and IMAP access must be enabled in Zoho Mail settings.",
      detail: err.responseText?.slice(0, 200),
    });
  }
  return new AppError({
    kind: "unreachable",
    message: `Could not read the inbox on ${host}: ${err.message}`,
    remedy: "Check IMAP_HOST and IMAP_PORT, then try again.",
    retryable: true,
  });
}

export async function testImapConnection(): Promise<{ ok: boolean; detail: string }> {
  if (!capabilities.hasImap) return { ok: false, detail: "IMAP_HOST, or the user or password, is missing." };
  const c = client();
  try {
    await c.connect();
    const lock = await c.getMailboxLock("INBOX", { readOnly: true });
    try {
      const exists = c.mailbox && typeof c.mailbox === "object" ? c.mailbox.exists : 0;
      return { ok: true, detail: `Signed in to ${appConfig.imap.host}; the inbox holds ${exists} messages. Nothing was changed.` };
    } finally {
      lock.release();
    }
  } catch (e) {
    const err = toImapError(e, appConfig.imap.host ?? "the server");
    return { ok: false, detail: `${err.message} ${err.remedy}` };
  } finally {
    await c.logout().catch(() => undefined);
  }
}

const ID_PATTERN = /<[^<>\s@]+@[^<>\s]+>/g;

function idsIn(value: string | string[] | undefined | null): string[] {
  if (!value) return [];
  const text = Array.isArray(value) ? value.join(" ") : value;
  return text.match(ID_PATTERN) ?? [];
}

function firstAddress(a: AddressObject | AddressObject[] | undefined): { address: string | null; name: string | null } {
  const list = Array.isArray(a) ? a : a ? [a] : [];
  for (const group of list) {
    for (const v of group.value) {
      if (v.address) return { address: v.address.toLowerCase(), name: v.name || null };
    }
  }
  return { address: null, name: null };
}

/** The reply's own words: quoted history and signatures below "On ... wrote:" removed. */
export function newText(body: string): string {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (/^\s*>/.test(line)) continue;
    if (/^On .+wrote:\s*$/i.test(line.trim())) break;
    if (/^-{2,}\s*Original Message\s*-{2,}/i.test(line.trim())) break;
    if (/^From:\s.+/i.test(line.trim()) && out.length > 0) break;
    out.push(line);
  }
  return out.join("\n").trim().slice(0, 2000);
}

/** Pure: turns one raw message into what the reply matcher needs. Exported for tests. */
export async function parseInbound(uid: number, source: Buffer | string): Promise<InboundMail> {
  const parsed = await simpleParser(source);
  const from = firstAddress(parsed.from);
  const raw = typeof source === "string" ? source : source.toString("utf8");
  const contentType = String(parsed.headers.get("content-type") ?? "");
  const ctValue =
    typeof parsed.headers.get("content-type") === "object"
      ? JSON.stringify(parsed.headers.get("content-type"))
      : contentType;

  const isBounce =
    /mailer-daemon|postmaster/i.test(from.address ?? "") ||
    /report-type=?"?delivery-status/i.test(ctValue) ||
    /multipart\/report/i.test(ctValue) && /delivery-status/i.test(raw);

  const failedRecipients = isBounce
    ? [
        ...new Set(
          [...raw.matchAll(/Final-Recipient:\s*rfc822;\s*<?([^\s>]+@[^\s>]+)>?/gi)].map((m) => m[1].toLowerCase()),
        ),
      ]
    : [];

  const autoSubmitted = String(parsed.headers.get("auto-submitted") ?? "").toLowerCase();
  const isAutoReply =
    !isBounce &&
    ((autoSubmitted !== "" && autoSubmitted !== "no") ||
      parsed.headers.has("x-autoreply") ||
      parsed.headers.has("x-autorespond") ||
      /^(auto(matic)?[ -]?reply|out of (the )?office|autoreply|abwesenheit)/i.test(parsed.subject ?? ""));

  return {
    uid,
    messageId: parsed.messageId ?? null,
    inReplyTo: idsIn(parsed.inReplyTo)[0] ?? null,
    references: idsIn(parsed.references),
    quotedIds: [...new Set(raw.match(ID_PATTERN) ?? [])].slice(0, 50),
    fromAddress: from.address,
    fromName: from.name,
    subject: parsed.subject ?? null,
    date: parsed.date ? parsed.date.toISOString() : null,
    text: newText(parsed.text ?? ""),
    isBounce,
    failedRecipients,
    isAutoReply,
  };
}

/**
 * Messages that arrived in the inbox since a date, newest last.
 *
 * IMAP's SINCE is by calendar day, so the caller should expect a day of
 * overlap and de-duplicate by Message-ID, which the reply matcher does.
 */
export async function fetchInboxSince(since: Date, opts: { max?: number } = {}): Promise<InboundMail[]> {
  const max = opts.max ?? 300;
  const c = client();
  const host = appConfig.imap.host ?? "the server";
  try {
    await c.connect();
  } catch (e) {
    throw toImapError(e, host);
  }
  const out: InboundMail[] = [];
  try {
    const lock = await c.getMailboxLock("INBOX", { readOnly: true });
    try {
      const raw: { uid: number; source: Buffer }[] = [];
      for await (const msg of c.fetch(
        { since },
        { uid: true, source: { maxLength: 256_000 } },
        { uid: true },
      )) {
        if (msg.source) raw.push({ uid: msg.uid, source: msg.source });
        if (raw.length >= max) break;
      }
      for (const r of raw) {
        try {
          out.push(await parseInbound(r.uid, r.source));
        } catch {
          // One unparseable message must not hide the others.
        }
      }
    } finally {
      lock.release();
    }
  } catch (e) {
    throw e instanceof AppError ? e : toImapError(e, host);
  } finally {
    await c.logout().catch(() => undefined);
  }
  return out;
}
