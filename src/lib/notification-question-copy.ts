const PLACEHOLDER_QUESTION_COPY = /^(?:AskUserQuestion|Agent asks a question|Permission needed:\s*AskUserQuestion)$/iu;

export function isBareQuestionCopy(value: string | undefined): boolean {
  return PLACEHOLDER_QUESTION_COPY.test((value || "").trim());
}

/** A short question from the agent can stand on its own. Tool summaries and multiline prompts keep their detail view. */
export function directQuestion(text: string | undefined): string {
  const prompt = text?.trim() || "";
  return prompt.length <= 180 && !/[\r\n]/u.test(prompt) && /[?？]$/u.test(prompt) && !/^[\w.-]+:\s/u.test(prompt)
    ? prompt
    : "";
}

export function questionNotificationTitle(title: string | undefined, body?: string): string {
  const question = directQuestion(body) || directQuestion(title);
  if (question && (!title || isBareQuestionCopy(title) || directQuestion(title))) return question;
  return isBareQuestionCopy(title) ? "Answer a question" : title || "Answer a question";
}

export function questionNotificationBody(body: string | undefined): string {
  return isBareQuestionCopy(body) ? "" : body || "";
}
