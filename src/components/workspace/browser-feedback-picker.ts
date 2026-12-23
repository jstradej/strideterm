export interface BrowserFeedbackSelection {
  selector: string;
  html: string;
  rect: { x: number; y: number; width: number; height: number };
}

/** Remove control characters and line breaks before page supplied text enters a prompt. */
export function sanitizeFeedbackText(value: string, maxLength = 500): string {
  return value
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/** Executed in the guest webview. A click is cancelled before the page can navigate or submit. */
export function browserPickerScript(): Promise<BrowserFeedbackSelection | null> {
  return new Promise((resolve) => {
    const w = window as Window & { __stridetermPickerCleanup?: () => void };
    w.__stridetermPickerCleanup?.();
    const overlay = document.createElement("div");
    overlay.setAttribute("data-strideterm-feedback-overlay", "");
    overlay.style.cssText =
      "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #6d8cff;background:rgba(109,140,255,.12);box-sizing:border-box;left:0;top:0;width:0;height:0";
    document.documentElement.appendChild(overlay);
    const candidate = (target: EventTarget | null) => {
      const el = target instanceof Element ? target : null;
      const selected = el?.closest("body *") ?? null;
      if (
        !selected ||
        selected.matches("input,textarea,select,option,[contenteditable=true],form") ||
        selected.closest("form,[contenteditable],iframe,object,embed,script,style,template")
      )
        return null;
      if (selected.querySelector("input,textarea,select,form,[contenteditable],iframe,object,embed")) return null;
      return selected;
    };
    const selectorFor = (el: Element) => {
      const parts: string[] = [];
      let node: Element | null = el;
      while (node && node !== document.documentElement && parts.length < 5) {
        let part = node.tagName.toLowerCase();
        if (node.id && !/secret|token|key|auth|session|password/i.test(node.id) && /^[\w-]{1,80}$/.test(node.id)) {
          part += `#${CSS.escape(node.id)}`;
          parts.unshift(part);
          break;
        }
        const classes = Array.from(node.classList)
          .filter((x) => /^[\w-]{1,40}$/.test(x))
          .slice(0, 2);
        if (classes.length) part += classes.map((x) => `.${CSS.escape(x)}`).join("");
        if (
          node.parentElement &&
          (!classes.length || node.parentElement.querySelectorAll(":scope > " + part).length > 1)
        )
          part += `:nth-of-type(${
            Array.from(node.parentElement.children)
              .filter((x) => x.tagName === node!.tagName)
              .indexOf(node) + 1
          })`;
        parts.unshift(part);
        node = node.parentElement;
      }
      return parts.join(" > ");
    };
    const safeHtml = (el: Element) => {
      const clone = el.cloneNode(true) as Element;
      clone
        .querySelectorAll(
          "script,style,template,form,input,textarea,select,option,[contenteditable],iframe,object,embed,[hidden],[aria-hidden=true]",
        )
        .forEach((n) => n.remove());
      const comments = document.createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
      const hidden: Node[] = [];
      for (let node = comments.nextNode(); node; node = comments.nextNode()) hidden.push(node);
      for (const comment of hidden) comment.parentNode?.removeChild(comment);
      const walker = document.createTreeWalker(clone, NodeFilter.SHOW_TEXT);
      for (let text = walker.nextNode(); text; text = walker.nextNode()) {
        text.nodeValue = (text.nodeValue ?? "")
          .replace(/\b(?:bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, "[redacted]")
          .replace(/\b(?:sk|ghp|github_pat|AKIA)[-_A-Za-z0-9]{12,}\b/g, "[redacted]")
          .replace(/\b(token|secret|password|api[_ -]?key)\s*[:=]\s*[^\s<]{4,}/gi, "$1=[redacted]");
      }
      const all = [clone, ...Array.from(clone.querySelectorAll("*"))];
      for (const n of all) {
        for (const a of Array.from(n.attributes)) {
          const name = a.name.toLowerCase();
          if (!(
            name === "id" ||
            name === "class" ||
            name === "role" ||
            name === "title" ||
            name === "aria-label" ||
            name === "type"
          ))
            n.removeAttribute(a.name);
          else if (/token|secret|password|auth|session|key/i.test(a.value)) n.removeAttribute(a.name);
        }
      }
      return clone.outerHTML.slice(0, 1800);
    };
    const cleanup = () => {
      overlay.remove();
      document.removeEventListener("mousemove", move, true);
      document.removeEventListener("click", click, true);
      document.removeEventListener("keydown", key, true);
      delete w.__stridetermPickerCleanup;
    };
    const move = (event: MouseEvent) => {
      const el = candidate(event.target);
      overlay.hidden = !el;
      if (!el || el === overlay) return;
      const r = el.getBoundingClientRect();
      overlay.style.left = `${r.left}px`;
      overlay.style.top = `${r.top}px`;
      overlay.style.width = `${Math.max(1, r.width)}px`;
      overlay.style.height = `${Math.max(1, r.height)}px`;
    };
    const click = (event: MouseEvent) => {
      const el = candidate(event.target);
      event.preventDefault();
      event.stopImmediatePropagation();
      event.stopPropagation();
      if (!el || el === overlay) return;
      const r = el.getBoundingClientRect();
      const x = Math.max(0, Math.floor(r.left));
      const y = Math.max(0, Math.floor(r.top));
      const rect = {
        x,
        y,
        width: Math.max(1, Math.min(innerWidth, Math.ceil(r.right)) - x),
        height: Math.max(1, Math.min(innerHeight, Math.ceil(r.bottom)) - y),
      };
      cleanup();
      resolve({ selector: selectorFor(el), html: safeHtml(el), rect });
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopImmediatePropagation();
        cleanup();
        resolve(null);
      }
    };
    document.addEventListener("mousemove", move, true);
    document.addEventListener("click", click, true);
    document.addEventListener("keydown", key, true);
    w.__stridetermPickerCleanup = () => {
      cleanup();
      resolve(null);
    };
  });
}

export function pickerScriptSource(): string {
  return `(${browserPickerScript.toString()})()`;
}
