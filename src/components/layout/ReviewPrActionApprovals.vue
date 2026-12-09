<template>
  <button
    v-if="proposals.length && minimized"
    type="button"
    class="review-pr-approvals__chip"
    title="Show the pull request / merge request actions an agent is waiting for you to approve or reject"
    @click="setAside.clear()"
  >
    {{ proposals.length }} {{ nouns.toLowerCase() }} {{ proposals.length === 1 ? "approval" : "approvals" }} waiting
  </button>
  <aside v-else-if="proposals.length" class="review-pr-approvals" :aria-label="`${nouns} approvals`">
    <article v-for="proposal in proposals" :key="proposal.proposalId" class="review-pr-approval">
      <header class="review-pr-approval__header">
        <div>
          <p class="eyebrow">{{ providerName(proposal.provider) }} · Approval required</p>
          <h2>{{ proposal.title }}</h2>
        </div>
        <span class="review-pr-approval__action">{{
          actionLabel(proposal.action, proposal.options.mergeMethod, proposal.provider)
        }}</span>
      </header>

      <p class="review-pr-approval__message">{{ proposal.message }}</p>

      <dl class="review-pr-approval__details">
        <div>
          <dt>{{ nounOf(proposal.provider, true) }}</dt>
          <dd>
            <a
              v-if="webUrl(proposal.snapshot.url)"
              :href="webUrl(proposal.snapshot.url)"
              target="_blank"
              rel="noopener noreferrer"
            >
              {{ proposal.snapshot.repository }} {{ numberOf(proposal) }} · {{ proposal.snapshot.title }}
            </a>
            <span v-else
              >{{ proposal.snapshot.repository }} {{ numberOf(proposal) }} · {{ proposal.snapshot.title }}</span
            >
          </dd>
        </div>
        <div v-if="proposal.options.reviewerLogin">
          <dt>Reviewer</dt>
          <dd>@{{ proposal.options.reviewerLogin }}</dd>
        </div>
        <div>
          <dt>State</dt>
          <dd>{{ proposal.snapshot.state }}<span v-if="proposal.snapshot.isDraft"> · Draft</span></dd>
        </div>
        <div>
          <dt>Source</dt>
          <dd>
            <code>{{ proposal.snapshot.source.repository }}:{{ proposal.snapshot.source.branch }}</code> ·
            <code>{{ proposal.snapshot.source.sha }}</code>
          </dd>
        </div>
        <div>
          <dt>Target</dt>
          <dd>
            <code>{{ proposal.snapshot.target.repository }}:{{ proposal.snapshot.target.branch }}</code> ·
            <code>{{ proposal.snapshot.target.sha }}</code>
          </dd>
        </div>
        <div>
          <dt>Checks</dt>
          <dd>
            {{ proposal.snapshot.checks.state }} · {{ proposal.snapshot.checks.successful }}/{{
              proposal.snapshot.checks.total
            }}
            passed<span v-if="proposal.snapshot.checks.failed"> · {{ proposal.snapshot.checks.failed }} failed</span
            ><span v-if="proposal.snapshot.checks.pending"> · {{ proposal.snapshot.checks.pending }} pending</span>
          </dd>
        </div>
        <div>
          <dt>Merge readiness</dt>
          <dd>
            {{ proposal.snapshot.mergeReadiness.state
            }}<span v-if="proposal.snapshot.mergeReadiness.reason">
              · {{ proposal.snapshot.mergeReadiness.reason }}</span
            >
          </dd>
        </div>
        <div>
          <dt>Review</dt>
          <dd>
            {{ proposal.snapshot.review.approvals }} approvals<span
              v-if="proposal.snapshot.review.requiredApprovals !== null"
            >
              / {{ proposal.snapshot.review.requiredApprovals }} required</span
            ><span v-if="proposal.snapshot.review.changesRequested">
              · {{ proposal.snapshot.review.changesRequested }} changes requested</span
            >
          </dd>
        </div>
      </dl>

      <ul
        v-if="proposal.snapshot.checks.items.length"
        class="review-pr-approval__checks"
        :aria-label="`${nounOf(proposal.provider, true)} checks`"
      >
        <li v-for="check in proposal.snapshot.checks.items" :key="`${check.name}:${check.state}`">
          <span>{{ check.name }}</span><span>{{ check.state }}</span>
        </li>
      </ul>

      <p v-if="errors.get(proposal.proposalId)" class="dialog__error" role="alert">
        {{ errors.get(proposal.proposalId) }}
      </p>
      <label v-if="canSaveCheckpoint?.(proposal) || checkpointChoices.has(proposal.proposalId)" class="check-label">
        <input
          type="checkbox"
          :checked="checkpointChoices.has(proposal.proposalId)"
          :disabled="isBusy(proposal.proposalId)"
          @change="setCheckpointChoice(proposal.proposalId, $event)"
        />
        Mark this revision reviewed locally after GitHub confirms the review
      </label>
      <footer class="review-pr-approval__footer">
        <span
          >Review the live {{ nounOf(proposal.provider) }} before deciding. A changed proposal requires a new
          approval.</span
        >
        <div>
          <button
            class="button button--ghost"
            type="button"
            title="Hide this panel without deciding. The agent keeps waiting until you approve, reject or it expires."
            @click="setAllAside"
          >
            Later
          </button>
          <button
            class="button button--ghost"
            type="button"
            :disabled="isBusy(proposal.proposalId)"
            @click="decide(proposal, false)"
          >
            Reject
          </button>
          <button
            class="button"
            :class="{ 'button--danger': isDangerous(proposal.action) }"
            type="button"
            :disabled="isBusy(proposal.proposalId)"
            @click="decide(proposal, true)"
          >
            {{ isBusy(proposal.proposalId) ? "Checking…" : "Approve and run" }}
          </button>
        </div>
      </footer>
    </article>
  </aside>
