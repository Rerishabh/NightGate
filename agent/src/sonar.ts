import type { DebtIssue, IssueSeverity } from "./types.ts";

export interface SonarConfig {
  hostUrl: string;
  organization: string;
  projectKey: string;
  token: string;
}

interface SonarApiIssue {
  key: string;
  rule: string;
  severity: IssueSeverity;
  component: string;
  line?: number;
  message: string;
}

export async function fetchOpenIssues(config: SonarConfig): Promise<DebtIssue[]> {
  const url = new URL("/api/issues/search", config.hostUrl);
  url.searchParams.set("componentKeys", config.projectKey);
  url.searchParams.set("organization", config.organization);
  url.searchParams.set("resolved", "false");
  url.searchParams.set("ps", "50");

  const auth = Buffer.from(`${config.token}:`).toString("base64");
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SonarQube API error (${response.status}): ${body}`);
  }

  const data = (await response.json()) as { issues?: SonarApiIssue[] };
  const now = new Date().toISOString();

  return (data.issues ?? []).map((item) => ({
    key: item.key,
    rule: item.rule,
    severity: item.severity,
    component: item.component,
    line: item.line,
    message: item.message,
    state: "DISCOVERED",
    attempts: 0,
    updatedAt: now,
  }));
}

export async function fetchQualityGateStatus(
  config: SonarConfig,
  branch?: string
): Promise<{ status: string; passed: boolean }> {
  const url = new URL("/api/qualitygates/project_status", config.hostUrl);
  url.searchParams.set("projectKey", config.projectKey);
  if (branch) {
    url.searchParams.set("branch", branch);
  }

  const auth = Buffer.from(`${config.token}:`).toString("base64");
  const response = await fetch(url, {
    headers: {
      Authorization: `Basic ${auth}`,
      Accept: "application/json",
    },
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`SonarQube Quality Gate error (${response.status}): ${body}`);
  }

  const data = (await response.json()) as {
    projectStatus?: { status?: string };
  };
  const status = data.projectStatus?.status ?? "UNKNOWN";
  return { status, passed: status === "OK" };
}
