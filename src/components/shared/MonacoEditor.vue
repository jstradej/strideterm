<template>
  <div
    ref="container"
    class="monaco-editor-container"
    :data-editable="!readOnly || undefined"
    @focus-editor="editor?.focus()"
  />
</template>

<script setup lang="ts">
import { ref, onMounted, onBeforeUnmount, watch } from "vue";
import "../../app/monaco-setup.js";
import * as monaco from "monaco-editor";
import { onAppThemeChange } from "../../app/app-theme.js";
import { monacoThemeName } from "../../app/monaco-theme.js";

type EditorPosition = { line: number; column?: number; endLine?: number };

interface Props {
  modelValue?: string;
  language?: string;
  readOnly?: boolean;
  columnSelection?: boolean;
  autoFocus?: boolean;
  focusOnReveal?: boolean;
  revealPosition?: EditorPosition | null;
  copyLineLink?: (firstLine: number, lastLine: number) => Promise<void>;
}

const props = withDefaults(defineProps<Props>(), {
  modelValue: "",
  language: "markdown",
  readOnly: false,
  columnSelection: false,
  autoFocus: false,
  focusOnReveal: true,
  revealPosition: null,
});

const emit = defineEmits<{
  "update:modelValue": [value: string];
  save: [];
  ready: [];
  revealed: [];
  "position-change": [position: { line: number; column: number }];
}>();

const container = ref<HTMLDivElement | null>(null);
let editor: monaco.editor.IStandaloneCodeEditor | null = null;
let resizeObserver: ResizeObserver | null = null;
let stopThemeSync: (() => void) | null = null;

onMounted(() => {
  if (!container.value) return;

  editor = monaco.editor.create(container.value, {
    value: props.modelValue,
    language: props.language,
    theme: monacoThemeName(),
    readOnly: props.readOnly,
    columnSelection: props.columnSelection,
    minimap: { enabled: false },
    lineNumbers: "on",
    scrollBeyondLastLine: false,
    wordWrap: "on",
    wrappingIndent: "indent",
    fontSize: 13,
    fontFamily: '"Cascadia Code", "Fira Code", "JetBrains Mono", monospace',
    tabSize: 2,
    automaticLayout: false,
    padding: { top: 8 },
    renderLineHighlight: "gutter",
    overviewRulerLanes: 0,
    hideCursorInOverviewRuler: true,
    scrollbar: {
      verticalScrollbarSize: 8,
      horizontalScrollbarSize: 8,
    },
  });
  stopThemeSync = onAppThemeChange(() => monaco.editor.setTheme(monacoThemeName()));
  editor.onDidChangeCursorPosition(({ position }) => {
    emit("position-change", { line: position.lineNumber, column: position.column });
  });

  if (props.autoFocus) editor.focus();
  emit("ready");
  if (props.revealPosition) applyEditorPosition(props.revealPosition);

  // Observe the *parent* of the container (.td__editor-wrap or similar) and
  // force the container + Monaco to that size. Monaco's built-in
  // automaticLayout observes the container itself, which can get stuck at
  // min-height when wrapped in ambiguous flex/grid chains. Driving from the
  // parent's size avoids the chicken-and-egg between container height and
  // Monaco's measured viewport.
  const parent = container.value.parentElement;
  if (parent) {
    const applySize = () => {
      const rect = parent.getBoundingClientRect();
      const w = Math.floor(rect.width);
      const h = Math.floor(rect.height);
      if (w > 0 && h > 0) {
        container.value!.style.width = `${w}px`;
        container.value!.style.height = `${h}px`;
        editor?.layout({ width: w, height: h });
        // The soft keyboard can remove most of the visible lines without
        // moving the cursor. Keep the insertion point in the resized editor.
        if (editor?.hasTextFocus() && document.documentElement.classList.contains("mobile-keyboard-open")) {
          const position = editor.getPosition();
          if (position) editor.revealPosition(position, monaco.editor.ScrollType.Immediate);
        }
      }
    };
    resizeObserver = new ResizeObserver(applySize);
    resizeObserver.observe(parent);
    applySize();
  }

  // Emit changes
  editor.onDidChangeModelContent(() => {
    emit("update:modelValue", editor!.getValue());
  });
  if (props.copyLineLink) {
    editor.addAction({
      id: "strideterm.copyLineLink",
      label: "Copy relative path with line numbers",
      contextMenuGroupId: "9_cutcopypaste",
      contextMenuOrder: 2.5,
      run: (source) => {
        const selection = source.getSelection();
        if (!selection) return;
        const { startLineNumber, endLineNumber, endColumn } = selection;
        // A whole-line selection ends at column one of the following line.
        const last = endColumn === 1 && endLineNumber > startLineNumber ? endLineNumber - 1 : endLineNumber;
        return props.copyLineLink?.(startLineNumber, last);
      },
    });
  }

  // Ctrl+S to save
  editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
    emit("save");
  });
});

function applyEditorPosition(position: EditorPosition) {
  if (!editor) return;
  const line = Math.max(1, Math.min(editor.getModel()?.getLineCount() || 1, Math.floor(position.line)));
  const column = Math.max(1, Math.floor(position.column || 1));
  editor.revealPositionInCenter({ lineNumber: line, column });
  const model = editor.getModel();
  if (model && position.endLine !== undefined) {
    const last = Math.max(line, Math.min(model.getLineCount(), Math.floor(position.endLine)));
    // Keep the active end at the first line so long ranges open at their start.
    editor.setSelection(new monaco.Selection(last, model.getLineMaxColumn(last), line, 1));
  } else {
    editor.setPosition({ lineNumber: line, column });
  }
  if (props.focusOnReveal) editor.focus();
  emit("revealed");
}

watch(
  () => props.revealPosition,
  (position) => {
    if (position) applyEditorPosition(position);
  },
  { flush: "post" },
);

// Sync external value changes into editor (e.g. file switch, revert)
watch(
  () => props.modelValue,
  (newVal) => {
    if (editor && editor.getValue() !== newVal) {
      editor.setValue(newVal || "");
    }
  },
);

watch(
  () => props.language,
  (newLang) => {
    if (editor) {
      const model = editor.getModel();
      if (model) {
        monaco.editor.setModelLanguage(model, newLang);
      }
    }
  },
);

watch(
  () => props.readOnly,
  (val) => {
    if (editor) {
      editor.updateOptions({ readOnly: val });
    }
  },
);

watch(
  () => props.columnSelection,
  (val) => {
    editor?.updateOptions({ columnSelection: val });
  },
);

onBeforeUnmount(() => {
  stopThemeSync?.();
  stopThemeSync = null;
  if (resizeObserver) {
    resizeObserver.disconnect();
    resizeObserver = null;
  }
  if (editor) {
    editor.dispose();
    editor = null;
  }
});
</script>

<style scoped>
/* Size is driven entirely from JS (ResizeObserver on parent). Omitting
   intrinsic sizing here prevents Monaco's scoped min-height from winning
   the cascade against our inline pixel dimensions. */
.monaco-editor-container {
  display: block;
  border: 1px solid var(--border, #333);
  border-radius: 4px;
  overflow: hidden;
}
</style>
