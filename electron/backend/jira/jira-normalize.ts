import { createHash } from "node:crypto";
import type { JiraWriteReconcileActor, JiraAttachment } from "./jira-manager-support.js";

/** Jira's own explanation of a refusal, flattened to a short message plus the names of the fields it objected to. */
export function jiraErrorDetail(bodyText: string): {
  message: string;
  raw: string;
  fields: string[];
  messageCount: number;
} {
  let raw = bodyText;
  const messages: string[] = [];
  const fields: string[] = [];
  try {
    const body = JSON.parse(bodyText) as {
      errorMessages?: unknown;
      errors?: Record<string, unknown>;
      message?: unknown;
    };
    for (const value of Array.isArray(body.errorMessages) ? body.errorMessages : [])
      if (typeof value === "string") messages.push(value);
    if (typeof body.message === "string") messages.push(body.message);
    for (const [field, value] of Object.entries(body.errors && typeof body.errors === "object" ? body.errors : {})) {
      if (typeof value !== "string") continue;
      fields.push(field.slice(0, 64));
      messages.push(`${field.slice(0, 64)}: ${value}`);
    }
    raw = messages.join(" ");
  } catch {
    // Jira may return a plain-text or HTML error body; that is never shown.
    return { message: "", raw: raw.replace(/<[^>]*>/g, " "), fields, messageCount: 0 };
  }
  const clean = messages
    .map((message) =>
      message
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .filter(Boolean);
  const joined = clean.join("; ").slice(0, 300);
  return { message: joined, raw, fields, messageCount: clean.length };
}

export function jiraWriteTextFingerprint(value: string): string {
  return createHash("sha256").update(String(value).replace(/\r\n/g, "\n").trim(), "utf8").digest("hex");
}

export function sameJiraAuthor(raw: unknown, actor: JiraWriteReconcileActor): boolean {
  if (!raw || typeof raw !== "object") return false;
  const author = raw as Record<string, unknown>;
  return actor.kind === "cloud"
    ? String(author.accountId || "") === actor.accountId
    : String(author.name || author.key || "") === actor.name;
}

export function hashWriteText(value: string): string {
  return jiraWriteTextFingerprint(value.replace(/\n+$/, ""));
}

const MAX_RENDERED_HTML_CHARS = 200_000;

export function boundedRenderedHtml(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() && value.length <= MAX_RENDERED_HTML_CHARS ? value : undefined;
}

export function normalizeAttachments(value: unknown): JiraAttachment[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 100).flatMap((item: Record<string, unknown>) => {
    const id = String(item?.id || "");
    const fileName = String(item?.filename || "");
    const sizeBytes = Number(item?.size);
    if (!/^\d{1,32}$/.test(id) || !fileName || !Number.isSafeInteger(sizeBytes) || sizeBytes < 0) return [];
    const mediaType = String(item?.mimeType || "application/octet-stream");
    return [
      {
        id,
        fileName: fileName.replace(/[\\/\0-\x1f]/g, "_").slice(0, 128) || `attachment-${id}`,
        mediaType: /^[a-z0-9][a-z0-9.+-]{0,63}\/[a-z0-9][a-z0-9.+-]{0,63}$/i.test(mediaType)
          ? mediaType
          : "application/octet-stream",
        sizeBytes: Math.min(sizeBytes, Number.MAX_SAFE_INTEGER),
      },
    ];
  });
}

function decodeJiraHtmlEntities(text: string): string {
  const named: Record<string, string> = {
    amp: "&",
    apos: "'",
    gt: ">",
    lt: "<",
    nbsp: " ",
    quot: '"',
  };
  return text.replace(/&(#(?:x[\da-f]{1,6}|\d{1,7})|[a-z][a-z\d]{1,31});/gi, (entity, code: string) => {
    if (code[0] !== "#") return named[code.toLowerCase()] ?? entity;
    const hex = code[1]?.toLowerCase() === "x";
    const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
    if (!Number.isInteger(point) || point < 0 || point > 0x10ffff || (point >= 0xd800 && point <= 0xdfff))
      return "\uFFFD";
    return String.fromCodePoint(point);
  });
}

/** As in Jira, an emphasis mark counts only at a word edge: `snake_case_name` and `a+b+c` keep their characters. */
function stripWikiEmphasis(text: string): string {
  return text
    .replace(/(?<![\p{L}\p{N}])\*([^*\n]+)\*(?![\p{L}\p{N}])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}])_([^_\n]+)_(?![\p{L}\p{N}])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}])\+([^+\n]+)\+(?![\p{L}\p{N}])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}])\^([^^\n]+)\^(?![\p{L}\p{N}])/gu, "$1")
    .replace(/(?<![\p{L}\p{N}])~([^~\n]+)~(?![\p{L}\p{N}])/gu, "$1");
}

