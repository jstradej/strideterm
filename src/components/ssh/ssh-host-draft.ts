import type { SshHost as BaseSshHost } from "../../../electron/shared/types/ssh.js";

export type SshHostForm = Omit<
  BaseSshHost,
  "id" | "createdAt" | "updatedAt" | "lastConnectedAt" | "port" | "auth" | "advanced"
> & {
  id?: string;
  name?: string;
  label?: string;
  tags?: string[];
  hostKeyPolicy?: string;
  advanced: Omit<NonNullable<BaseSshHost["advanced"]>, "keepaliveIntervalMs" | "wsl"> & {
    keepaliveIntervalMs?: number | null;
    launchVia?: string;
    portOverride?: boolean;
    command?: string;
    agentForward?: boolean;
    sshPath?: string;
    wsl: { distro?: string | null; user?: string | null; exec?: string };
  };
  auth: { methods: string[]; keyRef?: string; certRef?: string; agent?: string; [key: string]: unknown };
  createdAt?: string;
  updatedAt?: string;
  lastConnectedAt?: string | null;
  port?: number;
  [key: string]: unknown;
};

export function createSshHostDraft(host?: BaseSshHost | SshHostForm | null) {
  const form: SshHostForm = host
    ? JSON.parse(JSON.stringify(host))
    : {
        host: "",
        name: "",
        username: "",
        port: undefined,
        jump: [],
        tags: [],
        auth: { methods: ["agent"], keyRef: "", certRef: "" },
        advanced: { launchVia: "default", command: "", agentForward: false, wsl: {} },
      };
  form.name ||= String(form.label || "");
  form.auth ||= { methods: ["agent"], agent: "auto" };
  form.advanced ||= { launchVia: "default", command: "", agentForward: false, wsl: {} };
  form.advanced.wsl ||= {};
  if (form.advanced.launchVia === undefined) form.advanced.launchVia = "ssh2";

  return {
    form,
    initialDraft: JSON.stringify(form),
    nameWasEdited: Boolean(form.id),
    agentWasEdited: false,
    portWasEdited: false,
    keepaliveWasEdited: false,
  };
}
