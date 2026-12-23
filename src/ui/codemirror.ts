// CodeMirror setup for the in-app editor: theme, keys and a language guess from the file extension.
import { indentWithTab } from '@codemirror/commands';
import { css } from '@codemirror/lang-css';
import { html } from '@codemirror/lang-html';
import { javascript } from '@codemirror/lang-javascript';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { StreamLanguage, type LanguageSupport } from '@codemirror/language';
import { c, cpp, csharp, java, kotlin, shader } from '@codemirror/legacy-modes/mode/clike';
import { go } from '@codemirror/legacy-modes/mode/go';
import { lua } from '@codemirror/legacy-modes/mode/lua';
import { powerShell } from '@codemirror/legacy-modes/mode/powershell';
import { rust } from '@codemirror/legacy-modes/mode/rust';
import { shell } from '@codemirror/legacy-modes/mode/shell';
import { standardSQL } from '@codemirror/legacy-modes/mode/sql';
import { toml } from '@codemirror/legacy-modes/mode/toml';
import { yaml } from '@codemirror/legacy-modes/mode/yaml';
import { Compartment, EditorState, type Extension } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { EditorView, keymap } from '@codemirror/view';
import { basicSetup } from 'codemirror';
import { placeIn, type Place } from './place';

export function languageFor(rel: string): Extension {
  const name = rel.split('/').pop()?.toLowerCase() ?? '';
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1) : '';
  const legacy = (m: Parameters<typeof StreamLanguage.define>[0]) => StreamLanguage.define(m);
  const map: Record<string, () => LanguageSupport | Extension> = {
    js: () => javascript({ jsx: true }),
    mjs: () => javascript(),
    cjs: () => javascript(),
    jsx: () => javascript({ jsx: true }),
    ts: () => javascript({ typescript: true }),
    mts: () => javascript({ typescript: true }),
    cts: () => javascript({ typescript: true }),
    tsx: () => javascript({ typescript: true, jsx: true }),
    py: () => python(),
    json: () => json(),
    jsonc: () => json(),
    html: () => html(),
    htm: () => html(),
    vue: () => html(),
    svg: () => html(),
    xml: () => html(),
    css: () => css(),
    scss: () => css(),
    md: () => markdown(),
    markdown: () => markdown(),
    cs: () => legacy(csharp),
    java: () => legacy(java),
    kt: () => legacy(kotlin),
    c: () => legacy(c),
    h: () => legacy(c),
    cpp: () => legacy(cpp),
    cc: () => legacy(cpp),
    hpp: () => legacy(cpp),
    shader: () => legacy(shader),
    hlsl: () => legacy(shader),
    glsl: () => legacy(shader),
    sh: () => legacy(shell),
    bash: () => legacy(shell),
    ps1: () => legacy(powerShell),
    psm1: () => legacy(powerShell),
    yml: () => legacy(yaml),
    yaml: () => legacy(yaml),
    toml: () => legacy(toml),
    rs: () => legacy(rust),
    go: () => legacy(go),
    lua: () => legacy(lua),
    sql: () => legacy(standardSQL),
  };
  return map[ext]?.() ?? [];
}

const fill = EditorView.theme({
  '&': { height: '100%', fontSize: '12.5px' },
  '.cm-scroller': { fontFamily: 'var(--mono)', lineHeight: '1.5' },
});

export interface EditorHandle {
  view: EditorView;
  setText(text: string): void;
  getText(): string;
  setReadOnly(ro: boolean): void;
  /** Goes to a place and marks what was found there, in the text `was` (see placeIn). False when it is gone: then to its line. */
  reveal(at: Place, was: string): boolean;
  destroy(): void;
}

export function createEditor(
  parent: HTMLElement,
  opts: { text: string; rel: string; onChange: (text: string) => void; onSave: () => void },
): EditorHandle {
  const lang = new Compartment();
  const ro = new Compartment();
  const view = new EditorView({
    parent,
    state: EditorState.create({
      doc: opts.text,
      extensions: [
        basicSetup,
        keymap.of([
          indentWithTab,
          {
            key: 'Mod-s',
            preventDefault: true,
            run: () => {
              opts.onSave();
              return true;
            },
          },
        ]),
        oneDark,
        fill,
        lang.of(languageFor(opts.rel)),
        ro.of(EditorState.readOnly.of(false)),
        EditorView.updateListener.of((u) => {
          if (u.docChanged) opts.onChange(u.state.doc.toString());
        }),
      ],
    }),
  });
  return {
    view,
    setText(text) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } });
    },
    getText: () => view.state.doc.toString(),
    setReadOnly(v) {
      view.dispatch({ effects: ro.reconfigure(EditorState.readOnly.of(v)) });
    },
    reveal(at, was) {
      const p = placeIn(view.state.doc.toString(), at, was);
      const from = p?.from ?? view.state.doc.length;
      view.dispatch({ selection: { anchor: from, head: at.hit && p ? p.to : from }, effects: EditorView.scrollIntoView(from, { y: 'center' }) });
      if (at.focus) view.focus();
      return !!p && !p.gone;
    },
    destroy: () => view.destroy(),
  };
}
