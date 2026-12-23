import { expect, test } from "bun:test"
import { activities } from "./activity"

test("activities: commands, files and browser steps, inside Code Mode too, in time order", () => {
  const messages = [
    { type: "shell", id: "s1", time: { created: 1 }, status: "completed", command: "ls", output: { output: "a b" } },
    {
      type: "assistant",
      time: { created: 2 },
      content: [
        { type: "tool", id: "t1", name: "shell", time: { created: 3 }, state: { status: "completed", input: { command: "npm test" }, content: [{ type: "text", text: JSON.stringify({ output: "ok 1" }) }] } },
        { type: "tool", id: "t2", name: "read", time: { created: 4 }, state: { status: "completed", input: { path: "src/a.ts" }, content: [] } },
        {
          type: "tool",
          id: "t3",
          name: "execute",
          time: { created: 5 },
          state: {
            status: "completed",
            input: {},
            content: [],
            metadata: {
              toolCalls: [{ tool: "edit", status: "completed", input: { path: "src/b.ts" } }, { tool: "playwright_browser_navigate", status: "completed", input: { url: "http://localhost:3000" } }, { tool: "preview_screenshot", status: "completed", input: {} }],
              files: [{ file: "src/b.ts", patch: "@@", additions: 1, deletions: 0, status: "modified" }, { file: "README.md", patch: "@@", additions: 2, deletions: 0, status: "modified" }],
            },
          },
        },
        { type: "tool", id: "t4", name: "write", time: { created: 6 }, state: { status: "streaming", input: "{" } },
      ],
    },
  ]
  const acts = activities(messages, "/workspace/me/app")
  expect(acts.map((a) => a.kind)).toEqual(["shell", "shell", "file", "file", "browser", "browser", "file"])
  expect((acts[1] as any).output).toBe("ok 1")
  expect((acts[2] as any).path).toBe("/workspace/me/app/src/a.ts")
  expect((acts[3] as any).diff.file).toBe("src/b.ts")
  expect((acts[4] as any).url).toBe("http://localhost:3000")
  expect((acts[4] as any).action).toBe("navigate")
  expect((acts[5] as any).action).toBe("screenshot")
  expect((acts[6] as any).path).toBe("/workspace/me/app/README.md")
})
