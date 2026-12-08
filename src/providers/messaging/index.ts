import { appConfig } from "@/config/app";
import type { OutreachChannel } from "@/types";
import { gmailProvider, GmailProvider } from "./gmail";
import { InstagramGraphProvider } from "./instagram";
import { smtpProvider } from "./smtp";
import { WhatsAppCloudProvider } from "./whatsapp";
import type {
  Eligibility,
  MessagingHealth,
  MessagingProvider,
  MessagingTarget,
  SendOutcome,
  SendPayload,
} from "./types";

/**
 * Resend, kept only so Settings can say why it is not used.
 *
 * Resend's acceptable-use policy forbids cold outreach, and a transactional
 * service that finds prospecting on its account suspends the account and, with
 * it, the sending domain's reputation. So this provider never sends. It used
 * to be the automatic fallback whenever Gmail was not connected, which turned
 * a missing setting into a terms breach; it is now no transport at all.
 */
const RESEND_REFUSAL =
  "Resend's acceptable-use policy forbids cold outreach, so the app never sends prospecting email through it. Connect your own mailbox over SMTP (Zoho: smtppro.zoho.in) or Gmail instead.";

class ResendEmailProvider implements MessagingProvider {
  readonly id = "resend";
  readonly channel = "email" as const;
  readonly label = "Resend (transactional only)";
  readonly manualOnly = true;

  async isConfigured(): Promise<boolean> {
    return false;
  }

  async health(): Promise<MessagingHealth> {
    return {
      id: this.id,
      channel: this.channel,
      label: this.label,
      configured: false,
      status: "manual",
      detail: appConfig.email.resendKey
        ? "A Resend key is present, and deliberately unused for outreach."
        : "Not used for outreach.",
      manualOnly: true,
      setupHint: RESEND_REFUSAL,
      docsUrl: "https://resend.com/legal/acceptable-use",
    };
  }

  async eligibility(): Promise<Eligibility> {
    return { canSend: false, reason: RESEND_REFUSAL };
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    // Nothing to test: a working key would not change the answer.
    return { ok: false, detail: RESEND_REFUSAL };
  }

  async send(): Promise<SendOutcome> {
    // Never transmits. "manual" is the honest outcome: nothing left the app.
    return { status: "manual", detail: RESEND_REFUSAL };
  }
}

/**
 * Channels with no sanctioned automated transport for cold contact. The app
 * writes the message; the human sends it. Automating these would breach the
 * platform's terms, so there is deliberately no code path that tries.
 */
class ManualProvider implements MessagingProvider {
  readonly manualOnly = true;

  constructor(
    readonly id: string,
    readonly channel: OutreachChannel,
    readonly label: string,
    private readonly why: string,
  ) {}

  async isConfigured(): Promise<boolean> {
    return false;
  }

  async health(): Promise<MessagingHealth> {
    return {
      id: this.id,
      channel: this.channel,
      label: this.label,
      configured: false,
      status: "manual",
      detail: "Copy and send by hand.",
      manualOnly: true,
      setupHint: this.why,
    };
  }

  async eligibility(): Promise<Eligibility> {
    return { canSend: false, reason: this.why };
  }

  async testConnection(): Promise<{ ok: boolean; detail: string }> {
    return { ok: false, detail: "This channel has no transport to test." };
  }

  async send(): Promise<SendOutcome> {
    return { status: "manual", detail: this.why };
  }
}

const resend = new ResendEmailProvider();
const gmail = gmailProvider;
const smtp = smtpProvider;
const whatsapp = new WhatsAppCloudProvider();
const instagram = new InstagramGraphProvider();

const linkedin = new ManualProvider(
  "linkedin-manual",
  "linkedin",
  "LinkedIn",
  "LinkedIn's terms prohibit automated messaging. Copy the approved message and send it from your own account.",
);

const generic = new ManualProvider(
  "generic-manual",
  "generic",
  "Generic copy",
  "This channel has no transport. Copy the message wherever you need it.",
);

/** What email resolves to when no mailbox is connected: honest "send by hand". */
const emailByHand = new ManualProvider(
  "email-manual",
  "email",
  "Email (send by hand)",
  "No email transport is configured, so nothing was sent. Set SMTP_HOST, SMTP_USER and SMTP_PASS for your own mailbox (Zoho: smtppro.zoho.in), or connect Gmail. Until then, copy the approved email into your mail app.",
);

const BY_CHANNEL: Record<OutreachChannel, MessagingProvider> = {
  email: smtp,
  whatsapp,
  instagram,
  linkedin,
  generic,
};

/**
 * Email has two transports, both of them the operator's own mailbox.
 *
 * SMTP comes first when it is configured: it is the mailbox the operator
 * actually reads (Zoho, for this studio), so replies, bounces and the Sent copy
 * all live in one place. Gmail is next, for a workspace that connected a Google
 * account. With neither, email is "send by hand" - never Resend, whose terms
 * forbid cold outreach. Which transport carried a message is recorded on the
 * row, never inferred later.
 */
export async function getEmailTransport(workspaceId: string): Promise<MessagingProvider> {
  if (await smtp.isConfigured()) return smtp;
  if (await gmail.isConfigured(workspaceId)) return gmail;
  return emailByHand;
}

export async function resolveTransport(
  workspaceId: string,
  channel: OutreachChannel,
): Promise<MessagingProvider> {
  if (channel === "email") return getEmailTransport(workspaceId);
  return BY_CHANNEL[channel] ?? generic;
}

export function getMessagingProvider(channel: OutreachChannel): MessagingProvider {
  return BY_CHANNEL[channel] ?? generic;
}

export function listMessagingProviders(): MessagingProvider[] {
  return [smtp, gmail, resend, whatsapp, instagram, linkedin, generic];
}

export async function messagingHealth(workspaceId: string): Promise<MessagingHealth[]> {
  return Promise.all(listMessagingProviders().map((p) => p.health(workspaceId)));
}

export { gmail, resend, smtp, GmailProvider };
export { disconnectGmail, GOOGLE_SCOPES } from "./gmail";
export type { GmailConnection } from "./gmail";
export type {
  Eligibility,
  MessagingHealth,
  MessagingProvider,
  MessagingTarget,
  SendOutcome,
  SendPayload,
};
