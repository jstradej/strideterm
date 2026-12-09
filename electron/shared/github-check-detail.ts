export interface GitHubCheckAnnotation {
  path: string;
  startLine: number;
  endLine: number;
  level: "notice" | "warning" | "failure";
  message: string;
}

export interface GitHubAttemptJobs {
  attempt: number;
  url?: string;
  sha?: string;
  outcome?: string;
  jobs: Array<{
    id: number;
    name: string;
    status: string;
    conclusion: string | null;
    unmatched?: true;
    supersededByAttempt?: number;
  }>;
  partial: boolean;
}

export interface GitHubAttemptChange {
  name: string;
  previous: string;
  current: string;
}

interface GitHubAttemptObservation {
  attempt: number;
  jobId: number;
  outcome: string;
}

interface GitHubJobComparison {
  runId: number;
  previous: GitHubAttemptObservation;
  current: GitHubAttemptObservation;
}

export interface GitHubCheckAnnotationPage {
  page: number;
  total: number;
}

export interface GitHubCheckDetail {
  output: { title?: string; summary?: string; text?: string; source: string };
  annotations?: {
    items: GitHubCheckAnnotation[];
    total: number;
    state: "complete" | "partial" | "unavailable";
    nextPage?: number;
  };
  job: {
    id: number;
    runId: number;
    attempt: number;
    sha: string;
    name: string;
    status: string;
    conclusion: string | null;
    event: string;
    steps: Array<{
      number: number;
      name: string;
      status: string;
      conclusion: string | null;
      started_at?: string | null;
      completed_at?: string | null;
    }>;
  } | null;
  comparison?:
    | {
        state: "available";
        current: GitHubAttemptJobs;
        previous: GitHubAttemptJobs;
        selectedJob?: GitHubJobComparison;
        jobChanges?: GitHubAttemptChange[];
        selectedJobStepChanges?: GitHubAttemptChange[];
        unmatchedSelectedJobSteps?: Array<{ attempt: number; number: number; name: string; outcome: string }>;
      }
    | { state: "unavailable" };
  log: { text: string; truncated: boolean; capped: boolean } | null;
}

export interface GitHubCheckAgentContext {
  name: string;
  url?: string;
  jobComparison?: GitHubJobComparison;
  logExcerpt?: { jobId: number; runId: number; attempt: number; text: string; truncated: boolean };
}
export const gitHubCheckRerunUnconfirmed =
  "GitHub did not confirm the rerun. Open the check on GitHub to verify its status before trying again.";
