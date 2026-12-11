import { expect, test } from "bun:test"
import { defaultRefFor, splitRef } from "./surface-model"

const settings = {
  providerID: "clank",
  endpoints: [{ providerID: "clank" }, { providerID: "clank-or" }],
  defaultModel: "clank/qwen3",
  chatModel: "clank-or/anthropic/claude",
}

test("defaultRefFor: Chat has its own default, Code has opencode's", () => {
  expect(defaultRefFor(settings, "code")).toBe("clank/qwen3")
  expect(defaultRefFor(settings, "chat")).toBe("clank-or/anthropic/claude")
})

test("defaultRefFor: an empty chat default is the same as Code's", () => {
  expect(defaultRefFor({ ...settings, chatModel: "" }, "chat")).toBe("clank/qwen3")
  expect(defaultRefFor({ defaultModel: "clank/a" }, "chat")).toBe("clank/a")
  expect(defaultRefFor(undefined, "chat")).toBe("")
})

test("splitRef: at a known provider, keeping slashes in the model id", () => {
  expect(splitRef("clank-or/anthropic/claude", settings)).toEqual({ providerID: "clank-or", id: "anthropic/claude" })
  expect(splitRef("clank/qwen3", settings)).toEqual({ providerID: "clank", id: "qwen3" })
  expect(splitRef("bare", settings)).toEqual({ providerID: "clank", id: "bare" })
  expect(splitRef("", settings)).toBeUndefined()
})
