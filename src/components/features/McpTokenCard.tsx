"use client";

import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { createMcpTokenAction, revokeMcpTokenAction } from "@/app/actions";
import { useToast } from "@/components/ui/Toast";
import { Badge, Button, ErrorState, InfoNote, Panel, PanelHeader } from "@/components/ui/primitives";
import type { McpTokenStatus } from "@/services/mcp-tokens";

const when = (iso: string | null) =>
  iso ? new Intl.DateTimeFormat("en-GB", { dateStyle: "medium", timeStyle: "short" }).format(new Date(iso)) : "never";

export function McpTokenCard({
  status,
  readOnly,
}: {
  status: McpTokenStatus;
  readOnly: boolean;
}) {
  const router = useRouter();
  const toast = useToast();
  const [pending, start] = useTransition();
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<{ message: string; remedy: string } | null>(null);

  const remove = "claude mcp remove lead-launch";
  // The address this page was opened at, so it is right wherever it is hosted.
  // Only read once a token exists, which is only ever in the browser.
  const add = token
    ? `claude mcp add --transport http lead-launch ${window.location.origin}/api/mcp --header "Authorization: Bearer ${token}"`
    : "";

  function generate() {
    if (status.exists && !window.confirm("The current token will stop working straight away. Generate a new one?")) return;
    setError(null);
    start(async () => {
      const res = await createMcpTokenAction();
      if (!res.ok) return setError(res.error);
      setToken(res.data.token);
      router.refresh();
    });
  }

  function revoke() {
    if (!window.confirm("Claude will lose access to this workspace until you generate a new token. Revoke it?")) return;
    setError(null);
    start(async () => {
      const res = await revokeMcpTokenAction();
      if (!res.ok) return setError(res.error);
      setToken(null);
      toast.success("Token revoked");
      router.refresh();
    });
  }

  async function copy(text: string) {
    await navigator.clipboard.writeText(text);
    toast.success("Copied");
  }

  return (
    <Panel>
      <PanelHeader
        title="Claude (MCP)"
        hint="Lets Claude work your CRM: search and update prospects, move stages, manage tasks, research leads and write drafts. It cannot send, approve, build, delete or spend: those stay with you."
        actions={
          status.exists ? <Badge tone="ok">Token active</Badge> : <Badge tone="neutral">No token</Badge>
        }
      />
      <div className="px-4 py-3.5 flex flex-col gap-3 text-sm">
        {status.exists ? (
          <p className="text-ink-3">
            Token <code className="font-mono text-ink">{status.hint}</code>, created {when(status.createdAt)}, last
            used {when(status.lastUsedAt)}.
          </p>
        ) : (
          <p className="text-ink-3">No token yet. Claude cannot reach this workspace.</p>
        )}

        {token ? (
          <div className="flex flex-col gap-2">
            <InfoNote tone="warn">
              This is the only time the token is shown. Run the two commands below in a terminal now. Anyone with it can
              read and change your CRM, so don&apos;t paste it into chats or commit it.
            </InfoNote>
            {[remove, add].map((cmd, i) => (
              <div key={i} className="flex items-start gap-2">
                <code className="flex-1 font-mono text-xs bg-surface-2 border border-line rounded-md px-2.5 py-2 break-all">
                  {cmd}
                </code>
                <Button size="sm" onClick={() => copy(cmd)}>
                  Copy
                </Button>
              </div>
            ))}
            <p className="text-ink-3 text-xs">
              The first command removes the placeholder entry if you added one earlier; it is fine if it says there is
              nothing to remove. Then restart Claude Code and ask it what&apos;s in today&apos;s lead pool.
            </p>
          </div>
        ) : null}

        {error ? <ErrorState compact title="That didn't work" message={error.message} remedy={error.remedy} /> : null}

        {readOnly ? null : (
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" loading={pending} onClick={generate}>
              {status.exists ? "Generate a new token" : "Generate token"}
            </Button>
            {status.exists ? (
              <Button variant="ghost" disabled={pending} onClick={revoke}>
                Revoke
              </Button>
            ) : null}
          </div>
        )}
      </div>
    </Panel>
  );
}