export function safeJiraText(
  value: unknown,
  depth = 0,
  budget = { remaining: 32_000, codeBodies: [] as string[] },
): string {
  if (depth > 20 || budget.remaining <= 0 || value == null) return "";
  const clean = (text: string) =>
    text
      // Jira wiki macros are presentation wrappers, not user-facing prose. Code
      // bodies are protected separately by formatText so prose cleanup cannot alter them.
      .replace(/\{panel:[^}]*\}|\{panel\}/gi, (macro) => {
        const attributes = macro.toLowerCase().startsWith("{panel:") ? macro.slice(7, -1) : "";
        const title = attributes
          .split("|")
          .find((attribute) => /^\s*title=/i.test(attribute))
          ?.replace(/^\s*title=/i, "")
          .trim();
        return title ? `\n${title}\n` : "\n";
      })
      .replace(/\{\/?panel\}/gi, "\n")
      .replace(/\{quote:[^}]*\}|\{quote\}/gi, "\n")
      .replace(/\{\/?quote\}/gi, "\n")
      .replace(/\[~([A-Za-z0-9._@-]{1,128})\]/g, "@$1")
      .replace(/\{anchor:[^}]*\}/gi, "")
      // Preserve structure from Jira's HTML-rendered descriptions before removing
      // tags. The result remains plain text for safely escaped frontend rendering.
      .replace(/<br\s*\/?\s*>/gi, "\n")
      .replace(/<\/?(?:p|div|h[1-6]|blockquote|pre|table|tr)\b[^>]*>/gi, "\n")
      .replace(/<li\b[^>]*>/gi, "- ")
      .replace(/<\/li\s*>/gi, "\n")
      .replace(
        /<a\b[^>]*href\s*=\s*(["'])(https?:\/\/[^"']+)\1[^>]*>([\s\S]*?)<\/a\s*>/gi,
        (_match, _quote, href, label) =>
          String(label).replace(/<[^>]*>/g, "") === href ? href : `${String(label).replace(/<[^>]*>/g, "")} (${href})`,
      )
      .replace(/<[^>]*>/g, "")
      .replace(/\{color\}/gi, "")
      .replace(/\{color:[^}]*\}/gi, "")
      .replace(/\{\{/g, "")
      .replace(/\}\}/g, "")
      .replace(/^\*+\s+/gm, "- ")
      .replace(/^\++\s+/gm, "- ")
      .replace(/^(#+)\s+/gm, (_match, marks: string) => `${"  ".repeat(marks.length - 1)}${marks.length}. `)
      .split(/(https?:\/\/[^\s<>"]+)/)
      .map((part, index) => (index % 2 ? part : stripWikiEmphasis(part)))
      .join("")
      .replace(/[{}]/g, "")
      .replace(/\?\?/g, "")
      .replace(/\[([^\]|]+)\|[^\]]+\]/g, "$1")
      .replace(/^h[1-6]\.\s*/gm, "")
      .replace(/^\*\s+/gm, "- ")
      .replace(/\r/g, "")
      .replace(/&nbsp;/gi, " ");
  const normalizeWhitespace = (text: string) =>
    decodeJiraHtmlEntities(text)
      .replace(/(^|\n)-[ \t]*\n+/g, "$1- ")
      .replace(/[\t\f\v ]+\n/g, "\n")
      .replace(/\n[\t\f\v ]+/g, "\n")
      .replace(/\n{3,}/g, "\n\n");
  const formatText = (text: string) => {
    const lower = text.toLowerCase();
    let protectedText = "";
    let scanAt = 0;
    let copiedThrough = 0;
    let opening: { name: "code" | "noformat"; start: number; bodyStart: number } | undefined;
    while (scanAt < text.length) {
      if (text[scanAt] !== "{") {
        scanAt++;
        continue;
      }
      let name: "code" | "noformat" | undefined;
      let tokenEnd = scanAt;
      let isClosingForm = false;
      if (lower.startsWith("{noformat}", scanAt)) {
        name = "noformat";
        tokenEnd += 10;
        isClosingForm = true;
      } else if (lower.startsWith("{code}", scanAt)) {
        name = "code";
        tokenEnd += 6;
        isClosingForm = true;
      } else if (lower.startsWith("{code:", scanAt)) {
        name = "code";
        while (tokenEnd < text.length && text[tokenEnd] !== "}") tokenEnd++;
        if (tokenEnd < text.length) tokenEnd++;
        else break;
      }
      if (!name) {
        scanAt++;
        continue;
      }
      if (opening?.name === name && isClosingForm) {
        const index = budget.codeBodies.push(text.slice(opening.bodyStart, scanAt)) - 1;
        protectedText += `${text.slice(copiedThrough, opening.start)}\n\uE000JIRACODE${index}\uE001\n`;
        copiedThrough = tokenEnd;
        opening = undefined;
      } else if (!opening) {
        opening = { name, start: scanAt, bodyStart: tokenEnd };
      }
      scanAt = tokenEnd;
    }
    protectedText += text.slice(copiedThrough);
    return normalizeWhitespace(clean(protectedText));
  };
  const clip = (text: string) => {
    const codePattern = /\uE000JIRACODE(\d+)\uE001/g;
    let result = "";
    let cursor = 0;
    for (const match of text.matchAll(codePattern)) {
      const index = match.index ?? 0;
      const plain = text.slice(cursor, index);
      const accepted = plain.slice(0, budget.remaining);
      result += accepted;
      budget.remaining -= accepted.length;
      if (budget.remaining <= 0) break;
      const codeIndex = Number(match[1]);
      const body = budget.codeBodies[codeIndex] ?? "";
      const acceptedCode = body.slice(0, budget.remaining);
      budget.codeBodies[codeIndex] = acceptedCode;
      budget.remaining -= acceptedCode.length;
      result += match[0];
      cursor = index + match[0].length;
    }
    if (budget.remaining > 0) {
      const tail = text.slice(cursor);
      const accepted = tail.slice(0, budget.remaining);
      result += accepted;
      budget.remaining -= accepted.length;
    }
    return result;
  };
  const finish = (text: string) =>
    depth === 0
      ? text.replace(
          /\uE000JIRACODE(\d+)\uE001/g,
          (_match, rawIndex: string) => budget.codeBodies[Number(rawIndex)] ?? "",
        )
      : text;
  if (typeof value === "string") {
    const text = formatText(value);
    return finish(clip(depth === 0 ? text.trim() : text));
  }
  if (Array.isArray(value)) {
    const pieces: string[] = [];
    for (const item of value) {
      if (budget.remaining <= 0) break;
      const piece = safeJiraText(item, depth + 1, budget);
      if (piece) pieces.push(piece);
    }
    return finish(pieces.join(""));
  }
  if (typeof value !== "object") return "";
  const object = value as Record<string, unknown>;
  if (object.type === "codeBlock" && Array.isArray(object.content)) {
    let codeBudget = budget.remaining;
    const readCode = (node: unknown, nesting: number): string => {
      if (nesting > 20 || codeBudget <= 0 || node == null) return "";
      if (typeof node === "string") {
        const part = node.slice(0, codeBudget);
        codeBudget -= part.length;
        return part;
      }
      if (Array.isArray(node)) {
        const pieces: string[] = [];
        for (const child of node) {
          if (codeBudget <= 0) break;
          pieces.push(readCode(child, nesting + 1));
        }
        return pieces.join("");
      }
      if (typeof node !== "object") return "";
      const child = node as Record<string, unknown>;
      if (typeof child.text === "string" || typeof child.value === "string")
        return readCode(String(child.text ?? child.value), nesting + 1);
      if (child.type === "hardBreak") return readCode("\n", nesting + 1);
      return Array.isArray(child.content) ? readCode(child.content, nesting + 1) : "";
    };
    const code = readCode(object.content, depth + 1);
    const index = budget.codeBodies.push(code) - 1;
    const token = `\uE000JIRACODE${index}\uE001`;
    let result = clip(token);
    if (depth !== 0 && budget.remaining > 0) {
      budget.remaining -= 1;
      result += "\n";
    }
    return finish(depth === 0 ? result.trim() : result);
  }
  if (typeof object.text === "string" || typeof object.value === "string") {
    const text = formatText(String(object.text ?? object.value));
    return finish(clip(depth === 0 ? text.trim() : text));
  }
  if (Array.isArray(object.content)) {
    const text = safeJiraText(object.content, depth + 1, budget);
    const sep = object.type === "paragraph" || object.type === "heading" || object.type === "listItem" ? "\n" : "";
    if (!sep || budget.remaining <= 0) return finish(depth === 0 ? text.trim() : text);
    budget.remaining -= 1;
    const result = `${text}\n`;
    return finish(depth === 0 ? result.trim() : result);
  }
  return "";
}