</template>

<script setup lang="ts">
import { computed, reactive } from "vue";
import type { ReviewPrActionProposal, ReviewPrAction } from "../../../electron/shared/review-pr-actions.js";
import { reviewProviderInfo } from "../../../electron/shared/review-providers.js";
import { userFacingMessage } from "../../lib/error-message.js";
import { readableGitHubFailure } from "../../lib/github-failure.js";

const props = defineProps<{
  proposals: ReviewPrActionProposal[];
  isBusy: (proposalId: string) => boolean;
  approve: (proposal: ReviewPrActionProposal, saveCheckpoint?: boolean) => Promise<void>;
  canSaveCheckpoint?: (proposal: ReviewPrActionProposal) => boolean;
  reject: (proposal: ReviewPrActionProposal) => Promise<void>;
}>();

const errors = reactive(new Map<string, string>());
const checkpointChoices = reactive(new Set<string>());
function setCheckpointChoice(proposalId: string, event: Event) {
  if ((event.target as HTMLInputElement).checked) checkpointChoices.add(proposalId);
  else checkpointChoices.delete(proposalId);
}

// Set aside per proposal, so a proposal that arrives later opens the panel again instead of waiting unseen.
const setAside = reactive(new Set<string>());
const minimized = computed(() => props.proposals.every((proposal) => setAside.has(proposal.proposalId)));

function setAllAside(): void {
  for (const proposal of props.proposals) setAside.add(proposal.proposalId);
}

// Names and nouns come from the registry (a provider it does not know shows its raw id, never Azure DevOps).
function providerName(provider: ReviewPrActionProposal["provider"]): string {
  return reviewProviderInfo(provider)?.label ?? String(provider);
}

/** "pull request" / "merge request"; capitalised for a heading. */
function nounOf(provider: ReviewPrActionProposal["provider"], capitalise = false): string {
  const noun = reviewProviderInfo(provider)?.prNoun ?? "change request";
  return capitalise ? noun.charAt(0).toUpperCase() + noun.slice(1) : noun;
}

const nouns = computed(() => {
  const set = [...new Set(props.proposals.map((proposal) => nounOf(proposal.provider, true)))];
  return set.length === 1 ? set[0] : "Pull / merge request";
});

function numberOf(proposal: ReviewPrActionProposal): string {
  return `${reviewProviderInfo(proposal.provider)?.prIdPrefix ?? ""}${proposal.snapshot.number}`;
}

function actionLabel(
  action: ReviewPrAction,
  method: string | undefined,
  provider: ReviewPrActionProposal["provider"],
): string {
  const noun = nounOf(provider);
  const labels = new Map<ReviewPrAction, string>([
    ["approve", "Approve"],
    ["complete", `Complete ${noun}`],
    ["enable_auto_complete", "Enable auto-complete"],
    ["disable_auto_complete", "Disable auto-complete"],
    ["merge", `Merge ${noun}`],
    ["request_review", "Request GitHub review"],
    ["rerequest_review", "Request another GitHub review"],
    ["enqueue_merge", "Add to GitHub merge queue"],
    ["enable_auto_merge", "Enable auto-merge"],
    ["disable_auto_merge", "Disable auto-merge"],
    ["set_draft", "Mark as draft"],
    ["set_ready", "Mark ready for review"],
    ["abandon", `Abandon ${noun}`],
    ["reactivate", `Reactivate ${noun}`],
    ["close", `Close ${noun}`],
    ["reopen", `Reopen ${noun}`],
  ]);
  return `${labels.get(action) || action}${method ? ` · ${method}` : ""}`;
}

function isDangerous(action: ReviewPrAction): boolean {
  return ["complete", "merge", "enqueue_merge", "abandon", "close", "reactivate"].includes(action);
}

