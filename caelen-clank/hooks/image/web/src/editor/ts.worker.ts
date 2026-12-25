// TypeScript, off the page's thread: suggestions, types on hover and syntax errors for the file that
// is open. It knows the browser's and JavaScript's own types, your open files, and what they import
// from the project. Not node_modules: so only syntax errors are marked, since every import of a
// package would look like a mistake.
import ts from "typescript"
import * as Comlink from "comlink"
import { createSystem, createVirtualTypeScriptEnvironment } from "@typescript/vfs"
import { createWorker } from "@valtown/codemirror-ts/worker"
import libs from "virtual:ts-libs"

let paths: Record<string, string[]> = {}
const worker = createWorker(() =>
  createVirtualTypeScriptEnvironment(createSystem(new Map(Object.entries(libs).map(([name, text]) => [`/${name}`, text || " "]))), [], ts, {
    lib: ["lib.es2025.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts", "lib.dom.asynciterable.d.ts"],
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    jsx: ts.JsxEmit.Preserve,
    allowJs: true,
    allowImportingTsExtensions: true,
    resolveJsonModule: true,
    noEmit: true,
    paths,
  }),
)

const api = {
  ...worker,
  /** Starts over for a project: its import shortcuts are fixed once TypeScript runs. */
  async open(next: Record<string, string[]>) {
    paths = Object.fromEntries(Object.entries(next).map(([k, v]) => [k, v.map((p) => `/${p}`)]))
    await worker.initialize()
  },
  add(files: { path: string; text: string }[]) {
    for (const f of files) worker.updateFile({ path: f.path, code: f.text || " " })
  },
  syntax(path: string) {
    const env = worker.getEnv()
    if (!env?.getSourceFile(path)) return []
    return env.languageService.getSyntacticDiagnostics(path).map((d) => ({ from: d.start, to: d.start + d.length, message: ts.flattenDiagnosticMessageText(d.messageText, "\n") }))
  },
}
export type TsWorker = typeof api

Comlink.expose(api)