function webUrl(value?: string): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.href : undefined;
  } catch {
    return undefined;
  }
}

async function decide(proposal: ReviewPrActionProposal, approved: boolean): Promise<void> {
  errors.delete(proposal.proposalId);
  try {
    if (approved && checkpointChoices.has(proposal.proposalId)) await props.approve(proposal, true);
    else await (approved ? props.approve(proposal) : props.reject(proposal));
    checkpointChoices.delete(proposal.proposalId);
  } catch (error) {
    errors.set(proposal.proposalId, readableGitHubFailure(userFacingMessage(error, "The decision could not be sent.")));
  }
}
</script>

<style scoped>
.review-pr-approvals {
  position: fixed;
  z-index: 1200;
  right: 18px;
  bottom: 18px;
  display: grid;
  gap: 12px;
  width: min(620px, calc(100vw - 36px));
  max-height: min(82vh, 900px);
  overflow-y: auto;
}

.review-pr-approvals__chip {
  position: fixed;
  z-index: 1200;
  right: 18px;
  bottom: 18px;
  padding: 8px 14px;
  border: 1px solid color-mix(in srgb, var(--accent) 55%, transparent);
  border-radius: 999px;
  background: var(--panel, #202329);
  color: var(--text);
  font: inherit;
  font-size: 12px;
  font-weight: 600;
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.35);
  cursor: pointer;
}

.review-pr-approval {
  padding: 18px;
  border: 1px solid var(--border, rgba(255, 255, 255, 0.18));
  border-radius: 12px;
  background: var(--panel, #202329);
  box-shadow: 0 12px 40px rgba(0, 0, 0, 0.48);
}

.review-pr-approval__header,
.review-pr-approval__footer,
.review-pr-approval__footer > div {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
}

.review-pr-approval h2 {
  margin: 4px 0 0;
  font-size: 16px;
}
.review-pr-approval__action {
  font-size: 12px;
  font-weight: 700;
}
.review-pr-approval__message {
  margin: 8px 0 0;
  white-space: pre-wrap;
  line-height: 1.45;
  font-size: 13px;
}
.review-pr-approval__details a {
  color: var(--accent);
  text-decoration: none;
}
.review-pr-approval__details a:hover {
  text-decoration: underline;
}
.review-pr-approval .check-label {
  font-size: 12px;
}
.review-pr-approval__details {
  display: grid;
  gap: 7px;
  margin: 14px 0;
  font-size: 12px;
}
.review-pr-approval__details > div {
  display: grid;
  grid-template-columns: 82px minmax(0, 1fr);
  gap: 8px;
}
.review-pr-approval__details dt {
  color: var(--text-muted, #a3a7af);
}
.review-pr-approval__details dd {
  margin: 0;
  overflow-wrap: anywhere;
}
.review-pr-approval code {
  overflow-wrap: anywhere;
}
.review-pr-approval__checks {
  display: grid;
  gap: 4px;
  max-height: 110px;
  overflow: auto;
  padding: 0;
  list-style: none;
  font-size: 12px;
}
.review-pr-approval__checks li {
  display: flex;
  justify-content: space-between;
  gap: 10px;
}
.review-pr-approval__footer {
  align-items: flex-end;
  margin-top: 16px;
}
.review-pr-approval__footer > span {
  max-width: 270px;
  color: var(--text-muted, #a3a7af);
  font-size: 11px;
}

@media (max-width: 620px) {
  .review-pr-approvals {
    right: 10px;
    bottom: 10px;
    width: calc(100vw - 20px);
    max-height: 88vh;
  }
  .review-pr-approval {
    padding: 14px;
  }
  .review-pr-approval__footer {
    align-items: stretch;
    flex-direction: column;
  }
  .review-pr-approval__footer > span {
    max-width: none;
  }
  /* Title over the action, not two cramped columns; the buttons share one row
     at the same height. */
  .review-pr-approval__header {
    flex-direction: column;
    align-items: flex-start;
    gap: 4px;
  }
  .review-pr-approval__footer .button {
    flex: 1 1 auto;
    min-height: 34px;
    white-space: nowrap;
  }
}

/* Landscape phone: the card uses the whole height and its decision buttons
   stay on screen while the details scroll. */
@media (max-height: 500px) {
  .review-pr-approvals {
    bottom: 8px;
    max-height: calc(100dvh - 16px);
  }
  .review-pr-approval {
    padding: 12px 14px 0;
  }
  .review-pr-approval__details {
    margin: 10px 0;
  }
  .review-pr-approval__footer {
    position: sticky;
    bottom: 0;
    margin-top: 8px;
    padding: 8px 0 12px;
    border-top: 1px solid var(--border, rgba(255, 255, 255, 0.18));
    background: var(--panel, #202329);
  }
  .review-pr-approval__footer .button {
    min-height: 34px;
  }
}
</style>
